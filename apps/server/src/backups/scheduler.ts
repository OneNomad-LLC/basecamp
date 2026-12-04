import { sql } from "drizzle-orm";
import { takeLease } from "../cron/scheduler.ts";
import type { Db } from "../db/client.ts";
import { backupSetting, organisation } from "../db/schema.ts";
import { logError, type Logger } from "../logger.ts";
import { sleep } from "../sleep.ts";
import { loadSettings, queueBackups, reapBackups, resolveTargets } from "./run.ts";

// The daily backup. One timer in the server process, the cron scheduler's lease so a second process would wait, and one claim per day:
//   at or after the daily time, if today's date (server time) is not the settings' `last_day`, the pass writes today into `last_day` (an update only one
//   pass can win) and queues a backup of every target. Days are served once even across restarts; a server that was off at the daily time serves that day
//   once when it starts (a day, or several, missed is one catch-up run, not one per day).

export const BACKUP_TICK_MS = 30_000;
const LEASE = "backups";

export interface BackupSchedulerOptions {
  db: Db;
  clock: () => Date;
  /** Names this process in the lease. */
  holder: string;
  log?: Logger;
  tickMs?: number;
  /** No timer: the caller runs `tick()` itself (tests). */
  manual?: boolean;
}

const pad = (n: number): string => String(n).padStart(2, "0");
/** The server's own calendar date and time of day, which is what "at 03:00" means. */
export const localDay = (d: Date): string => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const localTime = (d: Date): string => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

export function startBackupScheduler(o: BackupSchedulerOptions): { tick(): Promise<void>; stop(): Promise<void> } {
  async function pass(): Promise<void> {
    const now = o.clock();
    if ((await takeLease(o.db, o.holder, now, LEASE)) === "no") return;
    await reapBackups(o.db, now);
    const day = localDay(now);
    for (const org of await o.db.select({ id: organisation.id }).from(organisation)) {
      const s = await loadSettings(o.db, org.id);
      if (s.lastDay === day || localTime(now) < s.dailyAt) continue;
      const claimed = await o.db.insert(backupSetting).values({ organisationId: org.id, lastDay: day })
        .onConflictDoUpdate({ target: backupSetting.organisationId, set: { lastDay: day }, setWhere: sql`${backupSetting.lastDay} is distinct from ${day}` })
        .returning({ id: backupSetting.organisationId });
      if (claimed.length > 0) await queueBackups(o.db, o.clock, org.id, await resolveTargets(o.db, org.id), "schedule");
    }
  }

  let current: Promise<void> = Promise.resolve();
  const tick = (): Promise<void> => {
    current = current.then(pass).catch((e: unknown) => { if (o.log) logError(o.log, e, "The backup scheduler could not run its pass; it tries again.", {}); });
    return current;
  };
  const stopped = new AbortController();
  const loop = o.manual ? Promise.resolve() : (async () => {
    while (!stopped.signal.aborted) {
      await tick();
      await sleep(o.tickMs ?? BACKUP_TICK_MS, stopped.signal);
    }
  })();
  return { tick, stop: async () => { stopped.abort(); await loop; await current; } };
}
