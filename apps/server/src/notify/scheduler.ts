import { takeLease } from "../cron/scheduler.ts";
import { logError } from "../logger.ts";
import { sleep } from "../sleep.ts";
import { deliverPending, type NotifyDeps } from "./deliver.ts";
import { probeApps, type MonitorDeps } from "./monitor.ts";

// One timer in the server process for notifications: every `tickMs` it sends what is waiting (deliver.ts), and once a minute it asks the live apps' health
// paths (monitor.ts). The cron scheduler's lease keeps a second server process from doing both twice.

export const NOTIFY_TICK_MS = 5_000;
export const PROBE_EVERY_MS = 60_000;
const LEASE = "notify";

export interface NotifySchedulerOptions extends NotifyDeps {
  /** Names this process in the lease. */
  holder: string;
  tickMs?: number;
  probeEveryMs?: number;
  reach?: MonitorDeps["reach"];
  /** No timer: the caller runs `tick()` itself (tests). */
  manual?: boolean;
}

export function startNotifyScheduler(o: NotifySchedulerOptions): { tick(): Promise<void>; stop(): Promise<void> } {
  let lastProbe = 0;
  async function pass(): Promise<void> {
    const now = o.clock();
    if ((await takeLease(o.db, o.holder, now, LEASE)) === "no") return;
    if (now.getTime() - lastProbe >= (o.probeEveryMs ?? PROBE_EVERY_MS)) {
      lastProbe = now.getTime();
      await probeApps({ db: o.db, clock: o.clock, ...(o.log && { log: o.log }), ...(o.reach && { reach: o.reach }) });
    }
    await deliverPending(o);
  }

  let current: Promise<void> = Promise.resolve();
  const tick = (): Promise<void> => {
    current = current.then(pass).catch((e: unknown) => { if (o.log) logError(o.log, e, "The notification scheduler could not run its pass; it tries again.", {}); });
    return current;
  };
  const stopped = new AbortController();
  const loop = o.manual ? Promise.resolve() : (async () => {
    while (!stopped.signal.aborted) {
      await tick();
      await sleep(o.tickMs ?? NOTIFY_TICK_MS, stopped.signal);
    }
  })();
  return { tick, stop: async () => { stopped.abort(); await loop; await current; } };
}
