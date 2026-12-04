import { and, eq } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { routes } from "@onenomad/schema/routes/registry";
import { auditActions, listAudit } from "../audit.ts";
import { projectMember } from "../db/schema.ts";
import type { Registrar } from "../http/handle.ts";
import { findProject } from "../projects/lookup.ts";

const invalid = (message: string, hint: string) =>
  new ApiException(apiError("validation_failed", { reason: "invalid_request", issues: [{ path: "action", message }] }, { message, hint }));

// The audit log is read only (F23): this is the one route, and there is none that changes or removes an event.
// Visibility: the owner sees every event; a project admin sees the events of their projects; anyone else is refused.
// A token sees what its person sees, narrowed to its project list, and needs the elevated scope `audit:read`.
export default (handle: Registrar) => {
  handle(routes.auditList, async (ctx) => {
    const { db } = ctx.deps;
    const p = ctx.principal!;
    const q = ctx.query;
    if (q.action && !q.action.endsWith(".") && !(auditActions as readonly string[]).includes(q.action)) {
      throw invalid(`"${q.action}" is not an audit action.`, `Use one of ${auditActions.join(", ")}, or a prefix ending in a dot such as "deployment.".`);
    }

    let projectId: string | undefined;
    if (q.project) {
      const row = await findProject(db, p.organisationId, q.project);
      await ctx.authorize({ organisationId: row.organisationId, projectId: row.id });
      projectId = row.id;
    }

    // Projects the person administers; the owner has no list (every event, including those of no project).
    let projectIds: string[] | null = null;
    if (!p.isOwner) {
      projectIds = (await db.select({ id: projectMember.projectId }).from(projectMember)
        .where(and(eq(projectMember.organisationId, p.organisationId), eq(projectMember.userId, p.userId), eq(projectMember.role, "admin")))).map((r) => r.id);
      if (!projectIds.length) {
        throw new ApiException(apiError("forbidden", { reason: "role_too_low", needs: "admin" }, {
          message: "Only the owner and project admins can read the audit log.",
          hint: "Ask the owner or an admin of the project.",
        }));
      }
    }
    if (p.kind === "token" && p.projectIds) {
      const listed = new Set(p.projectIds);
      projectIds = projectIds ? projectIds.filter((id) => listed.has(id)) : [...p.projectIds];
    }

    return listAudit(db, {
      organisationId: p.organisationId, projectIds, projectId,
      actorType: q.actorType, actorUserId: q.actorUser, actorTokenId: q.actorToken, action: q.action,
      targetType: q.targetType, targetId: q.targetId,
      since: q.since ? new Date(q.since) : undefined, until: q.until ? new Date(q.until) : undefined,
      withIp: p.isOwner, limit: q.limit, cursor: q.cursor,
    });
  });
};
