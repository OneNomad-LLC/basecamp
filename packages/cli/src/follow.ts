import { deploymentStatuses, type Deployment } from "@nomad-deploy/schema/entities/deployment";
import { isKnown } from "@nomad-deploy/schema/open-enum";
import type { LogLine } from "@nomad-deploy/schema/routes/logs";
import type { Client } from "@nomad-deploy/sdk/client";
import { isNomadStreamClosedError } from "@nomad-deploy/sdk/errors";
import { accessLost, isTransient } from "./errors.ts";
import { sleep } from "./sleep.ts";
import { createLogDedupe } from "./log-stream.ts";

// Follow one deployment to its end. Not in `commands/`: the loader treats every file there as a command.
// Used by `deploy`; any command that waits for a deployment (rollback, a "watch" command) can reuse it.
//
//   1. Read `deploymentsLogsStream` and hand each new line to `onLine`, until the stream's `end` event.
//   2. Then read the deployment ONCE and judge by its `status`. The end reason is never the verdict:
//      "finished" also covers a deployment that was replaced by a newer one.
//   3. If the stream drops without `end`, read the deployment; when it is not final, reconnect with `since` set to the
//      last line's time (the server sends that line again: it is dropped here). Reconnects are capped and so is the total time.
//   4. A deployment can sit `queued` behind another build of the same app with no log lines at all: that is just waiting.

const finalStatuses: readonly string[] = ["live", "failed", "cancelled", "superseded"];
/** True when the deployment will not change any more (superseded can still be the newest-but-one, but it is over). */
export const isFinal = (status: string): boolean => finalStatuses.includes(status);

export interface FollowOptions {
  client: Client;
  deploymentId: Deployment["id"];
  /** Aborted by Ctrl-C. */
  signal: AbortSignal;
  /** How long to follow before giving up, in milliseconds. */
  timeoutMs: number;
  /** Called once for each new log line, in order. */
  onLine: (line: LogLine) => void;
  /** Consecutive reconnects that received nothing before giving up. Default 5. */
  maxReconnects?: number;
  /** First wait before a reconnect, doubled each time up to 5 s. Default 250. */
  retryDelayMs?: number;
}

export type FollowResult =
  /** The deployment reached a final status; `deployment` is what `deploymentsGet` answered. Judge by `deployment.status`. */
  | { kind: "settled"; deployment: Deployment }
  /** Gave up: the time ran out (`time`) or the stream kept dropping (`connection`). The deployment goes on without us. */
  | { kind: "gave_up"; why: "time" | "connection"; deployment: Deployment | null }
  /** The person pressed Ctrl-C. The deployment goes on without us. */
  | { kind: "interrupted"; deployment: Deployment | null };

export async function followDeployment(opts: FollowOptions): Promise<FollowResult> {
  const { client, deploymentId, onLine } = opts;
  const maxReconnects = opts.maxReconnects ?? 5;
  let delay = opts.retryDelayMs ?? 250;
  const timer = AbortSignal.timeout(opts.timeoutMs);
  const stop = AbortSignal.any([opts.signal, timer]);
  const params = { deployment: deploymentId };

  // The server resends the lines at the `since` time; the dedupe drops those already shown.
  const dedupe = createLogDedupe();

  /** The deployment now, or null when it could not be read this time (a dropped connection, Ctrl-C). */
  const read = async (): Promise<Deployment | null> => {
    try {
      return await client.deploymentsGet({ params, signal: opts.signal });
    } catch (e) {
      if (!opts.signal.aborted && !isTransient(e)) throw e;
      return null;
    }
  };

  let failures = 0;
  for (;;) {
    let sawEnd = false;
    let gotAnything = false;
    dedupe.reopened();
    try {
      for await (const ev of client.deploymentsLogsStream({ params, ...(dedupe.newest && { query: { since: dedupe.newest } }), signal: stop })) {
        gotAnything = true;
        if (ev.event === "end") { sawEnd = true; break; }
        if (ev.event !== "log") continue; // step and status changes: the deployment is read when the stream ends
        const line = ev.data;
        if (dedupe.isRepeat(line)) continue; // shown before the connection dropped
        onLine(line);
      }
    } catch (e) {
      if (isNomadStreamClosedError(e) && e.reason === "access_revoked") throw accessLost(`deployment ${deploymentId}`); // reopening would only be refused
      if (!stop.aborted && !isTransient(e)) throw e;
      // Dropped, or stopped on purpose: either way look at the deployment next.
    }
    if (opts.signal.aborted) return { kind: "interrupted", deployment: await read() };
    if (timer.aborted) return { kind: "gave_up", why: "time", deployment: await read() };

    const deployment = await read();
    // A status this version has never heard of, read after the stream said `end`, is over too: it cannot be waited for (and is not `live`).
    if (deployment && (isFinal(deployment.status) || (sawEnd && !isKnown(deploymentStatuses, deployment.status)))) return { kind: "settled", deployment };

    // Not over: the stream dropped, or it ended and the deployment has not caught up. Look again after a pause.
    failures = gotAnything && !sawEnd ? 0 : failures + 1;
    if (failures > maxReconnects) return { kind: "gave_up", why: "connection", deployment };
    await sleep(delay, stop);
    delay = Math.min(delay * 2, 5000);
    if (opts.signal.aborted) return { kind: "interrupted", deployment: await read() };
    if (timer.aborted) return { kind: "gave_up", why: "time", deployment: await read() };
  }
}
