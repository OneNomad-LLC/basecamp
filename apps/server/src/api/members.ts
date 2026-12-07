import { and, asc, eq, or, sql } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import type { Member } from "@onenomad/schema/entities/project-member";
import { routes } from "@onenomad/schema/routes/registry";
import { recordAudit, routeAuditAction } from "../audit.ts";
import { revokeInvitesBy } from "../auth/invites.ts";
import { projectMember, token, user } from "../db/schema.ts";
import type { Ctx, Registrar } from "../http/handle.ts";
import { findProject } from "../projects/lookup.ts";

// A project's members (F2). Any member may list. Changing a role or removing someone is for a project admin or the owner, and an admin
// only manages developers and viewers: anything that involves the admin role (making one, changing one, removing one) is the owner's.
// Membership is read on every request, so a change applies from the person's next request. Their sessions are not touched (they may be
// on other projects); a token limited to this project alone is revoked, and one with other projects simply grants nothing here. The invites a person made for
// the project end when they are removed or stop being its admin (the owner's stay: the owner invites to any project).

type MemberRoute = typeof routes.membersList | typeof routes.membersSet | typeof routes.membersRemove;

async function open(ctx: Ctx<MemberRoute>) {
  const proj = await findProject(ctx.deps.db, ctx.principal!.organisationId, ctx.params.project);
  const principal = await ctx.authorize({ organisationId: proj.organisationId, projectId: proj.id });
  return { proj, principal };
}

/** The member named by id or email. A person who is not a member is not found. */
async function findMember(ctx: Ctx<typeof routes.membersSet | typeof routes.membersRemove>, projectId: string, organisationId: string) {
  const ref = ctx.params.user;
  const [row] = await ctx.deps.db.select({ userId: user.id, email: user.email, role: projectMember.role, createdAt: projectMember.createdAt, isOwner: user.isOwner })
    .from(projectMember).innerJoin(user, eq(user.id, projectMember.userId))
    .where(and(eq(projectMember.projectId, projectId), eq(projectMember.organisationId, organisationId), or(eq(user.id, ref), eq(user.email, ref.trim().toLowerCase()))));
  if (!row) throw new ApiException(apiError("not_found"));
  return row;
}

const adminIsOwners = (what: string) => new ApiException(apiError("forbidden", { reason: "owner_only", needs: "owner" }, {
  message: `Only the owner can ${what}.`, hint: "A project admin manages developers and viewers. Ask the owner to change an admin.",
}));

const toMember = (r: { userId: string; email: string; role: string; createdAt: Date }): Member => ({
  user: { id: r.userId as Member["user"]["id"], email: r.email }, role: r.role, createdAt: r.createdAt.toISOString(),
});

export default (handle: Registrar) => {
  handle(routes.membersList, async (ctx) => {
    const { proj } = await open(ctx);
    const rows = await ctx.deps.db.select({ userId: user.id, email: user.email, role: projectMember.role, createdAt: projectMember.createdAt })
      .from(projectMember).innerJoin(user, eq(user.id, projectMember.userId))
      .where(and(eq(projectMember.projectId, proj.id), eq(projectMember.organisationId, proj.organisationId))).orderBy(asc(user.email));
    return { items: rows.map(toMember) };
  });

  handle(routes.membersSet, async (ctx) => {
    const { db, clock } = ctx.deps;
    const { proj, principal } = await open(ctx);
    const member = await findMember(ctx, proj.id, proj.organisationId);
    const role = ctx.body.role;
    if (!principal.isOwner) {
      if (member.role === "admin") throw adminIsOwners("change an admin's role");
      if (role === "admin") throw adminIsOwners("make someone an admin");
    }
    if (ctx.dryRun) {
      return ctx.plan({
        summary: member.role === role ? `${member.email} is already ${role} on ${proj.slug}. Nothing would change.` : `Would change ${member.email} on ${proj.slug} from ${member.role} to ${role}.`,
        wouldDo: member.role === role ? [] : [{ action: "set role", target: `${proj.slug} ${member.email}`, detail: { from: member.role, to: role } }],
        warnings: member.role === role ? [] : ["It applies from their next request.", ...(member.role === "admin" ? ["Invites they made for this project that are still waiting stop working."] : [])],
      });
    }
    if (member.role === role) return toMember(member);
    return db.transaction(async (tx) => {
      await tx.update(projectMember).set({ role }).where(and(eq(projectMember.projectId, proj.id), eq(projectMember.userId, member.userId)));
      // Only an admin invites: someone who no longer is one loses the invites they made for this project.
      const invitesRevoked = role === "admin" || member.isOwner ? 0 : await revokeInvitesBy(tx, member.userId, clock(), proj.id);
      await recordAudit(tx, {
        by: principal, action: routeAuditAction.membersSet!, target: { type: "user", id: member.userId }, organisationId: proj.organisationId, projectId: proj.id, ip: ctx.ip,
        detail: { email: member.email, project: proj.slug, from: member.role, to: role, ...(invitesRevoked ? { invitesRevoked } : {}) },
      });
      return toMember({ ...member, role });
    });
  });

  handle(routes.membersRemove, async (ctx) => {
    const { db, clock } = ctx.deps;
    const { proj, principal } = await open(ctx);
    const member = await findMember(ctx, proj.id, proj.organisationId);
    if (!principal.isOwner && member.role === "admin") throw adminIsOwners("remove an admin");
    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would remove ${member.email} from ${proj.slug}.`,
        wouldDo: [{ action: "remove member", target: `${proj.slug} ${member.email}`, detail: { role: member.role } }, { action: "revoke tokens limited to this project", target: member.email }, { action: "revoke invites they made for this project", target: member.email }],
        warnings: ["They are refused on this project from their next request. Their sessions and their other projects are not affected."],
      });
    }
    await db.transaction(async (tx) => {
      await tx.delete(projectMember).where(and(eq(projectMember.projectId, proj.id), eq(projectMember.userId, member.userId)));
      // A token whose whole project list is this project now grants nothing anywhere: end it. Tokens with other projects stay.
      const ended = await tx.update(token).set({ revokedAt: clock() })
        .where(and(eq(token.userId, member.userId), sql`${token.revokedAt} is null`, sql`${token.projectIds} <@ ARRAY[${proj.id}]::text[]`)).returning({ id: token.id });
      const invitesRevoked = member.isOwner ? 0 : await revokeInvitesBy(tx, member.userId, clock(), proj.id);
      await recordAudit(tx, {
        by: principal, action: routeAuditAction.membersRemove!, target: { type: "user", id: member.userId }, organisationId: proj.organisationId, projectId: proj.id, ip: ctx.ip,
        detail: { email: member.email, project: proj.slug, role: member.role, apiAccessEnded: ended.length, invitesRevoked },
      });
    });
    return { id: member.userId as Member["user"]["id"], deleted: true as const };
  });
};

