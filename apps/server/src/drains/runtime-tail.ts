import { eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { containerName } from "../deploy/names.ts";
import { deployment } from "../db/schema.ts";
import { followRuntimeLogs } from "../logs/store.ts";
import { sleep } from "../sleep.ts";
import type { DrainManager } from "./manager.ts";

// What the running apps print (task 10.8). The log store keeps no copy of it (Docker does, and the log routes read it from Docker), so a drain that wants
// runtime lines follows the containers of the live deployments, from where the server first saw them, and hands each line to the drain manager.
// When no drain wants runtime lines nothing is followed. A follower that ends (the container went away, Docker restarted) is started again next round
// from the time of its last line.

export const RUNTIME_TAIL_POLL_MS = 10_000;

export interface RuntimeTailOptions {
  db: Db;
  drains: Pick<DrainManager, "wantsRuntime" | "ingestLog">;
  clock: () => Date;
  pollMs?: number;
  /** Tests only: stands in for Docker. */
  follow?: typeof followRuntimeLogs;
  /** No timer: the caller runs `tick()` (tests). */
  manual?: boolean;
}

export function startRuntimeTail(o: RuntimeTailOptions): { tick(): Promise<void>; stop(): Promise<void> } {
  const follow = o.follow ?? followRuntimeLogs;
  const running = new Map<string, { abort: AbortController; last: Date }>();
  // Where each deployment's last follower stopped, so the next one starts there.
  const resume = new Map<string, Date>();
  let firstRound = true;
  let busy: Promise<void> | null = null;

  async function round(): Promise<void> {
    if (!o.drains.wantsRuntime()) { for (const f of running.values()) f.abort.abort(); running.clear(); return; }
    const now = o.clock();
    const live = await o.db.select({ id: deployment.id, startedAt: deployment.startedAt }).from(deployment).where(eq(deployment.status, "live"));
    const liveIds = new Set(live.map((d) => d.id));
    for (const [id, f] of running) if (!liveIds.has(id)) { f.abort.abort(); running.delete(id); }
    for (const id of resume.keys()) if (!liveIds.has(id)) resume.delete(id);
    for (const d of live) {
      if (running.has(d.id)) continue;
      // Present when the server started: from now. Gone live since: from when it started, so its first lines are not missed.
      const since = resume.get(d.id) ?? (firstRound ? now : d.startedAt ?? now);
      const entry = { abort: new AbortController(), last: since };
      running.set(d.id, entry);
      follow(containerName(d.id), (e) => {
        entry.last = new Date(e.timestamp);
        resume.set(d.id, entry.last);
        o.drains.ingestLog(d.id, e);
      }, { since, signal: entry.abort.signal }).catch(() => undefined).finally(() => { if (running.get(d.id) === entry) running.delete(d.id); });
      resume.set(d.id, since);
    }
    firstRound = false;
  }

  const tick = (): Promise<void> => (busy ??= round().catch(() => undefined).finally(() => { busy = null; }));
  const stopped = new AbortController();
  const loop = o.manual ? Promise.resolve() : (async () => {
    while (!stopped.signal.aborted) { await tick(); await sleep(o.pollMs ?? RUNTIME_TAIL_POLL_MS, stopped.signal); }
  })();
  return { tick, stop: async () => { stopped.abort(); await loop; for (const f of running.values()) f.abort.abort(); running.clear(); } };
}
