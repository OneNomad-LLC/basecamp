import { redeployCommand } from "@onenomad/schema/brand";
import type { App } from "@onenomad/schema/entities/app";
import type { Deployment, DeploymentFailure } from "@onenomad/schema/entities/deployment";
import type { Client } from "@onenomad/sdk/client";
import { CliError, exitCodes, operationFailed } from "./errors.ts";
import { followDeployment } from "./follow.ts";
import { formatLogLine, printLog } from "./log-stream.ts";
import { nd } from "./help.ts";
import type { Context } from "./main.ts";
import type { StreamWriter } from "./output.ts";

// What `camp deploy` does after the deployment exists: follow it, then turn how it ended into events, a message and an exit code.
// Judged by the deployment's status, never by how the stream ended. Not in `commands/`: the loader treats every file there as a command.
// (Moved out of commands/deploy.ts unchanged.)

const deployCommand = redeployCommand; // the one string the server's diagnosis prints too
export const showState = (id: string) => `${nd} deployments get ${id}`;
export const cancelIt = (id: string) => `${nd} deployments cancel ${id}`;

const minutes = (ms: number) => (ms % 3_600_000 === 0 ? `${ms / 3_600_000}h` : ms % 60_000 === 0 ? `${ms / 60_000}m` : `${Math.round(ms / 1000)}s`);

export const brief = (d: Deployment) => ({ id: d.id, status: d.status, url: d.url });

const servingText = (id: string | null, preview = false) =>
  preview ? `Production is unaffected${id ? `, and the preview keeps serving deployment ${id}` : ""}.`
  : id ? `Production is unaffected: deployment ${id} is still serving.` : "No earlier deployment is recorded as serving, so nothing in production changed.";

export interface OutcomeInput {
  client: Client;
  project: string;
  app: App;
  deployment: Deployment;
  timeoutMs: number;
  /** The `created` event's data, which carries the `next` commands. */
  created: { next: { state: string; cancel: string } };
  stream: StreamWriter;
}

export async function followToOutcome(ctx: Context, input: OutcomeInput): Promise<void> {
  const { client, project, app, deployment, timeoutMs, created, stream } = input;
    let result;
    try {
      result = await followDeployment({
        client, deploymentId: deployment.id, signal: ctx.signal, timeoutMs,
        // In text mode the build log is progress, not the result: stderr, so stdout holds only the result (the URL). --json keeps one event per line.
        onLine: (line) => (ctx.json ? printLog(stream, line, "build", true) : ctx.out.info(formatLogLine(line, "build", true))),
      });
    } catch (e) {
      // For example a token without `logs:read`: the deployment exists and carries on, so say how to reach it.
      if (!ctx.signal.aborted) ctx.out.warn(`Deployment ${deployment.id} was created and is NOT cancelled, but following it failed. Check it with \`${showState(deployment.id)}\`; cancel it with \`${cancelIt(deployment.id)}\`.`);
      throw e;
    }

    if (result.kind === "interrupted") {
      const now = result.deployment ?? deployment;
      stream.event("interrupted", { deployment: brief(now), cancelled: false, next: created.next });
      ctx.out.warn(`Stopped watching. Deployment ${deployment.id} was NOT cancelled: it keeps going on the server. Check it with \`${showState(deployment.id)}\`; cancel it with \`${cancelIt(deployment.id)}\`.`);
      throw ctx.signal.reason ?? new Error("interrupted");
    }

    if (result.kind === "gave_up") {
      const now = result.deployment ?? deployment;
      const why = result.why === "time" ? `It was still ${now.status} after ${minutes(timeoutMs)}.` : "The connection to the server's log kept dropping.";
      stream.event("timeout", { deployment: brief(now), why: result.why, cancelled: false, next: created.next });
      throw new CliError({
        code: "timed_out",
        message: `${why} Stopped waiting. Deployment ${deployment.id} was NOT cancelled and may still finish.`,
        hint: `Check it with \`${showState(deployment.id)}\`; cancel it with \`${cancelIt(deployment.id)}\`.${result.why === "time" ? ` To wait longer next time, pass --timeout (now ${minutes(timeoutMs)}).` : ""}`,
        exitCode: exitCodes.timedOut,
        detail: { deploymentId: deployment.id, status: now.status, why: result.why, next: created.next },
      });
    }

    // Judged by the deployment's status, never by how the stream ended.
    const final = result.deployment;
    const failure = final.failure;
    switch (final.status) {
      case "live": {
        const url = final.url;
        if (!url) ctx.out.warn(`Deployment ${final.id} is live but the server gave no address for it. \`${nd} apps get ${app.slug}\` shows it.`);
        stream.event("deployed", { deployment: final, url });
        if (!ctx.json) ctx.out.info(`Deployed ${final.id} to ${final.environmentKind === "preview" ? "a preview" : "production"} (app ${app.slug}).`);
        return stream.end("finished", url ?? undefined);
      }
      case "cancelled": {
        const serving = failure?.servingDeploymentId ?? null;
        stream.event("cancelled", { deployment: final, failure, servingDeploymentId: serving });
        if (!ctx.json) ctx.out.info(`Deployment ${final.id} was cancelled${failure?.reason ? `: ${failure.reason}` : "."} It is not an error to fix. ${servingText(serving, final.environmentKind === "preview")}`);
        return stream.end("cancelled");
      }
      case "superseded": {
        const newer = (await client.deploymentsList({ params: { project, app: app.id }, query: { limit: 5 }, signal: ctx.signal }).catch(() => null))?.items.find((d) => d.id !== final.id) ?? null;
        const wasLive = final.steps.some((s) => s.name === "switch_traffic" && s.status === "succeeded");
        stream.event("superseded", { deployment: final, wasLive, newer: newer && { id: newer.id, status: newer.status, url: newer.url } });
        throw operationFailed(
          `Deployment ${final.id} was replaced by a newer deployment${newer ? ` (${newer.id}, ${newer.status})` : ""} ${wasLive ? "after it went live" : "before it went live"}.`,
          newer?.url ? `Production now serves ${newer.id} at ${newer.url}. If you meant this version to win, run \`${deployCommand}\` again once the other deployment is done.` : `Look at \`${nd} deployments list\` to see what is serving, then run \`${deployCommand}\` again if needed.`,
          { deploymentId: final.id, status: final.status, wasLive, newer: newer && { id: newer.id, status: newer.status, url: newer.url } },
        );
      }
      default: {
        // failed (and, defensively, anything else that is not live)
        const f: DeploymentFailure | null = failure;
        const serving = f?.servingDeploymentId ?? null;
        stream.event("failed", { deployment: final, failure: f, servingDeploymentId: serving });
        const last = (f?.lastLines ?? []).slice(-10);
        throw operationFailed(
          [
            f ? `Deployment ${final.id} failed at the "${f.step}" step: ${f.reason}` : final.status === "failed" ? `Deployment ${final.id} failed, and the server recorded no reason.` : `Deployment ${final.id} ended with the status "${final.status}", which this version of ${nd} does not know. It is not live, so the deploy is treated as failed.`,
            ...(f?.logsHidden ? ["The last log lines are hidden: a token needs the logs:read scope to read logs."] : last.length ? ["Last log lines:", ...last.map((l) => `  ${l}`)] : []),
            servingText(serving, final.environmentKind === "preview"),
          ].join("\n"),
          f ? `${f.nextAction}${f.command && !f.nextAction.includes(f.command) ? ` Command: \`${f.command}\`` : ""}` : `Look at the log with \`${showState(final.id)}\`.`,
          { deploymentId: final.id, status: final.status, failure: f, servingDeploymentId: serving },
        );
      }
    }
}
