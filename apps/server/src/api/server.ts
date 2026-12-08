import { breakingUpTo, upgradeCommand } from "@onenomad/schema/entities/update";
import type { ConflictReason } from "@onenomad/schema/error-details";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { routes } from "@onenomad/schema/routes/registry";
import { realProbes, runChecks } from "../admin/doctor.ts";
import { recordAudit, routeAuditAction } from "../audit.ts";
import { serverUpdate } from "../db/schema.ts";
import type { Registrar } from "../http/handle.ts";
import { checkForUpdates, RELEASES_REPO, updateState } from "../update/check.ts";
import { writeRequest } from "../update/host.ts";

// The server as a whole: its health report (F26) and its own updates. All of it is the owner's (`routeRoles`). The checks are in admin/doctor.ts,
// which `camp-admin doctor` runs too; the release check and the hand-over to the host's updater are in update/.

const conflict = (reason: ConflictReason, message: string, hint: string, versions?: string[]) => new ApiException(apiError("conflict", { reason, ...(versions && { versions }) }, { message, hint }));

export default (handle: Registrar) => {
  handle(routes.serverDoctor, async (ctx) => {
    const { db, config, clock } = ctx.deps;
    return runChecks(realProbes({
      db, organisationId: ctx.principal!.organisationId, dataDir: config.dataDir, publicBaseUrl: config.publicBaseUrl, caddyAdminUrl: config.caddyAdminUrl,
      caddyHttpsUrl: config.caddyHttpsUrl ?? null, garageSuffix: config.garageSuffix, version: config.version, hostLevel: config.hostLevel, clock,
    }));
  });

  handle(routes.serverUpdateGet, (ctx) => updateState(ctx.deps, ctx.principal!.organisationId));

  handle(routes.serverUpdateCheck, async (ctx) => {
    const organisationId = ctx.principal!.organisationId;
    if (ctx.dryRun) {
      const auto = (await updateState(ctx.deps, organisationId)).updateAutomatically;
      return ctx.plan({ summary: "Would ask GitHub for the releases newer than this server.", wouldDo: [{ action: "check for updates", target: RELEASES_REPO }], warnings: auto ? ["Update Automatically is on: a newer release without breaking changes would be installed, and the server restarts for it."] : [] });
    }
    await checkForUpdates(ctx.deps, organisationId);
    const state = await updateState(ctx.deps, organisationId);
    await recordAudit(ctx.deps.db, { by: ctx.principal!, action: routeAuditAction.serverUpdateCheck, target: { type: "server_update", id: organisationId }, organisationId, ip: ctx.ip, detail: { newest: state.releases[0]?.version ?? null, failed: state.checkError !== null } });
    return state;
  });

  handle(routes.serverUpdateSettings, async (ctx) => {
    const { db, clock } = ctx.deps;
    const principal = ctx.principal!;
    const { checkAutomatically, updateAutomatically } = ctx.body;
    const set = { ...(checkAutomatically !== undefined && { checkAutomatically }), ...(updateAutomatically !== undefined && { updateAutomatically }), updatedAt: clock() };
    if (ctx.dryRun) {
      const says = [checkAutomatically !== undefined && `turn the 6-hourly check ${checkAutomatically ? "on" : "off"}`, updateAutomatically !== undefined && `turn automatic updates ${updateAutomatically ? "on" : "off"}`].filter(Boolean).join(" and ");
      return ctx.plan({ summary: `Would ${says}.`, wouldDo: [{ action: "change update settings", target: "server" }], warnings: updateAutomatically ? ["The server then restarts on its own when a newer release without breaking changes is found."] : [] });
    }
    await db.transaction(async (tx) => {
      await tx.insert(serverUpdate).values({ organisationId: principal.organisationId, ...set }).onConflictDoUpdate({ target: serverUpdate.organisationId, set });
      await recordAudit(tx, { by: principal, action: routeAuditAction.serverUpdateSettings, target: { type: "server_update", id: principal.organisationId }, organisationId: principal.organisationId, ip: ctx.ip, detail: { checkAutomatically, updateAutomatically } });
    });
    return updateState(ctx.deps, principal.organisationId);
  });

  handle(routes.serverUpdateStart, async (ctx) => {
    const { db, config, clock } = ctx.deps;
    const principal = ctx.principal!;
    const state = await updateState(ctx.deps, principal.organisationId);
    // Only a release the stored check holds is ever written for the updater: never the caller's own text.
    const release = state.releases.find((r) => r.version === (ctx.body.version ?? state.releases[0]?.version));
    if (!release) {
      throw conflict("update_not_offered", ctx.body.version ? "That version is not one of the newer releases on offer." : "No newer release is known.", "Check for updates first (`camp server update check`), then pick a version from `releases`.");
    }
    if (!state.canUpdate) throw conflict("update_no_updater", "This server has no updater, so an update cannot be started from here.", `Run it on the server: \`${upgradeCommand(release.version)}\`.`);
    const run = state.update;
    if (run.state === "running" || (run.state === "requested" && !run.notPickedUp)) {
      throw conflict("update_in_progress", `An update to ${run.version ?? "another version"} is already ${run.state}.`, "Wait for it to end: read the update's state again in a minute.");
    }
    const breaking = breakingUpTo(state.releases, release.version).map((r) => r.version);
    if (breaking.length > 0 && ctx.body.acceptBreaking !== true) {
      throw conflict("update_breaking", `The update to ${release.version} has breaking changes (in ${breaking.join(", ")}).`, "Read the notes of those releases, do what they ask, then start the update again with `acceptBreaking: true` (`--accept-breaking`).", breaking);
    }
    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would update the server from ${config.version} to ${release.version}. The server restarts, so requests fail for a moment.`,
        wouldDo: [{ action: "update the server", target: release.version }], warnings: breaking.map((v) => `Release ${v} has breaking changes: read its notes first.`),
      });
    }
    writeRequest(config.dataDir, release.version, clock());
    await recordAudit(db, { by: principal, action: routeAuditAction.serverUpdateStart, target: { type: "server_update", id: principal.organisationId }, organisationId: principal.organisationId, ip: ctx.ip, detail: { from: config.version, version: release.version, breaking } });
    return updateState(ctx.deps, principal.organisationId);
  });
};
