import { prune as pruneAnalytics, rollUp as rollUpAnalytics } from "../analytics/store.ts";
import { takeLease } from "../cron/scheduler.ts";
import type { Db } from "../db/client.ts";
import { logError, type Logger } from "../logger.ts";
import { sleep } from "../sleep.ts";
import { DAY_MS, HOUR_MS } from "../usage/maths.ts";
import { prune, rollUp, startOfDay } from "./store.ts";

// Speed Insights (task 9.3) and Web Analytics (task 10.6, whose views are rolled up and pruned in the same rounds): every two minutes, under a database lease like the other timers, the day's reports are rolled into the daily figures. The hour
// after midnight also rolls up yesterday once more, so its last reports are in; after a restart the first round rolls up yesterday too.

export const INSIGHTS_TICK_MS = 120_000;
const LEASE = "insights";
const PRUNE_EVERY_MS = 30 * 60_000;

export interface InsightsSchedulerOptions {
  db: Db;
  clock: () => Date;
  holder: string;
  log?: Logger;
  tickMs?: number;
  /** No timer: the caller runs `tick()` itself (tests). */
  manual?: boolean;
}

export function startInsightsScheduler(o: InsightsSchedulerOptions): { tick(): Promise<void>; stop(): Promise<void> } {
  let first = true;
  let lastPrune = 0;
  let running: Promise<void> | null = null;

  async function round(): Promise<void> {
    const now = o.clock();
    if ((await takeLease(o.db, o.holder, now, LEASE)) === "no") { first = true; return; }
    const since = startOfDay(first ? now.getTime() - DAY_MS : now.getTime() - HOUR_MS);
    await rollUp(o.db, new Date(since));
    await rollUpAnalytics(o.db, new Date(since));
    first = false;
    if (now.getTime() - lastPrune >= PRUNE_EVERY_MS) { lastPrune = now.getTime(); await prune(o.db, now); await pruneAnalytics(o.db, now); }
  }

  const tick = (): Promise<void> => {
    if (running) return running;
    running = round().catch((e: unknown) => { first = true; if (o.log) logError(o.log, e, "Speed Insights could not roll up the day's reports; it tries again in two minutes.", {}); }).finally(() => { running = null; });
    return running;
  };

  const stopped = new AbortController();
  const loop = o.manual ? Promise.resolve() : (async () => {
    while (!stopped.signal.aborted) {
      await tick();
      await sleep(o.tickMs ?? INSIGHTS_TICK_MS, stopped.signal);
    }
  })();
  return { tick, stop: async () => { stopped.abort(); await loop; await running; } };
}
