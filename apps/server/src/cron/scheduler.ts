import { and, asc, eq, isNotNull, lt, lte, or } from "drizzle-orm";
import { cronLimits } from "@onenomad/schema/entities/cron";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import type { Db } from "../db/client.ts";
import { cronJob, cronRun, schedulerLease } from "../db/schema.ts";
import { logError } from "../logger.ts";
import { sleep } from "../sleep.ts";
import { idle, startRun, type RunnerDeps } from "./runner.ts";
import { countRuns, nextRun } from "./schedule.ts";

// The scheduler: one timer in the server process (not the job queue: a queue row per job per minute would be mostly noise, and the
// next run time lives on the job). Each tick:
//   1. take or renew the lease, so that a second server process would wait instead of calling every job twice;
//   2. end runs that were left `running` by a process that is gone;
//   3. for every enabled job whose `next_run_at` has passed: move `next_run_at` first (the claim: an update that only one tick can win),
//      then call. A job that is MORE than `missedAfterMs` overdue was not served on time because the server was off or stuck:
//      it is not caught up. One `missed` run is recorded and the next run is worked out from now;
//   4. now and then, remove runs older than 30 days.

export const TICK_MS = 5_000;
/** A job this far past due missed its time (a tick is never this late). */
export const MISSED_AFTER_MS = 2 * 60_000;
const LEASE_MS = 30_000;
const LEASE_NAME = "cron";
/** The longest a call can take is 5 minutes (`cronLimits.timeoutMaxSeconds`): a `running` row older than this belongs to nobody. */
const ZOMBIE_AFTER_MS = (cronLimits.timeoutMaxSeconds + 60) * 1000;
const PRUNE_EVERY_MS = 10 * 60_000;
const DAY_MS = 86_400_000;

export interface SchedulerOptions extends RunnerDeps {
  /** Names this process in the lease. */
  holder: string;
  tickMs?: number;
  /** No timer: the caller runs `tick()` itself (tests). */
  manual?: boolean;
  missedAfterMs?: number;
}

export interface Scheduler {
  /** One pass, now. The timer calls it; tests call it with a clock they control. Resolves when the pass is done, not when its calls end. */
  tick(): Promise<void>;
  /** Stops the timer and waits for a pass in progress. Calls in progress are cut short by the signal the caller aborts. */
  stop(): Promise<void>;
}

/** Takes or renews the named lease (the cron scheduler's, and the backup scheduler's own). */
export async function takeLease(db: Db, holder: string, now: Date, name = LEASE_NAME): Promise<"held" | "taken" | "no"> {
  const [before] = await db.select().from(schedulerLease).where(eq(schedulerLease.name, name));
  const expiresAt = new Date(now.getTime() + LEASE_MS);
  const rows = await db.insert(schedulerLease).values({ name, holder, expiresAt })
    .onConflictDoUpdate({ target: schedulerLease.name, set: { holder, expiresAt }, setWhere: or(eq(schedulerLease.holder, holder), lt(schedulerLease.expiresAt, now)) })
    .returning({ holder: schedulerLease.holder });
  if (rows.length === 0) return "no";
  return before?.holder === holder ? "held" : "taken";
}

/** Ends what a process that is gone left `running`. `all`: the lease just changed hands, so every running row is from the old holder. */
async function reapRuns(db: Db, now: Date, all: boolean): Promise<void> {
  await db.update(cronRun).set({ outcome: "failed", finishedAt: now, error: "The server stopped before this run finished, so how it went is not known." })
    .where(and(eq(cronRun.outcome, "running"), all ? undefined : lt(cronRun.startedAt, new Date(now.getTime() - ZOMBIE_AFTER_MS))));
}

export function startScheduler(o: SchedulerOptions): Scheduler {
  const missedAfter = o.missedAfterMs ?? MISSED_AFTER_MS;
  let lastPrune = 0;
  let current: Promise<void> = Promise.resolve();

  async function serve(job: typeof cronJob.$inferSelect, now: Date): Promise<void> {
    const due = job.nextRunAt!;
    const next = nextRun(job.schedule, job.timeZone, now);
    // The claim. Only one tick moves a given `next_run_at`.
    const claimed = await o.db.update(cronJob).set({ nextRunAt: next }).where(and(eq(cronJob.id, job.id), eq(cronJob.nextRunAt, due))).returning({ id: cronJob.id });
    if (claimed.length === 0) return;
    if (now.getTime() - due.getTime() > missedAfter) {
      const count = 1 + countRuns(job.schedule, job.timeZone, due, now, 1000);
      await o.db.insert(cronRun).values({
        id: newId(idPrefixes.cronRun), organisationId: job.organisationId, jobId: job.id, scheduledFor: due, startedAt: now, finishedAt: now, durationMs: 0,
        outcome: "missed", trigger: "schedule", createdAt: now,
        error: `The server was not running at ${due.toISOString()}${count > 1 ? ` or at ${count - 1} later time${count > 2 ? "s" : ""} since` : ""}. A missed run is not made up.`,
      });
      return;
    }
    await startRun(o, job, due, "schedule");
  }

  async function pass(): Promise<void> {
    const now = o.clock();
    const lease = await takeLease(o.db, o.holder, now);
    if (lease === "no") return;
    await reapRuns(o.db, now, lease === "taken");
    const due = await o.db.select().from(cronJob)
      .where(and(eq(cronJob.enabled, true), isNotNull(cronJob.nextRunAt), lte(cronJob.nextRunAt, now))).orderBy(asc(cronJob.nextRunAt)).limit(200);
    for (const job of due) {
      try { await serve(job, now); } catch (e) { if (o.log) logError(o.log, e, "A cron job could not be started; the next pass tries again.", { jobId: job.id }); }
    }
    if (now.getTime() - lastPrune >= PRUNE_EVERY_MS) {
      lastPrune = now.getTime();
      await o.db.delete(cronRun).where(lt(cronRun.createdAt, new Date(now.getTime() - cronLimits.keepRunsDays * DAY_MS)));
    }
  }

  const tick = (): Promise<void> => {
    // Passes never overlap: a slow one delays the next.
    current = current.then(pass).catch((e: unknown) => { if (o.log) logError(o.log, e, "The cron scheduler could not run its pass; it tries again.", {}); });
    return current;
  };

  const stopped = new AbortController();
  const loop = o.manual ? Promise.resolve() : (async () => {
    while (!stopped.signal.aborted) {
      await tick();
      await sleep(o.tickMs ?? TICK_MS, stopped.signal);
    }
  })();

  return {
    tick,
    stop: async () => { stopped.abort(); await loop; await idle(); },
  };
}

/** Exported for the API's handlers: the moment a job runs next, or null when it is off or never matches. */
export const nextRunFor = (job: { schedule: string; timeZone: string; enabled: boolean }, now: Date): Date | null => (job.enabled ? nextRun(job.schedule, job.timeZone, now) : null);
