import { and, eq } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { routes } from "@onenomad/schema/routes/registry";
import type { Principal } from "../auth/authorize.ts";
import { projectMember } from "../db/schema.ts";
import type { Deps } from "../http/deps.ts";
import type { Registrar } from "../http/handle.ts";
import { assertCanStart, beginManifest, connectionStatus, disconnect, listRepositories } from "../github/connect.ts";
import { githubUrls } from "../github/client.ts";

// The routes are about the whole organisation, not one project, so the shell has already checked the role the route table names
// (owner for starting and removing). Listing repositories is for "admins and owners": who is an admin is a project role, so it is asked here.
async function assertOwnerOrAdmin(deps: Deps, p: Principal): Promise<void> {
  if (p.isOwner) return;
  const [admin] = await deps.db.select({ projectId: projectMember.projectId }).from(projectMember)
    .where(and(eq(projectMember.organisationId, p.organisationId), eq(projectMember.userId, p.userId), eq(projectMember.role, "admin"))).limit(1);
  // A token limited to some projects cannot read what is organisation-wide.
  if (!admin || (p.kind === "token" && p.projectIds !== null)) throw new ApiException(apiError("forbidden", { reason: "role_too_low", needs: "admin" }));
}

export default (handle: Registrar) => {
  handle(routes.githubManifestStart, async (ctx) => {
    const p = ctx.principal!;
    if (ctx.dryRun) {
      await assertCanStart(ctx.deps, p.organisationId);
      return ctx.plan({
        summary: "Would start registering this server's GitHub App.",
        wouldDo: [{ action: "create manifest state", target: `${githubUrls(ctx.deps.config).web}/settings/apps/new`, detail: { organisation: ctx.body.organisation ?? null } }],
      });
    }
    return beginManifest(ctx.deps, p, ctx.body.organisation, { ip: ctx.ip });
  });

  handle(routes.githubStatus, (ctx) => connectionStatus(ctx.deps, ctx.principal!.organisationId));

  handle(routes.githubRepositories, async (ctx) => {
    await assertOwnerOrAdmin(ctx.deps, ctx.principal!);
    return { items: await listRepositories(ctx.deps, ctx.principal!.organisationId) };
  });

  handle(routes.githubDisconnect, async (ctx) => {
    const p = ctx.principal!;
    if (ctx.dryRun) {
      const s = await connectionStatus(ctx.deps, p.organisationId);
      if (!s.connection) throw new ApiException(apiError("not_found", { reason: "github_not_connected" }, { message: "GitHub is not connected to this server.", hint: "There is nothing to remove." }));
      return ctx.plan({
        summary: `Would remove the GitHub connection (${s.connection.slug}) and ${s.installations.length} installation(s) from this server.`,
        wouldDo: [{ action: "delete GitHub connection", target: s.connection.slug }],
        warnings: [`The app stays on GitHub until it is deleted there: ${s.connection.settingsUrl}`],
      });
    }
    return disconnect(ctx.deps, p, { ip: ctx.ip });
  });
};
