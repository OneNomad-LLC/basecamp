import { asc, eq } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import type { UserListItem } from "@onenomad/schema/entities/user";
import { routes } from "@onenomad/schema/routes/registry";
import { recordAudit, routeAuditAction } from "../audit.ts";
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
    const { db } = ctx.deps;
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
        wouldDo: [{ action: "revoke sessions and tokens", target: row.email }, { action: "remove memberships", target: row.email }, { action: "remove user", target: row.email }],
        warnings: ["Everything of theirs stops working at once. Their audit history stays."],
      });
    }
    // The foreign keys delete their sessions, tokens and memberships with the row, and keep what they did (audit rows carry no foreign key).
    await db.transaction(async (tx) => {
      await tx.delete(user).where(eq(user.id, row.id));
      await recordAudit(tx, {
        by: p, action: routeAuditAction.usersRemove!, target: { type: "user", id: row.id }, organisationId: row.organisationId, ip: ctx.ip,
        detail: { email: row.email },
      });
    });
    return { id: row.id as UserListItem["id"], deleted: true as const };
  });
};
