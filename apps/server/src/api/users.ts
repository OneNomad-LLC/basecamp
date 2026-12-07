import { asc, eq } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import type { UserListItem } from "@onenomad/schema/entities/user";
import { routes } from "@onenomad/schema/routes/registry";
import { recordAudit, routeAuditAction } from "../audit.ts";
import { revokeInvitesBy } from "../auth/invites.ts";
import { revokeAllSessionsForUser } from "../auth/sessions.ts";
import { clearTwoFactor } from "../auth/two-factor.ts";
import { toUser } from "../auth/user-view.ts";
import { project, projectMember, user } from "../db/schema.ts";
import type { Registrar } from "../http/handle.ts";

// The owner's users (F2). Both routes are owner-only: the shell checks that before the handler runs, and a project-limited token is refused.
export default (handle: Registrar) => {
  handle(routes.usersList, async (ctx) => {
    const { db } = ctx.deps;
    const orgId = ctx.principal!.organisationId;
    const people = await db.select().from(user).where(eq(user.organisationId, orgId)).orderBy(asc(user.email));
    const memberships = await db.select({ userId: projectMember.userId, role: projectMember.role, id: project.id, slug: project.slug, name: project.name })
      .from(projectMember).innerJoin(project, eq(project.id, projectMember.projectId)).where(eq(projectMember.organisationId, orgId)).orderBy(asc(project.slug));
    const items: UserListItem[] = people.map((u) => ({
      ...toUser(u),
      projects: memberships.filter((m) => m.userId === u.id).map((m) => ({ project: { id: m.id as UserListItem["projects"][number]["project"]["id"], slug: m.slug, name: m.name }, role: m.role })),
    }));
    return { items };
  });

  handle(routes.usersRemove, async (ctx) => {
    const { db, clock } = ctx.deps;
    const p = await ctx.authorize({ organisationId: ctx.principal!.organisationId, projectId: null });
    const [row] = await db.select().from(user).where(eq(user.id, ctx.params.user));
    if (!row || row.organisationId !== p.organisationId) throw new ApiException(apiError("not_found"));
    if (row.isOwner) {
      throw new ApiException(apiError("conflict", { reason: "owner_not_removable" }, {
        message: "The owner cannot be removed.", hint: "Transferring ownership is not supported in this version.",
      }));
    }
    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would remove ${row.email}.`,
        wouldDo: [{ action: "revoke sessions and tokens", target: row.email }, { action: "revoke invites they made", target: row.email }, { action: "remove memberships", target: row.email }, { action: "remove user", target: row.email }],
        warnings: ["Everything of theirs stops working at once. Their audit history stays."],
      });
    }
    // The foreign keys delete their sessions, tokens and memberships with the row, and keep what they did (audit rows carry no foreign key).
    await db.transaction(async (tx) => {
      // Before the row goes: the foreign key then forgets who made them, and a link nobody stands behind must not let anyone in.
      const invitesRevoked = await revokeInvitesBy(tx, row.id, clock());
      await tx.delete(user).where(eq(user.id, row.id));
      await recordAudit(tx, {
        by: p, action: routeAuditAction.usersRemove!, target: { type: "user", id: row.id }, organisationId: row.organisationId, ip: ctx.ip,
        detail: { email: row.email, invitesRevoked },
      });
    });
    return { id: row.id as UserListItem["id"], deleted: true as const };
  });

  // For someone who lost their authenticator app and recovery codes. Their sessions end (so a stolen session does not outlive the reset); tokens are not touched.
  handle(routes.usersTwoFactorReset, async (ctx) => {
    const { db } = ctx.deps;
    const p = await ctx.authorize({ organisationId: ctx.principal!.organisationId, projectId: null });
    const [row] = await db.select().from(user).where(eq(user.id, ctx.params.user));
    if (!row || row.organisationId !== p.organisationId) throw new ApiException(apiError("not_found"));
    if (row.id === p.userId) {
      throw new ApiException(apiError("conflict", { reason: "own_account" }, { message: "You cannot reset your own two-factor sign-in here.", hint: "Turn it off from the Account screen with your password and a code." }));
    }
    if (!row.twoFactorEnabled) {
      throw new ApiException(apiError("conflict", { reason: "two_factor_off" }, { message: "Two-factor sign-in is not on for that person.", hint: "There is nothing to reset." }));
    }
    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would turn off two-factor sign-in for ${row.email}.`,
        wouldDo: [{ action: "turn off two-factor", target: row.email }, { action: "sign out their browser sessions", target: row.email }],
        warnings: ["Their tokens keep working."],
      });
    }
    await db.transaction(async (tx) => {
      await clearTwoFactor(tx, row.id);
      await revokeAllSessionsForUser(tx, row.id);
      await recordAudit(tx, {
        by: p, action: routeAuditAction.usersTwoFactorReset!, target: { type: "user", id: row.id }, organisationId: row.organisationId, ip: ctx.ip, detail: { email: row.email },
      });
    });
    return { id: row.id as UserListItem["id"], reset: true as const };
  });
};
