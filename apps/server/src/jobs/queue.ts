import { and, asc, eq, lt, lte, notInArray, sql } from "drizzle-orm";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import type { Db, DbOrTx } from "../db/client.ts";
import { job } from "../db/schema.ts";
import { logError, silentLogger, type Logger } from "../logger.ts";

export interface JobInfo {
  id: string;
  type: string;
  payload: Record<string, unknown>;
  /** 1 on the first run. */
  attempt: number;
}
export type JobHandler = (job: JobInfo, signal: AbortSignal) => Promise<void>;

export interface EnqueueInput {
  organisationId: string;
  type: string;
  payload: Record<string, unknown>;
  concurrencyGroup?: string;
  runAfter?: Date;
  /** Default 1: no retries, so a build never runs twice by accident. */
  maxAttempts?: number;
}

/** A job claimed longer ago than this is presumed orphaned by a dead worker. */
export const DEFAULT_STALE_AFTER_MS = 2 * 60 * 60 * 1000;
const REAP_INTERVAL_MS = 60_000;
const CLAIM_SCAN = 25;
const MAX_ERROR_LENGTH = 300;

/** Takes a DbOrTx so a job can be enqueued in the same transaction as the row it concerns. */
export async function enqueue(db: DbOrTx, input: EnqueueInput): Promise<string> {
  const id = newId(idPrefixes.job);
  await db.insert(job).values({
    id,
    organisationId: input.organisationId,
    type: input.type,
    payload: input.payload,
    concurrencyGroup: input.concurrencyGroup ?? null,
    maxAttempts: input.maxAttempts ?? 1,
    ...(input.runAfter ? { runAfter: input.runAfter } : {}),
  });
  return id;
}

// Handler registry and running-job table are module state: one server process, one registry.
const handlers = new Map<string, JobHandler>();
const running = new Map<string, AbortController>();
const cancelled = new Set<string>();

export function registerHandler(type: string, handler: JobHandler): void {
  if (handlers.has(type)) throw new Error(`A job handler for "${type}" is already registered`);
  handlers.set(type, handler);
}

/** For tests only. */
export function resetHandlers(): void {
  handlers.clear();
}

export type CancelResult = "cancelled" | "aborting" | "not-cancellable";

/**
 * A queued job is marked failed with "cancelled". A running job in this process has its
 * AbortSignal aborted; the handler decides how fast it stops, and the job ends up failed
 * with "cancelled" either way.
 * shortcut: a running job in another process is not reached (the abort controller lives in
 * the process memory), so it reports "not-cancellable"; phase 1 has one server process,
 * upgrade by polling a cancel_requested flag from the worker loop when there are several.
 */
export async function cancelJob(db: DbOrTx, jobId: string): Promise<CancelResult> {
  const queued = await db.update(job)
    .set({ status: "failed", lastError: "cancelled", finishedAt: sql`now()` })
    .where(and(eq(job.id, jobId), eq(job.status, "queued")))
    .returning({ id: job.id });
  if (queued.length > 0) return "cancelled";
  const ctl = running.get(jobId);
  if (!ctl) return "not-cancellable";
  cancelled.add(jobId);
  ctl.abort();
  return "aborting";
}

/** Fail jobs whose worker went away. They are not requeued: a build must not silently run twice. */
export async function failStaleJobs(db: DbOrTx, staleAfterMs = DEFAULT_STALE_AFTER_MS): Promise<number> {
  const mine = [...running.keys()];
  const rows = await db.update(job)
    .set({
      status: "failed",
      finishedAt: sql`now()`,
      lastError: "Worker stopped responding: the job was still running when its timeout passed. Check the server logs, then retry it.",
    })
    .where(and(
      eq(job.status, "running"),
      lt(job.claimedAt, sql`now() - ${staleAfterMs} * interval '1 millisecond'`),
      mine.length > 0 ? notInArray(job.id, mine) : undefined,
    ))
    .returning({ id: job.id });
  return rows.length;
}

async function claimOne(
  db: Db, workerId: string, groupLimits: Record<string, number>,
): Promise<{ id: string; type: string; payload: Record<string, unknown>; attempts: number } | null> {
  return db.transaction(async (tx) => {
    const candidates = await tx.select().from(job)
      .where(and(eq(job.status, "queued"), lte(job.runAfter, sql`now()`)))
      .orderBy(asc(job.createdAt), asc(job.id))
      .limit(CLAIM_SCAN)
      .for("update", { skipLocked: true });
    const full = new Set<string>();
    for (const c of candidates) {
      const group = c.concurrencyGroup;
      const limit = group ? groupLimits[group] : undefined;
      if (group && limit !== undefined) {
        if (full.has(group)) continue;
        // Try-lock, not lock: several groups in one scan could otherwise deadlock two workers.
        // Losing the race just means this group waits for the next poll.
        const lock = await tx.execute<{ ok: boolean }>(
          sql`select pg_try_advisory_xact_lock(hashtextextended(${"job-group:" + group}, 0)) as ok`);
        const [counted] = await tx.select({ count: sql<number>`count(*)::int` }).from(job)
          .where(and(eq(job.concurrencyGroup, group), eq(job.status, "running")));
        if (!lock.rows[0]?.ok || (counted?.count ?? 0) >= limit) { full.add(group); continue; }
      }
      await tx.update(job).set({
        status: "running", claimedBy: workerId, claimedAt: sql`now()`, startedAt: sql`now()`,
        attempts: c.attempts + 1, lastError: null,
      }).where(eq(job.id, c.id));
      return { id: c.id, type: c.type, payload: c.payload, attempts: c.attempts + 1 };
    }
    return null;
  });
}

/** One line, bounded, no stack. Handlers must keep secrets out of their error messages. */
function shortError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return (msg.split("\n")[0] ?? "").slice(0, MAX_ERROR_LENGTH) || "Job failed without a message";
}

async function runClaimed(db: Db, workerId: string, c: { id: string; type: string; payload: Record<string, unknown>; attempts: number }) {
  const ctl = new AbortController();
  running.set(c.id, ctl);
  let error: string | null = null;
  try {
    const handler = handlers.get(c.type);
    if (!handler) throw new Error(`No handler is registered for job type "${c.type}"`);
    await handler({ id: c.id, type: c.type, payload: c.payload, attempt: c.attempts }, ctl.signal);
  } catch (err) {
    error = shortError(err);
  }
  const wasCancelled = cancelled.delete(c.id);
  running.delete(c.id);
  const [row] = await db.select({ max: job.maxAttempts }).from(job).where(eq(job.id, c.id));
  const retry = error !== null && !wasCancelled && c.attempts < (row?.max ?? 1);
  // Guard on claimed_by: if the job was failed as stale meanwhile, do not overwrite that.
  await db.update(job).set(
    retry
      ? { status: "queued", claimedBy: null, claimedAt: null, lastError: error }
      : {
        status: error === null && !wasCancelled ? "succeeded" : "failed",
        lastError: wasCancelled ? "cancelled" : error,
        finishedAt: sql`now()`,
      },
  ).where(and(eq(job.id, c.id), eq(job.status, "running"), eq(job.claimedBy, workerId)));
}

export interface WorkerOptions {
  db: Db;
  workerId: string;
  pollIntervalMs: number;
  /** Most handlers this worker runs at once. */
  concurrency: number;
  /** Maximum running jobs per concurrency group across all workers, e.g. { build: 2 }. */
  groupLimits: Record<string, number>;
  /** Abort to stop claiming; runWorker resolves once running handlers finish. */
  signal: AbortSignal;
  staleAfterMs?: number;
  reapIntervalMs?: number;
  /** Where the worker reports what it could not do. Without one it stays silent. */
  log?: Logger;
  /** Run on every reap tick (about once a minute), for upkeep that belongs to no request. A failure is logged and does not stop the worker. */
  housekeeping?: () => Promise<void>;
  /** True while the server must not start work (a whole-server restore is replacing its database). Running jobs are not touched. */
  paused?: () => boolean;
  /** The longest wait after consecutive database failures. Default 30 s. */
  maxBackoffMs?: number;
}

export async function runWorker(o: WorkerOptions): Promise<void> {
  const inFlight = new Set<Promise<void>>();
  let wake: (() => void) | undefined;
  const sleep = (ms: number) => new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); o.signal.removeEventListener("abort", done); wake = undefined; resolve(); }
    wake = done;
    o.signal.addEventListener("abort", done, { once: true });
  });

  const log = o.log ?? silentLogger;
  const reap = () => failStaleJobs(o.db, o.staleAfterMs ?? DEFAULT_STALE_AFTER_MS)
    .catch((e: unknown) => { logError(log, e, "Could not check for jobs whose worker went away; the next check tries again."); return 0; })
    .then(() => o.housekeeping?.())
    .catch((e: unknown) => logError(log, e, "Routine upkeep failed; the next tick tries again."));
  await reap();
  let lastReap = Date.now();
  let failures = 0;

  while (!o.signal.aborted) {
    try {
      let claimedAny = false;
      while (!o.signal.aborted && inFlight.size < o.concurrency && !o.paused?.()) {
        const c = await claimOne(o.db, o.workerId, o.groupLimits);
        if (!c) break;
        claimedAny = true;
        const p: Promise<void> = runClaimed(o.db, o.workerId, c)
          // a failed status write must not kill the loop; the stale reaper covers it
          .catch((e: unknown) => logError(log, e, "A job ended but its final status could not be saved; the stale-job check fails it later.", { jobId: c.id }))
          .finally(() => { inFlight.delete(p); wake?.(); });
        inFlight.add(p);
      }
      if (Date.now() - lastReap >= (o.reapIntervalMs ?? REAP_INTERVAL_MS)) { await reap(); lastReap = Date.now(); }
      failures = 0;
      if (!claimedAny) await sleep(o.pollIntervalMs);
    } catch (e) {
      // A database blip (a restart, a dropped connection) must not end the worker: running jobs finish on their own
      // connections and the next poll picks up where this one stopped. Wait longer after each failure in a row.
      failures++;
      const retryInMs = Math.min(o.pollIntervalMs * 2 ** failures, o.maxBackoffMs ?? 30_000);
      logError(log, e, "The job worker could not reach the database; it will try again.", { failures, retryInMs });
      await sleep(retryInMs);
    }
  }
  await Promise.all(inFlight);
}
