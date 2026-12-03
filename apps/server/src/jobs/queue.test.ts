import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { idPrefixes, newId } from "@nomad-deploy/schema/ids";
import { closeDb, createDb, type Db } from "../db/client.ts";
import { job } from "../db/schema.ts";
import type { Logger } from "../logger.ts";
import { seedOrganisation, withTestDb } from "../../test/db.ts";
import {
  cancelJob, enqueue, failStaleJobs, registerHandler, resetHandlers, runWorker, type JobHandler,
} from "./queue.ts";

const t = withTestDb();
let orgId: string;
const extraPools: Db[] = [];
const stops: Array<() => Promise<void>> = [];

beforeEach(async () => {
  await t.reset();
  resetHandlers();
  orgId = (await seedOrganisation(t.db)).id;
});
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const p of extraPools.splice(0)) await closeDb(p);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const add = (type: string, extra: Partial<Parameters<typeof enqueue>[1]> = {}) =>
  enqueue(t.db, { organisationId: orgId, type, payload: {}, ...extra });
const row = async (id: string) => (await t.db.select().from(job).where(eq(job.id, id)))[0]!;
async function until(fn: () => boolean | Promise<boolean>, ms = 90_000) {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(20);
  }
}

function startWorker(
  workerId: string,
  opts: { db?: Db; concurrency?: number; groupLimits?: Record<string, number>; staleAfterMs?: number; log?: Logger; housekeeping?: () => Promise<void>; reapIntervalMs?: number } = {},
) {
  const ctl = new AbortController();
  const done = runWorker({
    db: opts.db ?? t.db, workerId, pollIntervalMs: 20, concurrency: opts.concurrency ?? 4,
    groupLimits: opts.groupLimits ?? {}, signal: ctl.signal, staleAfterMs: opts.staleAfterMs, log: opts.log, housekeeping: opts.housekeeping, reapIntervalMs: opts.reapIntervalMs,
  });
  const stop = async () => { ctl.abort(); await done; };
  stops.push(stop);
  return { stop };
}
function secondPool() {
  const db = createDb(t.url);
  extraPools.push(db);
  return db;
}

describe("job queue", () => {
  it("runs an enqueued job with its payload and attempt, then marks it succeeded", async () => {
    let seen: unknown;
    registerHandler("echo", async (j) => { seen = j; });
    const id = await add("echo", { payload: { a: 1 } });
    startWorker("w1");
    await until(async () => (await row(id)).status === "succeeded");
    expect(seen).toEqual({ id, type: "echo", payload: { a: 1 }, attempt: 1 });
    const r = await row(id);
    expect(r.claimedBy).toBe("w1");
    expect(r.finishedAt).not.toBeNull();
  });

  it("enqueues inside a transaction and rolls back with it", async () => {
    await expect(t.db.transaction(async (tx) => {
      await enqueue(tx, { organisationId: orgId, type: "x", payload: {} });
      throw new Error("rollback");
    })).rejects.toThrow("rollback");
    expect(await t.db.select().from(job)).toHaveLength(0);
  });

  it("refuses to register a type twice", () => {
    registerHandler("a", async () => {});
    expect(() => registerHandler("a", async () => {})).toThrow(/already registered/);
  });

  it("two workers on separate pools never take the same job", async () => {
    const counts = new Map<string, number>();
    registerHandler("count", async (j) => { counts.set(j.id, (counts.get(j.id) ?? 0) + 1); await sleep(5); });
    const ids = await Promise.all(Array.from({ length: 60 }, () => add("count")));
    startWorker("w1", { db: secondPool() });
    startWorker("w2", { db: secondPool() });
    await until(async () => (await t.db.select().from(job).where(eq(job.status, "succeeded"))).length === 60);
    expect(ids.every((id) => counts.get(id) === 1)).toBe(true);
    const by = new Set((await t.db.select().from(job)).map((r) => r.claimedBy));
    expect(by).toEqual(new Set(["w1", "w2"]));
  });

  it("never exceeds the group limit of 2 with 3 workers and 10 jobs", async () => {
    let current = 0;
    let max = 0;
    registerHandler("build", async () => {
      max = Math.max(max, ++current);
      await sleep(150);
      current--;
    });
    for (let i = 0; i < 10; i++) await add("build", { concurrencyGroup: "build" });
    for (const w of ["w1", "w2", "w3"]) startWorker(w, { db: secondPool(), concurrency: 5, groupLimits: { build: 2 } });
    await until(async () => (await t.db.select().from(job).where(eq(job.status, "succeeded"))).length === 10);
    expect(max).toBe(2); // reached the limit, never above it
  });

  it("marks a throwing job failed with a short message and no stack", async () => {
    registerHandler("boom", async () => { throw new Error("it broke\n    at secret (file.ts:1:1)"); });
    const id = await add("boom");
    startWorker("w1");
    await until(async () => (await row(id)).status === "failed");
    const r = await row(id);
    expect(r.lastError).toBe("it broke");
    expect(r.attempts).toBe(1);
  });

  it("retries only when max_attempts allows, then fails", async () => {
    const attempts: number[] = [];
    registerHandler("flaky", async (j) => { attempts.push(j.attempt); throw new Error("nope"); });
    const id = await add("flaky", { maxAttempts: 2 });
    startWorker("w1");
    await until(async () => (await row(id)).status === "failed");
    expect(attempts).toEqual([1, 2]);
  });

  it("fails a job whose type has no handler", async () => {
    const id = await add("unknown");
    startWorker("w1");
    await until(async () => (await row(id)).status === "failed");
    expect((await row(id)).lastError).toMatch(/No handler/);
  });

  it("does not run a job before run_after", async () => {
    let ranAt = 0;
    registerHandler("later", async () => { ranAt = Date.now(); });
    const runAfter = new Date(Date.now() + 1000);
    const id = await add("later", { runAfter });
    startWorker("w1");
    await sleep(500);
    expect((await row(id)).status).toBe("queued");
    await until(async () => (await row(id)).status === "succeeded");
    expect(ranAt).toBeGreaterThanOrEqual(runAfter.getTime() - 50);
  });

  it("fails stale running jobs on start and leaves fresh ones alone", async () => {
    const mk = (claimedAt: Date) => t.db.insert(job).values({
      id: newId(idPrefixes.job), organisationId: orgId, type: "x", payload: {},
      status: "running", claimedBy: "dead", claimedAt,
    }).returning({ id: job.id }).then((r) => r[0]!.id);
    const stale = await mk(new Date(Date.now() - 10_000));
    const fresh = await mk(new Date());
    startWorker("w1", { staleAfterMs: 5_000 });
    await until(async () => (await row(stale)).status === "failed");
    expect((await row(stale)).lastError).toMatch(/Worker stopped responding/);
    expect((await row(fresh)).status).toBe("running");
    expect(await failStaleJobs(t.db, 5_000)).toBe(0);
  });

  it("cancels a queued job", async () => {
    const id = await add("never");
    expect(await cancelJob(t.db, id)).toBe("cancelled");
    const r = await row(id);
    expect(r.status).toBe("failed");
    expect(r.lastError).toBe("cancelled");
    expect(await cancelJob(t.db, id)).toBe("not-cancellable");
  });

  it("aborts a running job in this process and records it as cancelled", async () => {
    let started = false;
    const h: JobHandler = (_j, signal) => new Promise((_res, rej) => {
      started = true;
      signal.addEventListener("abort", () => rej(new Error("aborted")));
    });
    registerHandler("long", h);
    const id = await add("long", { maxAttempts: 3 });
    startWorker("w1");
    await until(() => started);
    expect(await cancelJob(t.db, id)).toBe("aborting");
    await until(async () => (await row(id)).status === "failed");
    const r = await row(id);
    expect(r.lastError).toBe("cancelled");
    expect(r.attempts).toBe(1); // cancelled jobs are not retried
  });

  it("graceful stop waits for the running handler", async () => {
    let finished = false;
    let started = false;
    registerHandler("slow", async () => { started = true; await sleep(400); finished = true; });
    const id = await add("slow");
    const w = startWorker("w1");
    await until(() => started);
    await w.stop();
    expect(finished).toBe(true);
    expect((await row(id)).status).toBe("succeeded");
    // and it claims nothing once stopped
    const later = await add("slow");
    await sleep(100);
    expect((await row(later)).status).toBe("queued");
  });

  // A4: upkeep rides the reap tick, and a failing one is logged, not fatal.
  it("runs housekeeping on the reap tick, and survives it failing", async () => {
    let calls = 0;
    const errors: string[] = [];
    const log: Logger = { warn: () => undefined, error: (_o, msg) => { errors.push(msg); } };
    const w = startWorker("upkeep", { reapIntervalMs: 30, log, housekeeping: async () => { calls++; if (calls === 2) throw new Error("upkeep broke"); } });
    await until(() => calls >= 4);
    expect(errors).toEqual(["Routine upkeep failed; the next tick tries again."]);
    await w.stop();
  });

  // A2: a database error that comes and goes must not take the server down.
  describe("when the database fails", () => {
    /** A handle whose next `failures` transactions (the claim) fail the way a lost connection does. */
    const flaky = (failures: number) => {
      const state = { left: failures };
      const db = new Proxy(t.db, {
        get(target, prop) {
          if (prop === "transaction" && state.left > 0) return () => { state.left--; return Promise.reject(new Error("Connection terminated unexpectedly")); };
          const v = (target as unknown as Record<string | symbol, unknown>)[prop];
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      return { db, state };
    };
    const capture = () => {
      const lines: Array<{ level: string; obj: Record<string, unknown>; msg: string }> = [];
      const log: Logger = {
        warn: (obj, msg) => { lines.push({ level: "warn", obj, msg }); },
        error: (obj, msg) => { lines.push({ level: "error", obj, msg }); },
      };
      return { lines, log };
    };

    it("logs a failed claim, backs off and carries on instead of rejecting", async () => {
      const { db, state } = flaky(2);
      const { lines, log } = capture();
      let ran = false;
      registerHandler("after-blip", async () => { ran = true; });
      const id = await add("after-blip");
      const w = startWorker("blip", { db: db as Db, log });
      await until(async () => (await row(id)).status === "succeeded");
      expect(ran).toBe(true);
      expect(state.left).toBe(0);
      const failed = lines.filter((l) => l.level === "error");
      expect(failed.length).toBeGreaterThanOrEqual(2);
      expect(failed[0]!.obj).toMatchObject({ reason: "unexpected error" });
      await w.stop(); // resolves: the worker never rejected
    });

    it("fails the job whose own query fails, not the worker", async () => {
      registerHandler("bad-query", async () => { await t.db.execute(sql`select * from no_such_table`); });
      registerHandler("fine", async () => undefined);
      const bad = await add("bad-query");
      const w = startWorker("inflight");
      await until(async () => (await row(bad)).status === "failed");
      expect((await row(bad)).lastError).toMatch(/Failed query/);
      const fine = await add("fine");
      await until(async () => (await row(fine)).status === "succeeded");
      await w.stop();
    });
  });
});
