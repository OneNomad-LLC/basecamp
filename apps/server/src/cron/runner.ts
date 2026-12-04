import { and, eq, sql } from "drizzle-orm";
import { brand } from "@onenomad/schema/brand";
import { CRON_SECRET_ENV } from "@onenomad/schema/entities/cron";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import type { Db } from "../db/client.ts";
import { app, appEvent, cronRun, deployment, environment } from "../db/schema.ts";
import { containerName } from "../deploy/names.ts";
import { defaultReach } from "../deploy/deploy.job.ts";
import { inspectContainer } from "../docker/containers.ts";
import { logError, type Logger } from "../logger.ts";
import { varsOfSnapshot } from "../projects/env-vars.ts";
import type { CronJobRow, CronRunRow } from "./view.ts";

// One call of one job: record a run, call the app's live production container directly, record how it went.
//
//   - Direct: the container's own address on the apps network (or its published port on 127.0.0.1 where Docker's addresses are not
//     reachable from the host, as the deploy's health check does). Not through the proxy, so a cron call needs no certificate, no DNS,
//     and cannot be rate-limited or blocked by the app's public address.
//   - GET, with `Authorization: Bearer <secret>` where the secret is the one the live container was STARTED with (read from that
//     deployment's variable snapshot), so a rotated secret that has not been deployed yet does not break the calls.
//   - Never two at once for one job: the unique index `cron_run_one_running_uq` allows one `running` row per job.
//   - The app's answer is never read or stored, only its status.

export const USER_AGENT = `${brand.productName.replaceAll(" ", "-")}-cron/1`;
const STOPPED = "The server was stopping, so the call was cut short.";

export interface RunnerDeps {
  db: Db;
  key: Buffer;
  clock: () => Date;
  /** How to reach a container. Default: by the platform, as the deploy does (`defaultReach`). */
  reach?: "internal" | "published";
  log?: Logger;
  /** Aborted when the server stops: calls in progress end as failed instead of holding the shutdown for minutes. */
  signal?: AbortSignal;
}

const inFlight = new Set<Promise<unknown>>();
/** Resolves when every call in progress has ended. For shutdown and tests. */
export const idle = async (): Promise<void> => { while (inFlight.size > 0) await Promise.allSettled([...inFlight]); };

/** The live production deployment of an app and the CRON_SECRET it was started with (null: none, or it was deployed without one). */
export async function liveTarget(db: Db, key: Buffer, appId: string): Promise<{ live: typeof deployment.$inferSelect | null; secret: string | null }> {
  const [live] = await db.select({ d: deployment }).from(deployment)
    .innerJoin(environment, eq(environment.id, deployment.environmentId))
    .where(and(eq(deployment.appId, appId), eq(environment.kind, "production"), eq(deployment.status, "live")));
  if (!live) return { live: null, secret: null };
  const secret = varsOfSnapshot(live.d.envSnapshot, key).find((v) => v.key === CRON_SECRET_ENV)?.value ?? null;
  return { live: live.d, secret };
}

const noSecret = "The live version was deployed before this app had a cron secret, so it has no CRON_SECRET to check the call against. Deploy the app again.";

/** Fails a run that the target check or the call decided: one place that writes the end of a run. */
async function finish(d: RunnerDeps, job: CronJobRow, run: CronRunRow, end: { outcome: "succeeded" | "failed" | "timed_out" | "skipped"; statusCode?: number | null; error?: string | null; durationMs?: number }): Promise<CronRunRow> {
  const finishedAt = d.clock();
  const row = await d.db.transaction(async (tx) => {
    const [updated] = await tx.update(cronRun).set({
      outcome: end.outcome, statusCode: end.statusCode ?? null, error: end.error ?? null, finishedAt, durationMs: end.durationMs ?? 0,
    }).where(and(eq(cronRun.id, run.id), eq(cronRun.outcome, "running"))).returning();
    if (!updated) return run; // reaped meanwhile (the server was thought to be gone): leave what the reaper wrote
    // A failure is something a notification can pick up (task 7.x reads app_event rows with handled_at null).
    if (end.outcome === "failed" || end.outcome === "timed_out") {
      const [a] = await tx.select({ projectId: app.projectId }).from(app).where(eq(app.id, job.appId));
      if (a) {
        await tx.insert(appEvent).values({
          id: newId(idPrefixes.event), organisationId: job.organisationId, projectId: a.projectId, appId: job.appId, type: "cron.failed", subjectId: run.id,
          detail: { jobId: job.id, runId: run.id, path: job.path, schedule: job.schedule, outcome: end.outcome, statusCode: end.statusCode ?? null, error: end.error ?? null, trigger: run.trigger },
        });
      }
    }
    return updated;
  });
  return row;
}

type Target = { stop: Parameters<typeof finish>[3] } | { address: { host: string; port: number }; secret: string };

/** Everything that can be known without calling: is there a live version, does it hold the secret, is its container up. */
async function resolveTarget(d: RunnerDeps, job: CronJobRow): Promise<Target> {
  const { live, secret } = await liveTarget(d.db, d.key, job.appId);
  if (!live) return { stop: { outcome: "skipped", error: "The app has no live version to call." } };
  if (!secret) return { stop: { outcome: "skipped", error: noSecret } };
  const info = await inspectContainer(containerName(live.id));
  const address = (d.reach ?? defaultReach()) === "published" ? info?.publishedAddress : info?.internalAddress;
  if (!info?.running || !address) return { stop: { outcome: "failed", error: "The live version's container is not running." } };
  return { address, secret };
}

async function call(d: RunnerDeps, job: CronJobRow, run: CronRunRow, target: { address: { host: string; port: number }; secret: string }): Promise<CronRunRow> {
  const began = performance.now();
  const elapsed = () => Math.round(performance.now() - began);
  try {
    const signals = [AbortSignal.timeout(job.timeoutSeconds * 1000), ...(d.signal ? [d.signal] : [])];
    const res = await fetch(`http://${target.address.host}:${target.address.port}${job.path}`, {
      method: "GET", redirect: "manual", headers: { authorization: `Bearer ${target.secret}`, "user-agent": USER_AGENT }, signal: AbortSignal.any(signals),
    });
    await res.body?.cancel().catch(() => undefined);
    const ok = res.status >= 200 && res.status < 300;
    return await finish(d, job, run, {
      outcome: ok ? "succeeded" : "failed", statusCode: res.status, durationMs: elapsed(),
      error: ok ? null : res.status >= 300 && res.status < 400 ? `The app answered ${res.status}, a redirect. A cron call is not redirected: use the path the app serves.` : `The app answered ${res.status}.`,
    });
  } catch (e) {
    const { name, cause } = e as { name?: string; cause?: { code?: string } };
    if (d.signal?.aborted) return await finish(d, job, run, { outcome: "failed", durationMs: elapsed(), error: STOPPED });
    if (name === "TimeoutError") return await finish(d, job, run, { outcome: "timed_out", durationMs: elapsed(), error: `The app did not answer within ${job.timeoutSeconds} seconds.` });
    return await finish(d, job, run, { outcome: "failed", durationMs: elapsed(), error: `Could not reach the app${cause?.code ? ` (${cause.code})` : ""}.` });
  }
}

export interface Started {
  /** The run as recorded now: `running`, or already ended when the call was not made (`skipped`, or the container was down). */
  run: CronRunRow;
  /** Settles with the run as it ended. Never rejects. */
  done: Promise<CronRunRow>;
}

/**
 * Records a run and, unless it can be settled without calling, starts the call without waiting for it. `scheduledFor` is the time the
 * schedule called for (the moment of asking, for a run now).
 */
export async function startRun(d: RunnerDeps, job: CronJobRow, scheduledFor: Date, trigger: "schedule" | "manual"): Promise<Started> {
  const now = d.clock();
  const base = { id: newId(idPrefixes.cronRun), organisationId: job.organisationId, jobId: job.id, scheduledFor, startedAt: now, trigger, createdAt: now };
  const [run] = await d.db.insert(cronRun).values({ ...base, outcome: "running" })
    .onConflictDoNothing({ target: cronRun.jobId, where: sql`${cronRun.outcome} = 'running'` }).returning();
  if (!run) {
    const [skipped] = await d.db.insert(cronRun).values({
      ...base, id: newId(idPrefixes.cronRun), outcome: "skipped", finishedAt: now, durationMs: 0,
      error: "The previous run of this job was still going, so this one was not started.",
    }).returning();
    return { run: skipped!, done: Promise.resolve(skipped!) };
  }
  let target: Target;
  try {
    target = await resolveTarget(d, job);
  } catch (e) {
    // The check itself broke (Docker or the database): the run must not stay `running`.
    if (d.log) logError(d.log, e, "A cron call could not be made.", { jobId: job.id });
    target = { stop: { outcome: "failed", error: "The server could not make the call. See its log." } };
  }
  if ("stop" in target) {
    const ended = await finish(d, job, run, target.stop);
    return { run: ended, done: Promise.resolve(ended) };
  }
  const done = call(d, job, run, target).catch((e: unknown) => { if (d.log) logError(d.log, e, "A cron run could not be recorded.", { jobId: job.id }); return run; });
  inFlight.add(done);
  void done.finally(() => inFlight.delete(done));
  return { run, done };
}
