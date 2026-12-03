import type { Deployment, DeploymentStatus } from "@nomad-deploy/schema/entities/deployment";
import type { LogLine } from "@nomad-deploy/schema/routes/logs";
import type { Client } from "@nomad-deploy/sdk/client";
import { isNomadApiError, isNomadContractError } from "@nomad-deploy/sdk/errors";

// Follow one deployment to its end. Not in `commands/`: the loader treats every file there as a command.
// Used by `deploy`; any command that waits for a deployment (rollback, a "watch" command) can reuse it.
//
//   1. Read `deploymentLogStream` and hand each new line to `onLine`, until the stream's `end` event.
//   2. Then read the deployment ONCE and judge by its `status`. The end reason is never the verdict:
//      "finished" also covers a deployment that was replaced by a newer one.
//   3. If the stream drops without `end`, read the deployment; when it is not final, reconnect with `since` set to the
//      last line's time (the server sends that line again: it is dropped here). Reconnects are capped and so is the total time.
//   4. A deployment can sit `queued` behind another build of the same app with no log lines at all: that is just waiting.

const finalStatuses: readonly DeploymentStatus[] = ["live", "failed", "cancelled", "superseded"];
/** True when the deployment will not change any more (superseded can still be the newest-but-one, but it is over). */
export const isFinal = (status: DeploymentStatus): boolean => finalStatuses.includes(status);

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

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });

/** A failure worth a reconnect: the network, a proxy answering in its own way, a 5xx. Anything the server says on purpose (4xx, a changed contract) is not. */
const retryable = (e: unknown): boolean => !(isNomadContractError(e) || (isNomadApiError(e) && e.status < 500));

export async function followDeployment(opts: FollowOptions): Promise<FollowResult> {
  const { client, deploymentId, onLine } = opts;
  const maxReconnects = opts.maxReconnects ?? 5;
  let delay = opts.retryDelayMs ?? 250;
  const timer = AbortSignal.timeout(opts.timeoutMs);
  const stop = AbortSignal.any([opts.signal, timer]);
  const params = { deploymentId };

  // Lines are told apart by time, stream and text. The server resends the lines at the `since` time, so remember how
  // many of each were already shown at the newest time and skip that many on the replay.
  let newest = "";
  const shown = new Map<string, number>();

  /** The deployment now, or null when it could not be read this time (a dropped connection, Ctrl-C). */
  const read = async (): Promise<Deployment | null> => {
    try {
      return await client.deploymentsGet({ params, signal: opts.signal });
    } catch (e) {
      if (!opts.signal.aborted && !retryable(e)) throw e;
      return null;
    }
  };

  let failures = 0;
  for (;;) {
    let sawEnd = false;
    let gotAnything = false;
    const replayed = new Map<string, number>();
    try {
      for await (const ev of client.deploymentLogStream({ params, ...(newest && { query: { since: newest } }), signal: stop })) {
        gotAnything = true;
        if (ev.event === "end") { sawEnd = true; break; }
        const line = ev.data;
        const key = `${line.stream}\u0000${line.line}`;
        if (line.timestamp > newest) { newest = line.timestamp; shown.clear(); replayed.clear(); }
        if (line.timestamp === newest) {
          const n = (replayed.get(key) ?? 0) + 1;
          replayed.set(key, n);
          if (n <= (shown.get(key) ?? 0)) continue; // shown before the connection dropped
          shown.set(key, n);
        }
        onLine(line);
      }
    } catch (e) {
      if (!stop.aborted && !retryable(e)) throw e;
      // Dropped, or stopped on purpose: either way look at the deployment next.
    }
    if (opts.signal.aborted) return { kind: "interrupted", deployment: await read() };
    if (timer.aborted) return { kind: "gave_up", why: "time", deployment: await read() };

    const deployment = await read();
    if (deployment && isFinal(deployment.status)) return { kind: "settled", deployment };

    // Not over: the stream dropped, or it ended and the deployment has not caught up. Look again after a pause.
    failures = gotAnything && !sawEnd ? 0 : failures + 1;
    if (failures > maxReconnects) return { kind: "gave_up", why: "connection", deployment };
    await sleep(delay, stop);
    delay = Math.min(delay * 2, 5000);
    if (opts.signal.aborted) return { kind: "interrupted", deployment: await read() };
    if (timer.aborted) return { kind: "gave_up", why: "time", deployment: await read() };
  }
}
