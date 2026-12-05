import { ApiException, apiError } from "@onenomad/schema/errors";
import { routes } from "@onenomad/schema/routes/registry";
import { assertOwnerOrAdmin } from "../github/access.ts";
import { assertCanStart, beginInstall, beginManifest, connectionStatus, disconnect, listRepositories, publicAppNote } from "../github/connect.ts";
import { githubUrls } from "../github/client.ts";
import { inspectRepository, listBranches, resolveRepository } from "../github/inspect.ts";
import type { Registrar } from "../http/handle.ts";
import { validationFailed } from "../http/errors.ts";

// The routes are about the whole organisation, not one project, so the shell has already checked the role the route table names
// (owner for starting and removing). Listing repositories is for "admins and owners": github/access.ts asks who is an admin.

export default (handle: Registrar) => {
  handle(routes.githubManifestStart, async (ctx) => {
    const p = ctx.principal!;
    if (ctx.dryRun) {
      await assertCanStart(ctx.deps, p.organisationId);
      return ctx.plan({
        summary: "Would start registering this server's GitHub App.",
        wouldDo: [{ action: "create manifest state", target: `${githubUrls(ctx.deps.config).web}/settings/apps/new`, detail: { organisation: ctx.body.organisation ?? null, next: ctx.body.next ?? null } }],
      });
    }
    return beginManifest(ctx.deps, p, ctx.body.organisation, { ip: ctx.ip, next: ctx.body.next });
  });

  handle(routes.githubInstallStart, async (ctx) => {
    const p = ctx.principal!;
    await assertOwnerOrAdmin(ctx.deps, p);
    if (ctx.dryRun) {
      const s = await connectionStatus(ctx.deps, p.organisationId);
      if (!s.connection) throw new ApiException(apiError("not_found", { reason: "github_not_connected" }, { message: "GitHub is not connected to this server.", hint: "The owner connects it first." }));
      return ctx.plan({
        summary: "Would issue a single-use install state and return GitHub's install page for the app.",
        wouldDo: [{ action: "create install state", target: s.connection.installUrl, detail: { next: ctx.body.next ?? null } }],
        warnings: [publicAppNote],
      });
    }
    return beginInstall(ctx.deps, p, ctx.body.next, { ip: ctx.ip });
  });

  handle(routes.githubStatus, (ctx) => connectionStatus(ctx.deps, ctx.principal!.organisationId));

  handle(routes.githubRepositories, async (ctx) => {
    await assertOwnerOrAdmin(ctx.deps, ctx.principal!);
    const { q, installation, limit, cursor } = ctx.query;
    const offset = cursor === undefined ? 0 : Number(cursor);
    if (!Number.isInteger(offset) || offset < 0) {
      throw validationFailed([{ in: "query", path: "cursor", message: "That cursor is not one this route gave. Leave it out to start from the first page." }]);
    }
    // shortcut: GitHub is asked for every page on each call (at most 1000 repositories per installation) and the list is cut here; cache it when that is slow.
    const needle = q?.toLowerCase();
    const all = (await listRepositories(ctx.deps, ctx.principal!.organisationId, { installation })).filter((r) => !needle || r.name.toLowerCase().includes(needle));
    const items = all.slice(offset, offset + limit);
    return { items, nextCursor: offset + limit < all.length ? String(offset + limit) : null };
  });

  handle(routes.githubBranches, async (ctx) => {
    await assertOwnerOrAdmin(ctx.deps, ctx.principal!);
    const repo = await resolveRepository(ctx.deps, ctx.principal!.organisationId, ctx.query.repository, ctx.query.installation);
    return listBranches(ctx.deps, ctx.principal!.organisationId, repo, { limit: ctx.query.limit, cursor: ctx.query.cursor });
  });

  handle(routes.githubInspect, async (ctx) => {
    await assertOwnerOrAdmin(ctx.deps, ctx.principal!);
    const repo = await resolveRepository(ctx.deps, ctx.principal!.organisationId, ctx.query.repository, ctx.query.installation);
    return inspectRepository(ctx.deps, ctx.principal!.organisationId, repo, { ref: ctx.query.ref, rootDirectory: ctx.query.rootDirectory });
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
