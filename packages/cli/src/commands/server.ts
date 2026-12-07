import { doctorText } from "@onenomad/schema/entities/doctor";
import { updateText } from "@onenomad/schema/entities/update";
import type { Command } from "commander";
import { CliError, exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import type { Context } from "../main.ts";

// The server as a whole: `camp server doctor` (F26) and `camp server update`. An update replaces the server itself, so the updater on the server
// does it; this only asks for it, and on a server without an updater says what to run there (`camp-admin upgrade`).

export default function register(program: Command, ctx: Context): void {
  const server = program.command("server").description("The server itself: check its health and update it (owner only)");

  const doctor = server.command("doctor").description("Check disk, memory, Docker, the builder image, certificates, the latest backup and its off-server copy, the version, migrations, databases and object storage")
    .action(async () => {
      const report = await ctx.client().serverDoctor({ signal: ctx.signal });
      ctx.out.result(report, doctorText(report));
      const failed = report.checks.filter((c) => c.status === "fail");
      if (failed.length > 0) {
        throw new CliError({
          code: "operation_failed", message: `${failed.length} of ${report.checks.length} checks failed: ${failed.map((c) => c.name).join(", ")}.`,
          hint: "Each failed check says what to do (the line starting with fix). Run this again after fixing them.", exitCode: exitCodes.operationFailed, detail: { failed: failed.map((c) => c.name) },
        });
      }
    });
  helpAfter(doctor, [`${nd} server doctor`, `${nd} server doctor --json`], [exitCodes.forbidden, exitCodes.operationFailed],
    "Each check is ok, warn or fail, with what was found and what to do. Exits 7 when any check failed (warnings do not). Only the owner may run it. When the API is down, run `camp-admin doctor` on the server.");

  // ---- Updates
  const ownerHelp = "Owner only; for a token, the `deploy` scope.";
  const onOff = (flag: string, value: string | undefined): boolean | undefined => {
    if (value === undefined) return undefined;
    if (value !== "on" && value !== "off") throw usageError(`${flag} must be on or off, not "${value}".`, `For example ${flag} off.`);
    return value === "on";
  };
  const update = server.command("update").description("The server's own updates: show the version, the newer releases and how the last update went, or change the two switches")
    .option("--auto <on|off>", "install a newer release by itself when a check finds one (default off; a release with breaking changes is never installed automatically)")
    .option("--check-automatically <on|off>", "ask GitHub for new releases every 6 hours (default on)")
    .action(async (opts: { auto?: string; checkAutomatically?: string }) => {
      const updateAutomatically = onOff("--auto", opts.auto), checkAutomatically = onOff("--check-automatically", opts.checkAutomatically);
      const client = ctx.client();
      if (updateAutomatically === undefined && checkAutomatically === undefined) { const u = await client.serverUpdateGet({ signal: ctx.signal }); return ctx.out.result(u, updateText(u)); }
      const res = await client.serverUpdateSettings({ body: { ...(updateAutomatically !== undefined && { updateAutomatically }), ...(checkAutomatically !== undefined && { checkAutomatically }) }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, `Check automatically: ${res.checkAutomatically ? "on" : "off"}. Update automatically: ${res.updateAutomatically ? "on" : "off"}.`);
    });
  ctx.supportsDryRun(update);
  helpAfter(update, [`${nd} server update`, `${nd} server update --json`, `${nd} server update --auto on`, `${nd} server update --check-automatically off`], [exitCodes.usage, exitCodes.forbidden],
    ["With no flags it shows the state: `releases` are the ones newer than the server, newest first, and `update.state` is none, requested, running, succeeded or failed. The notes of releases with breaking changes are printed in full.",
      "The check is one anonymous request to GitHub's public API; it says nothing about the server. With --auto on, a release with breaking changes still waits for a person.", ownerHelp].join("\n"));

  const check = update.command("check").description("Ask GitHub for new releases now, instead of waiting for the 6-hourly check")
    .action(async () => {
      const res = await ctx.client().serverUpdateCheck({ dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, updateText(res));
      if (res.checkError) throw new CliError({ code: "operation_failed", message: `The check failed: ${res.checkError}`, hint: "Try again later. The releases shown are those of the last check that worked.", exitCode: exitCodes.operationFailed });
    });
  ctx.supportsDryRun(check);
  helpAfter(check, [`${nd} server update check`, `${nd} server update check --json`], [exitCodes.forbidden, exitCodes.operationFailed], `Exits 7 when GitHub could not be asked. With --auto on, a newer release without breaking changes is started by this check. ${ownerHelp}`);

  const apply = update.command("apply").description("Update the server to the newest release, or to one of the releases on offer")
    .option("--to <version>", "one of the versions `server update` lists (default: the newest)")
    .option("--accept-breaking", "go ahead although a release on the way has breaking changes (read its notes first)")
    .action(async (opts: { to?: string; acceptBreaking?: boolean }) => {
      const res = await ctx.client().serverUpdateStart({ body: { ...(opts.to && { version: opts.to }), ...(opts.acceptBreaking && { acceptBreaking: true }) }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, `The update to ${res.update.version} is requested. The server restarts during it, so commands fail for a moment. See how it went: \`${nd} server update\`.`);
    });
  ctx.supportsDryRun(apply);
  helpAfter(apply, [`${nd} server update apply`, `${nd} server update apply --dry-run`, `${nd} server update apply --to 0.2.1`, `${nd} server update apply --accept-breaking`], [exitCodes.forbidden, exitCodes.validation, exitCodes.conflict],
    ["The updater on the server does the work; this only asks for it and returns at once. Poll `server update --json` until `update.state` is `succeeded` or `failed` (a failed update puts the old version back and shows the end of its log).",
      "Exits 11 when an update is already requested or running, when the version is not on offer, when a release on the way has breaking changes and --accept-breaking is not given, and when the server has no updater: then the hint has the command to run on the server (`sudo camp-admin upgrade --version <version>`).", ownerHelp].join("\n"));
}
