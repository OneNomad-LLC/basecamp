import { takeLease } from "../cron/scheduler.ts";
import type { Db } from "../db/client.ts";
import { logError, type Logger } from "../logger.ts";
import { sleep } from "../sleep.ts";
import { HOUR_MS, hourOf, minuteOf } from "./maths.ts";
import { newSamplerState, sampleRound } from "./sample.ts";
import { fullHourSince, prune, rollUp } from "./store.ts";

// Usage sampling (F25): one timer in the server process and the cron scheduler's lease, so a second process would wait. It looks at the clock every
// few seconds (which also keeps the lease alive) and takes one round for each new minute. A round that is still going when the next minute comes is
// not stacked on: that minute is skipped.

export const USAGE_TICK_MS = 10_000;
const LEASE = "usage";
const PRUNE_EVERY_MS = 10 * 60_000;

export interface UsageSchedulerOptions {
  db: Db;
  clock: () => Date;
  dataDir: string;
  /** Names this process in the lease. */
  holder: string;
  log?: Logger;
  tickMs?: number;
  /** No timer: the caller runs `tick()` itself (tests). */
  manual?: boolean;
}

export function startUsageScheduler(o: UsageSchedulerOptions): { tick(): Promise<void>; stop(): Promise<void> } {
  const state = newSamplerState();
  let lastMinute = 0;
  let lastCatchUp = 0;
  let lastPrune = 0;
  let running: Promise<void> | null = null;

  async function round(): Promise<void> {
    const now = o.clock();
    if ((await takeLease(o.db, o.holder, now, LEASE)) === "no") return;
    const minute = minuteOf(now).getTime();
    if (minute <= lastMinute) return;
    lastMinute = minute;
    await sampleRound(o, state);
    // The hour that is going and the one before it, every minute; every hour, all that still has its minutes.
    await rollUp(o.db, new Date(hourOf(now).getTime() - HOUR_MS));
    if (now.getTime() - lastCatchUp >= HOUR_MS) { lastCatchUp = now.getTime(); await rollUp(o.db, fullHourSince(now)); }
    if (now.getTime() - lastPrune >= PRUNE_EVERY_MS) { lastPrune = now.getTime(); await prune(o.db, now); }
  }

  const tick = (): Promise<void> => {
    if (running) return running; // the previous round is still going: skip, do not stack
    running = round().catch((e: unknown) => { if (o.log) logError(o.log, e, "The usage sampler could not run its round; it tries again next minute.", {}); }).finally(() => { running = null; });
    return running;
  };

  const stopped = new AbortController();
  const loop = o.manual ? Promise.resolve() : (async () => {
    while (!stopped.signal.aborted) {
      await tick();
      await sleep(o.tickMs ?? USAGE_TICK_MS, stopped.signal);
    }
  })();
  return { tick, stop: async () => { stopped.abort(); await loop; await running; } };
}
