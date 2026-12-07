import { randomBytes } from "node:crypto";
import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import type { ProjectRole } from "@onenomad/schema/entities/project-role";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { recordAudit } from "../audit.ts";
import type { Db, DbOrTx } from "../db/client.ts";
import { invite, organisation, project, projectMember, user } from "../db/schema.ts";
import { sessionPrincipal } from "./authorize.ts";
import { hashSecret } from "./hash.ts";
import { assertPasswordPolicy, hashPassword, verifyPassword } from "./password.ts";
import { createSession } from "./sessions.ts";
import { checkSecondFactor } from "./two-factor.ts";

// Invite links (F2). Like the setup link: 256 random bits in the link after `#`, only the hash stored, single use, and one answer
// (invite_invalid) for a link that is unknown, used, revoked or expired, so the response does not say which.

export const INVITE_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

export type InviteRow = typeof invite.$inferSelect;
const invalidLink = () => new ApiException(apiError("invite_invalid"));

export async function createInvite(
  db: DbOrTx,
  input: { organisationId: string; createdByUserId: string; email: string; projects: { projectId: string; role: ProjectRole }[]; now: Date },
): Promise<{ row: InviteRow; token: string }> {
  const token = randomBytes(32).toString("base64url");
  const [row] = await db.insert(invite).values({
    id: newId(idPrefixes.invite), organisationId: input.organisationId, email: input.email.trim().toLowerCase(), tokenHash: hashSecret(token),
    projects: input.projects, createdByUserId: input.createdByUserId, createdAt: input.now, expiresAt: new Date(input.now.getTime() + INVITE_LIFETIME_MS),
  }).returning();
  return { row: row!, token };
}

/** The invite the link opens, or invite_invalid. Does not use it up. */
export async function findLiveInvite(db: DbOrTx, rawToken: string, now: Date): Promise<InviteRow> {
  const [row] = await db.select().from(invite).where(and(
    eq(invite.tokenHash, hashSecret(rawToken)), isNull(invite.usedAt), isNull(invite.revokedAt), gt(invite.expiresAt, now),
  ));
  if (!row) throw invalidLink();
  return row;
}

/** Invites still waiting in the organisation, newest first. */
export async function listLiveInvites(db: DbOrTx, organisationId: string, now: Date): Promise<InviteRow[]> {
  const rows = await db.select().from(invite).where(and(
    eq(invite.organisationId, organisationId), isNull(invite.usedAt), isNull(invite.revokedAt), gt(invite.expiresAt, now),
  ));
  return rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1));
}

/** The projects an invite names that still exist, in the order the invite lists them. */
export async function inviteProjects(db: DbOrTx, rows: InviteRow[]) {
  const ids = [...new Set(rows.flatMap((r) => r.projects.map((p) => p.projectId)))];
  const found = ids.length ? await db.select({ id: project.id, slug: project.slug, name: project.name }).from(project).where(inArray(project.id, ids)) : [];
  const byId = new Map(found.map((p) => [p.id, p]));
  return (r: InviteRow) => r.projects.flatMap((p) => { const f = byId.get(p.projectId); return f ? [{ ...f, role: p.role }] : []; });
}

/**
 * Uses the link up: a new email gets a login with `password`; an email that already has one must give that login's password and
 * joins the projects (and, with two-factor on, gives a code too). A project the person already belongs to keeps its role. One transaction: a wrong password, or any failure,
 * leaves the link unused. Returns the session to sign the person in with.
 */
export async function acceptInvite(db: Db, input: { rawToken: string; password: string; code?: string | undefined; key: Buffer; ip: string; clock: () => Date }) {
  const now = input.clock();
  const found = await findLiveInvite(db, input.rawToken, now);
  const [existing] = await db.select().from(user).where(and(eq(user.organisationId, found.organisationId), eq(user.email, found.email)));
  if (existing) {
    if (!(await verifyPassword(input.password, existing.passwordHash))) throw new ApiException(apiError("invalid_credentials"));
    // An account with two-factor on needs the code here too, as at sign-in. The link stays unused when the code is missing or wrong.
    if (existing.twoFactorEnabled) {
      if (!input.code) throw new ApiException(apiError("two_factor_required"));
      await checkSecondFactor(db, input.key, existing, input.code, { now, ip: input.ip });
    }
  } else {
    assertPasswordPolicy(input.password);
  }
  const newHash = existing ? null : await hashPassword(input.password);

  return db.transaction(async (tx) => {
    // Succeeds only for a link that is still unused and live; a concurrent second request waits on the row lock, then matches nothing.
    const [claimed] = await tx.update(invite).set({ usedAt: now }).where(and(
      eq(invite.id, found.id), isNull(invite.usedAt), isNull(invite.revokedAt), gt(invite.expiresAt, now),
    )).returning();
    if (!claimed) throw invalidLink();

    let person = existing;
    if (!person) {
      [person] = await tx.insert(user).values({
        id: newId(idPrefixes.user), organisationId: claimed.organisationId, email: claimed.email, passwordHash: newHash!, isOwner: false,
      }).onConflictDoNothing().returning();
      if (!person) throw new ApiException(apiError("invalid_credentials")); // the same email was made a login a moment ago
    }
    const live = await tx.select({ id: project.id, slug: project.slug }).from(project).where(and(
      eq(project.organisationId, claimed.organisationId), inArray(project.id, claimed.projects.map((p) => p.projectId)),
    ));
    const joined = claimed.projects.filter((p) => live.some((l) => l.id === p.projectId));
    if (joined.length) {
      await tx.insert(projectMember).values(joined.map((p) => ({
        organisationId: claimed.organisationId, projectId: p.projectId, userId: person!.id, role: p.role, createdAt: now,
      }))).onConflictDoNothing();
    }
    const s = await createSession(tx, { userId: person.id, organisationId: claimed.organisationId });
    await recordAudit(tx, {
      by: sessionPrincipal({ userId: person.id, organisationId: person.organisationId, isOwner: person.isOwner }),
      action: "invite.accept", target: { type: "invite", id: claimed.id }, organisationId: claimed.organisationId, ip: input.ip,
      projectId: joined.length === 1 ? joined[0]!.projectId : null,
      detail: { inviteId: claimed.id, email: claimed.email, newAccount: !existing, projects: joined.map((p) => ({ slug: live.find((l) => l.id === p.projectId)!.slug, role: p.role })) },
    });
    return { user: person, sessionToken: s.token, expiresAt: s.expiresAt };
  });
}

/**
 * Ends the invites a person made that are still waiting, and says how many. A link carries its maker's right to invite, so it goes when that right does: they are
 * removed from a project or stop being its admin (`projectId`: the invites that name it, whole, whatever else they name), or their login is deleted (every one).
 * Otherwise they could invite a second address of their own, be removed, and come back through the link.
 */
export async function revokeInvitesBy(db: DbOrTx, userId: string, now: Date, projectId?: string): Promise<number> {
  const ended = await db.update(invite).set({ revokedAt: now }).where(and(
    eq(invite.createdByUserId, userId), isNull(invite.usedAt), isNull(invite.revokedAt),
    ...(projectId ? [sql`${invite.projects} @> ${JSON.stringify([{ projectId }])}::jsonb`] : []),
  )).returning({ id: invite.id });
  return ended.length;
}

/** For the invite page. */
export async function previewInvite(db: DbOrTx, rawToken: string, now: Date) {
  const row = await findLiveInvite(db, rawToken, now);
  const [org] = await db.select({ name: organisation.name }).from(organisation).where(eq(organisation.id, row.organisationId));
  const [account] = await db.select({ id: user.id }).from(user).where(and(eq(user.organisationId, row.organisationId), eq(user.email, row.email)));
  const projectsOf = await inviteProjects(db, [row]);
  return { row, organisationName: org?.name ?? "", accountExists: !!account, projects: projectsOf(row) };
}
