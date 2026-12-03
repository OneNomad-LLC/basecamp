import { deploymentFailureSchema } from "@nomad-deploy/schema/entities/deployment";
import { isNomadApiError, isNomadTimeoutError } from "@nomad-deploy/sdk/errors";
import type { Command } from "commander";
import { canPrompt, confirmByName } from "../confirm.ts";
import { deploymentIdArg, describeFailure } from "../deployment-view.ts";
import { CliError, exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import type { Context } from "../main.ts";
import { resolveAppOrOnly } from "../target-app.ts";

/** The server waits up to 90 seconds for a rollback to end (start, health check, switch). Wait longer than that. */
export const ROLLBACK_TIMEOUT_MS = 120_000;

/** For a target that did not start: what the server found, laid out like a failed deployment. Text mode only; JSON carries `detail`. */
function didNotStart(ctx: Context, e: unknown): void {
  if (ctx.json || !isNomadApiError(e) || e.code !== "rollback_target_unusable") return;
  const d = (e.detail ?? {}) as Record<string, unknown>;
  if (d["reason"] !== "did_not_start") return;
  const failure = deploymentFailureSchema.safeParse({
    step: d["step"], kind: d["kind"], reason: d["failureReason"], lastLines: d["lastLines"], nextAction: d["nextAction"], command: d["command"], servingDeploymentId: d["servingDeploymentId"],
  });
  if (failure.success) ctx.out.warn([`Deployment ${String(d["targetDeploymentId"])} did not start, so nothing changed.`, ...describeFailure(failure.data)].join("\n"));
}

export default function register(program: Command, ctx: Context): void {
  const rollback = program
    .command("rollback")
    .description("Make the previous version live again, without rebuilding. Traffic switches once the old version passes its health check")
    .argument("[app]", "app slug or id")
    .option("--to <deployment-id>", "roll back to this deployment instead of the one that was live before the current one (see `deployments list`)")
    .option("--yes", "do not ask first (a terminal asks; with no terminal it never asks)")
    .action(async (appArg: string | undefined, opts: { to?: string; yes?: boolean }) => {
      // No terminal (an agent, a script) or --json: never "the only app", because that meaning changes when a second app is made.
      const { project, app } = await resolveAppOrOnly(ctx, appArg, { guess: canPrompt(ctx) });
      const client = ctx.client();
      const params = { project, app };
      const body = opts.to === undefined ? {} : { deploymentId: deploymentIdArg(opts.to, "--to") };

      if (ctx.dryRun) return ctx.out.plan(await client.rollback({ params, body, dryRun: true, signal: ctx.signal }));

      // A rollback changes what visitors get, so a person at a terminal sees what it will do and says yes. An agent or a
      // script (no terminal, or --json) is never asked and needs no --yes: rolling back is what a default token is for.
      if (!opts.yes && canPrompt(ctx)) {
        const plan = await client.rollback({ params, body, dryRun: true, signal: ctx.signal });
        try {
          await confirmByName(ctx, {
            prompt: [plan.summary, ...plan.warnings.map((w) => `Warning: ${w}`), "This changes what visitors get now. Type yes to roll back:"].join("\n"),
            accept: ["yes", "y"],
          });
        } catch (e) {
          if (e instanceof CliError) throw usageError("That was not a yes, so nothing was rolled back.", `Run it again and type yes, or pass --yes. \`${nd} rollback --dry-run\` shows the plan.`);
          throw e;
        }
      }

      let live;
      try {
        live = await client.rollback({ params, body, signal: ctx.signal, timeoutMs: ROLLBACK_TIMEOUT_MS });
      } catch (e) {
        if (isNomadTimeoutError(e)) {
          throw new CliError({
            code: "timed_out",
            message: `The server did not answer within ${Math.round(ROLLBACK_TIMEOUT_MS / 1000)} seconds, so it is not known whether the rollback happened.`,
            hint: `Do not start another rollback yet. Run \`${nd} deployments list\` to see what is live now.`,
            exitCode: exitCodes.timedOut,
            detail: { timeoutMs: ROLLBACK_TIMEOUT_MS },
          });
        }
        didNotStart(ctx, e);
        throw e;
      }
      ctx.out.result(
        live,
        [
          `Rolled back: deployment ${live.id} is live now.`, `  ref: ${live.ref}`, `  url: ${live.url ?? "-"}`, "",
          `It reuses the image of the version you chose; nothing was built. Check it with \`${nd} deployments get ${live.id}\`.`,
          ...(live.note ? ["", `Note: ${live.note}`] : []), // the server says so only when the saved settings differ from the old version's
        ].join("\n"),
      );
    });
  ctx.supportsDryRun(rollback);

  helpAfter(
    rollback,
    [`${nd} rollback`, `${nd} rollback web --to dep_... --yes`, `${nd} rollback web --dry-run`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.operationFailed, exitCodes.conflict, exitCodes.timedOut],
    [
      "Goes back to the deployment that was live before the current one, or to --to <id>. Which app: the one named, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal, or with --json, it never guesses: with no app named and no link it is a usage error (exit 2) that lists the apps. Only a deployment that went live and still has its image can be chosen (the last 10 are kept); `deployments list` shows them.",
      "Asking: at a terminal it shows the target's id, ref and age and asks you to type yes; --yes skips that. With no terminal, or with --json, it never asks and does not need --yes: an agent with the default `rollback` scope can do it on its own. --dry-run prints the plan and changes nothing.",
      "On success it prints the deployment now live, its ref and its address. Nothing is rebuilt; it normally takes about a second, and the command waits up to 120 seconds (the server's own limit is 90).",
      "Outcomes and exit codes:",
      "  11  conflict, the server's message and hint are shown as they come: the target is already live or runs the image that is, a newer deployment went live first, or the rollback was cancelled. \"Still running\" (the answer carries the deployment and its status) means do not retry: it carries on by itself, check it with `deployments get <id>`.",
      "  7  rollback_target_unusable, with `detail.reason`: not_in_this_app (the id is not this app's), never_live (it never served traffic), image_removed (retention deleted its image), image_missing (the image is gone from the server), no_previous (nothing earlier to go back to), no_environment (the app was never deployed), did_not_start (the old version failed its health check: traffic did not move, and the reason, last lines, next action and the deployment still serving are shown).   10  the server does not answer in 120 seconds: the outcome is unknown, so run `deployments list` before trying again.",
      "  4  the token lacks the `rollback` scope; 5  app or deployment not found.",
      "Press Ctrl-C to stop waiting (exit 130); a rollback that has started still finishes on the server.",
      "The project comes from --project, then ND_PROJECT; with neither, the only project you can see is used.",
    ].join("\n"),
  );
}
