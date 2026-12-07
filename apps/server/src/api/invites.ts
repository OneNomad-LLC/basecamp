import { and, eq, inArray, isNull } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import type { Invite } from "@onenomad/schema/entities/invite";
import { routes } from "@onenomad/schema/routes/registry";
import { recordAudit, routeAuditAction } from "../audit.ts";
import type { Principal } from "../auth/authorize.ts";
import { acceptInvite, createInvite, findLiveInvite, inviteProjects, listLiveInvites, previewInvite, type InviteRow } from "../auth/invites.ts";
import { toUser } from "../auth/user-view.ts";
import type { Db } from "../db/client.ts";
import { invite, projectMember, user } from "../db/schema.ts";
import { setSessionCookie } from "../http/cookie.ts";
import type { Registrar } from "../http/handle.ts";
import { findProject, type ProjectRow } from "../projects/lookup.ts";

// Who may make, see and revoke an invite: the owner for any project, a project admin for projects they administer (a token also
// only within its project list). An invite naming several projects needs that standing on each one that still exists.
const MIN = 60_000;
const limits = {
  preview: { max: 30, windowMs: 15 * MIN }, // per IP; the link carries 256 bits, this only stops noise
  accept: { max: 10, windowMs: 15 * MIN },
  password: { max: 8, windowMs: 15 * MIN }, // per email, shared with sign-in: guessing a known account's password either way
};

type ProjectView = { id: string; slug: string; name: string; role: string };

const toInvite = (r: InviteRow, projects: ProjectView[], creator: { id: string; email: string } | null): Invite => ({
  id: r.id as Invite["id"], email: r.email,
  projects: projects.map((p) => ({ project: { id: p.id as Invite["projects"][number]["project"]["id"], slug: p.slug, name: p.name }, role: p.role })),
  createdBy: creator ? { id: creator.id as NonNullable<Invite["createdBy"]>["id"], email: creator.email } : null,
  createdAt: r.createdAt.toISOString(), expiresAt: r.expiresAt.toISOString(),
});

async function creatorsOf(db: Db, rows: InviteRow[]) {
  const ids = [...new Set(rows.flatMap((r) => (r.createdByUserId ? [r.createdByUserId] : [])))];
  const found = ids.length ? await db.select({ id: user.id, email: user.email }).from(user).where(inArray(user.id, ids)) : [];
  return new Map(found.map((u) => [u.id, u]));
}

/** The projects this principal may administer (a token: only those on its list). Null means no limit at all (the owner). */
async function administrable(db: Db, p: Principal): Promise<Set<string> | null> {
  let ids: Set<string> | null = null;
  if (!p.isOwner) {
    const rows = await db.select({ id: projectMember.projectId }).from(projectMember)
      .where(and(eq(projectMember.organisationId, p.organisationId), eq(projectMember.userId, p.userId), eq(projectMember.role, "admin")));
    ids = new Set(rows.map((r) => r.id));
  }
  if (p.kind === "token" && p.projectIds) {
    const listed = new Set(p.projectIds);
    ids = ids ? new Set([...ids].filter((id) => listed.has(id))) : listed;
  }
  return ids;
}

export default (handle: Registrar) => {
  handle(routes.invitesCreate, async (ctx) => {
    const { db, clock, config } = ctx.deps;
    const p = ctx.principal!;
    const email = ctx.body.email.trim().toLowerCase();
    const wanted = new Map<string, { row: ProjectRow; role: (typeof ctx.body.projects)[number]["role"] }>();
    for (const entry of ctx.body.projects) {
      const row = await findProject(db, p.organisationId, entry.project);
      await ctx.authorize({ organisationId: row.organisationId, projectId: row.id });
      if (wanted.has(row.id)) {
        const message = `The project ${row.slug} is listed twice.`;
        throw new ApiException(apiError("validation_failed", { reason: "invalid_request", issues: [{ in: "body", path: "projects", message }] }, { message, hint: "Name each project once, with one role." }));
      }
      wanted.set(row.id, { row, role: entry.role });
    }
    // A project admin hands out developer and viewer only: an admin is the owner's to make.
    if (!p.isOwner && [...wanted.values()].some((w) => w.role === "admin")) {
      throw new ApiException(apiError("forbidden", { reason: "owner_only", needs: "owner" }, {
        message: "Only the owner can invite someone as an admin.", hint: "Invite them as a developer or viewer, or ask the owner to make them an admin.",
      }));
    }
    const named = [...wanted.values()].map((w) => ({ project: w.row.slug, role: w.role }));
    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would invite ${email} to ${named.map((n) => `${n.project} as ${n.role}`).join(", ")}.`,
        wouldDo: [{ action: "create invite", target: email, detail: { projects: named } }],
        warnings: ["The link is shown once, in the response to the real request. Nothing is emailed: send it to the person yourself. It works once and expires in 7 days."],
      });
    }
    const list = [...wanted.values()].map((w) => ({ projectId: w.row.id, role: w.role }));
    const { row, token } = await db.transaction(async (tx) => {
      const made = await createInvite(tx, { organisationId: p.organisationId, createdByUserId: p.userId, email, projects: list, now: clock() });
      await recordAudit(tx, {
        by: p, action: routeAuditAction.invitesCreate!, target: { type: "invite", id: made.row.id }, organisationId: p.organisationId, ip: ctx.ip,
        projectId: list.length === 1 ? list[0]!.projectId : null, detail: { inviteId: made.row.id, email, projects: named },
      });
      return made;
    });
    const [creator] = await db.select({ id: user.id, email: user.email }).from(user).where(eq(user.id, p.userId));
    const link = new URL("/invite", config.publicBaseUrl);
    link.hash = `token=${token}`;
    return {
      ...toInvite(row, [...wanted.values()].map((w) => ({ id: w.row.id, slug: w.row.slug, name: w.row.name, role: w.role })), creator ?? null),
      link: link.toString(),
    };
  });

  handle(routes.invitesList, async (ctx) => {
    const { db, clock } = ctx.deps;
    const p = ctx.principal!;
    const limit = await administrable(db, p);
    if (limit && limit.size === 0) {
      throw new ApiException(apiError("forbidden", { reason: "role_too_low", needs: "admin" }, {
        message: "Only the owner and project admins can see invites.", hint: "Ask the owner or an admin of the project.",
      }));
    }
    const rows = await listLiveInvites(db, p.organisationId, clock());
    const projectsOf = await inviteProjects(db, rows);
    const creators = await creatorsOf(db, rows);
    const items = rows.flatMap((r) => {
      const projects = projectsOf(r);
      if (limit && (projects.length === 0 || projects.some((x) => !limit.has(x.id)))) return [];
      return [toInvite(r, projects, (r.createdByUserId && creators.get(r.createdByUserId)) || null)];
    });
    return { items };
  });

  handle(routes.invitesRevoke, async (ctx) => {
    const { db, clock } = ctx.deps;
    const caller = ctx.principal!;
    const [row] = await db.select().from(invite).where(and(eq(invite.id, ctx.params.invite), eq(invite.organisationId, caller.organisationId)));
    // Used, revoked or expired: nothing left to revoke, so it is not found.
    if (!row || row.usedAt || row.revokedAt || row.expiresAt <= clock()) throw new ApiException(apiError("not_found"));
    const projects = (await inviteProjects(db, [row]))(row);
    let p = caller;
    for (const proj of projects) p = await ctx.authorize({ organisationId: row.organisationId, projectId: proj.id });
    if (projects.length === 0) {
      // Its projects are gone: only the owner, with no project limit, may clear it.
      p = await ctx.authorize({ organisationId: row.organisationId, projectId: null });
      if (!p.isOwner) throw new ApiException(apiError("not_found"));
    }
    if (ctx.dryRun) {
      return ctx.plan({ summary: `Would revoke the invite for ${row.email}.`, wouldDo: [{ action: "revoke invite", target: row.id, detail: { email: row.email } }], warnings: ["Its link stops working at once."] });
    }
    await db.transaction(async (tx) => {
      const [done] = await tx.update(invite).set({ revokedAt: clock() })
        .where(and(eq(invite.id, row.id), isNull(invite.usedAt), isNull(invite.revokedAt))).returning({ id: invite.id });
      if (!done) throw new ApiException(apiError("not_found")); // used or revoked a moment ago
      await recordAudit(tx, {
        by: p, action: routeAuditAction.invitesRevoke!, target: { type: "invite", id: row.id }, organisationId: row.organisationId, ip: ctx.ip,
        projectId: projects.length === 1 ? projects[0]!.id : null, detail: { inviteId: row.id, email: row.email },
      });
    });
    return { id: row.id as Invite["id"], deleted: true as const };
  });

  handle(routes.invitesPreview, async (ctx) => {
    ctx.rateLimit({ key: `${ctx.ip}:invites.preview`, ...limits.preview });
    if (ctx.dryRun) return ctx.plan({ summary: "Look up what an invite link offers.", wouldDo: [] });
    const r = await previewInvite(ctx.deps.db, ctx.body.token, ctx.deps.clock());
    return {
      email: r.row.email, organisationName: r.organisationName, accountExists: r.accountExists, expiresAt: r.row.expiresAt.toISOString(),
      projects: r.projects.map((x) => ({ name: x.name, slug: x.slug, role: x.role })),
    };
  });

  handle(routes.invitesAccept, async (ctx) => {
    ctx.rateLimit({ key: `${ctx.ip}:invites.accept`, ...limits.accept });
    const { db, config, clock } = ctx.deps;
    if (ctx.dryRun) {
      return ctx.plan({ summary: "Use an invite link: create the login (or join the projects with the existing one) and sign in.", wouldDo: [{ action: "use invite", target: "the invite link" }] });
    }
    // A known account's password is guessed here as much as at sign-in: one budget for both.
    const found = await findLiveInvite(db, ctx.body.token, clock());
    ctx.rateLimit({ key: `auth.sign_in:${found.email}`, ...limits.password });
    const { user: person, sessionToken, expiresAt } = await acceptInvite(db, { rawToken: ctx.body.token, password: ctx.body.password, code: ctx.body.code, key: ctx.deps.key, ip: ctx.ip, clock });
    setSessionCookie(ctx.reply, config, sessionToken, expiresAt);
    return { user: toUser(person) };
  });
};
