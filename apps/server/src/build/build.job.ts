import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { StoredStep } from "@onenomad/schema/entities/deployment";
import { deploymentStepNames } from "@onenomad/schema/entities/deployment";
import { ApiException } from "@onenomad/schema/errors";
import type { Db, DbOrTx } from "../db/client.ts";
import { app, deployment, environment } from "../db/schema.ts";
import { removeImage } from "../docker/images.ts";
import { flagsBaseUrlFor } from "../flags/store.ts";
import type { Deps } from "../http/deps.ts";
import { ensureCronSecret } from "../cron/secret.ts";
import { readVercelCrons } from "../cron/vercel-json.ts";
import { diagnose } from "../deploy/diagnose.ts";
import { buildLimitsFor, loadBaseFacts } from "../deploy/facts.ts";
import { NEXT_DEPLOYMENT_ID_ENV } from "../deploy/skew.ts";
import { enqueue, registerHandler, type JobInfo } from "../jobs/queue.ts";
import { appendLog, closeLog, lastLines, redact, type LogTarget } from "../logs/store.ts";
import { envRecord, secretValues, snapshotEnv, type EnvUrls } from "../projects/env-vars.ts";
import { sleep } from "../sleep.ts";
import { tryReport } from "../github/report.ts";
import { tryRecordDeployFailed } from "../notify/events.ts";
import { pendingBucketsFor } from "../buckets/provision.job.ts";
import { BuildPlanError, BuildStepError, executePlan, planBuild } from "./plan.ts";
import { extractUpload } from "./upload.ts";
import { DiskLowError, diskSpace, tooFullToBuild } from "../usage/disk.ts";

export const BUILD_JOB_TYPE = "build";
export const DEPLOY_JOB_TYPE = "deploy";
/** At most two builds run at once across the server (set by the worker's group limits in main.ts). */
export const BUILD_GROUP = "build";

/** The detected framework goes into the deployment's config snapshot (so a rollback to it keeps it); the deploy job reads it with `frameworkOf`. */
async function recordFramework(db: Db, deploymentId: string, framework: string): Promise<void> {
  await db.update(deployment).set({ configSnapshot: sql`coalesce(${deployment.configSnapshot}, '{}'::jsonb) || ${JSON.stringify({ framework, ...(framework === "nextjs" ? { skewId: deploymentId } : {}) })}::jsonb` })
    .where(eq(deployment.id, deploymentId));
}

const LAST_LINES = 20;
const LOCK_POLL_MS = 250;
/** The longest a build waits for a bucket an import is still making (the first one also starts the storage container). */
const BUCKET_WAIT_MS = 3 * 60_000;

/** The one place that knows the job type, the concurrency group and the payload shape. Call inside the transaction that creates the deployment. */
export function enqueueBuild(db: DbOrTx, d: { id: string; organisationId: string }): Promise<string> {
  return enqueue(db, { organisationId: d.organisationId, type: BUILD_JOB_TYPE, payload: { deploymentId: d.id }, concurrencyGroup: BUILD_GROUP });
}

/** The image tag for a deployment's build. Stored in `deployment.image`, so a rollback can find it. */
export const imageTag = (appId: string, deploymentId: string): string => `nomad/${appId}:${deploymentId}`;

export interface BuildContext {
  db: Db;
  dataDir: string;
  /** The install key: reads the app's secret variables when a build starts. */
  encryptionKey: Buffer;
  /** The server's mode, which decides the address of the object storage an attached bucket injects (task 6.5). */
  urls?: EnvUrls;
  /** Tests only: a time limit in milliseconds that replaces the app's (or the server's) limit in minutes. */
  timeoutMs?: number;
}

/** `*.job.ts` convention: the default export receives the server deps and registers the handler. */
export default function registerBuildJob(deps: Pick<Deps, "db" | "key"> & { config: Pick<Deps["config"], "dataDir"> & Partial<Pick<Deps["config"], "appsDomain" | "ipTls" | "publicBaseUrl">> }): void {
  const ctx = {
    db: deps.db, dataDir: deps.config.dataDir, encryptionKey: deps.key,
    urls: { appsDomain: deps.config.appsDomain ?? null, ipTls: deps.config.ipTls ?? false, ...(deps.config.publicBaseUrl ? { flagsBaseUrl: flagsBaseUrlFor(deps.config.publicBaseUrl) } : {}) },
  };
  registerHandler(BUILD_JOB_TYPE, (job, signal) => runBuild(ctx, job, signal));
}

const iso = (d = new Date()) => d.toISOString();

function stepsWith(build: Partial<StoredStep> & Pick<StoredStep, "status">, others: StoredStep["status"]): StoredStep[] {
  return deploymentStepNames.map((name) =>
    name === "build"
      ? { name, startedAt: null, finishedAt: null, ...build }
      : { name, status: others, startedAt: null, finishedAt: null },
  );
}

interface AppLock {
  release: () => Promise<void>;
  /** Aborts when the lock's connection fails: Postgres then drops the lock, and a second build of the app could start. */
  lost: AbortSignal;
}

/**
 * Hold a per-app Postgres advisory lock on its own connection. Polls so an abort ends the wait. Returns null if aborted.
 * The connection has an error listener: without one, a dropped connection (a Postgres restart) is an unhandled `error`
 * event, which ends the whole server process.
 * shortcut: a build that waits here still holds one of the two build slots; per-app ordering belongs in the queue's
 * claim (skip a job whose app already has one running), which is a change to jobs/queue.ts. Revisit when two apps
 * deploy at once often enough for a third deploy of one of them to hold up the other.
 */
async function lockApp(db: Db, appId: string, signal: AbortSignal): Promise<AppLock | null> {
  const client = await db.$client.connect();
  const lost = new AbortController();
  const onError = (e: Error) => lost.abort(e);
  client.on("error", onError);
  const run = async (fn: "pg_try_advisory_lock" | "pg_advisory_unlock") => {
    const res = await client.query<{ ok: boolean }>(`select ${fn}(hashtextextended($1, 0)) as ok`, ["build-app:" + appId]);
    return res.rows[0]?.ok === true;
  };
  const done = (broken: boolean) => {
    client.removeListener("error", onError);
    client.release(broken || lost.signal.aborted);
  };
  try {
    while (!signal.aborted) {
      if (await run("pg_try_advisory_lock")) {
        return {
          lost: lost.signal,
          release: async () => {
            let broken = false;
            try { if (!lost.signal.aborted) await run("pg_advisory_unlock"); } catch { broken = true; } finally { done(broken); }
          },
        };
      }
      await sleep(LOCK_POLL_MS, signal);
    }
  } catch (e) {
    done(true);
    throw e;
  }
  done(false);
  return null;
}

/** What the diagnosis calls the failing build step: the builder's own step, "detect" when the folder was not recognised, nothing for anything else. */
function buildStepOf(err: unknown): string | undefined {
  if (err instanceof BuildStepError) return err.step;
  if (err instanceof BuildPlanError) return "detect";
  return undefined;
}

/** What to tell the log about an error that is not already in the build output, so the diagnosis can quote it. */
function explain(err: unknown): string | null {
  // The automatic builder's output is already in the log. A Dockerfile build's failing line (with the exit code, 137 when
  // a step was killed for memory) is only in the error, so the log gets it.
  if (err instanceof BuildStepError) return err.method === "dockerfile" ? err.message : null;
  if (err instanceof BuildPlanError) return `${err.message} ${err.hint}`;
  if (err instanceof DiskLowError) return err.message;
  if (err instanceof ApiException) return `${err.error.message} ${err.error.hint}`;
  return "The server hit an unexpected error while building. Check the server logs, then deploy again.";
}

/**
 * The build handler. Exported for tests; the server reaches it through the default export above.
 * Rethrows after recording a failure, so the queue marks the job failed too. A cancel returns normally.
 */
export async function runBuild(ctx: BuildContext, job: Pick<JobInfo, "payload">, signal: AbortSignal): Promise<void> {
  const { db, dataDir } = ctx;
  const deploymentId = job.payload.deploymentId;
  if (typeof deploymentId !== "string") throw new Error("The build job has no deploymentId in its payload.");
  const [dep] = await db.select().from(deployment).where(eq(deployment.id, deploymentId));
  if (!dep || dep.status !== "queued") return; // gone, cancelled or already built: nothing to do
  const [theApp] = await db.select().from(app).where(eq(app.id, dep.appId));
  if (!theApp) return;

  const target: LogTarget = { dataDir, deploymentId };
  const secrets: string[] = []; // the values of the app's secret variables, once read below: masked in the log and the diagnosis
  const writes: Promise<void>[] = [];
  const log = (stream: "stdout" | "system", text: string) => {
    writes.push(appendLog(target, { stream, step: "build", text }, { secrets }).catch(() => undefined));
  };

  // Two builds of one app share a cache volume, so the second waits (still "queued") for the first.
  const lock = await lockApp(db, theApp.id, signal);
  const unlock = lock?.release;
  const workDir = join(dataDir, "builds", deploymentId);
  // The limits this build runs under: the app's own build settings, else the server's defaults. Not the running app's limits.
  const buildLimits = buildLimitsFor(theApp.buildSettings);
  const timeoutMs = ctx.timeoutMs ?? buildLimits.timeoutMinutes * 60_000;
  const tag = imageTag(theApp.id, deploymentId);
  let startedAt = new Date();
  // A build that ends here (failed or cancelled) never reaches the deploy job, which is what closes a log otherwise.
  const finishLog = async () => {
    await Promise.all(writes);
    await closeLog(target).catch(() => undefined);
  };
  const cancel = async () => {
    const at = iso();
    await db.update(deployment).set({
      status: "cancelled", finishedAt: sql`now()`, failure: diagnose({
        ...(await loadBaseFacts(db, dep, theApp)), step: "build", buildStep: "cancelled", cancelled: true, lastLines: [], secrets,
      }),
      steps: stepsWith({ status: "skipped", startedAt: iso(startedAt), finishedAt: at }, "skipped"),
    }).where(and(eq(deployment.id, deploymentId), sql`${deployment.status} in ('queued', 'building')`));
    await tryReport(db, dep);
    log("system", "Build cancelled.");
    await finishLog();
  };

  // The time limit stops the build the way a cancel does: through this signal, which the builder watches. The outer
  // `signal` stays the user's cancel, so the two can be told apart afterwards.
  const stop = new AbortController();
  const onCancel = () => stop.abort(signal.reason);
  signal.addEventListener("abort", onCancel, { once: true });
  if (signal.aborted) onCancel();
  let timedOut = false;
  let lockLost = false;
  lock?.lost.addEventListener("abort", () => { lockLost = true; stop.abort(new Error("The build lost its lock on the app.")); }, { once: true });
  let timer: NodeJS.Timeout | undefined;

  try {
    if (!unlock) return await cancel();
    // Claim: only a queued deployment starts building, so a cancel that landed while we waited wins.
    // The clock starts here: the wait for the app's lock above (another build of this app) is not this build's time.
    startedAt = new Date();
    const snapshot = {
      ...(dep.configSnapshot ?? {
        port: theApp.port, healthCheckPath: theApp.healthCheckPath, cpuLimit: theApp.cpuLimit,
        memoryLimitMb: theApp.memoryLimitMb, buildSettings: theApp.buildSettings,
      }),
      buildLimits,
    };
    const claimed = await db.update(deployment).set({
      status: "building", startedAt: sql`now()`,
      steps: stepsWith({ status: "running", startedAt: iso(startedAt) }, "pending"),
      configSnapshot: snapshot,
    }).where(and(eq(deployment.id, deploymentId), eq(deployment.status, "queued"))).returning({ id: deployment.id });
    if (claimed.length === 0) return;
    log("system", "Build started.");
    timer = setTimeout(() => { timedOut = true; stop.abort(new Error("The build ran past its time limit.")); }, timeoutMs);

    try {
      const disk = await diskSpace(dataDir);
      if (tooFullToBuild(disk)) throw new DiskLowError(disk);
      if (!dep.sourceUploadId) throw new Error("This deployment has no uploaded source to build.");
      await mkdir(workDir, { recursive: true });
      log("system", "Unpacking the upload.");
      await extractUpload({ dataDir, uploadId: dep.sourceUploadId, destDir: workDir });
      const plan = await planBuild(workDir, theApp.buildSettings);
      log("system", plan.summary);
      if (plan.framework) await recordFramework(db, deploymentId, plan.framework);
      for (const w of plan.warnings) log("system", `Warning: ${w}`);
      // The variables are read here, once: this set builds the image and (from the row) starts its container, so a change made
      // meanwhile applies to the next deploy. Encrypted on the row because plain values are in it too.
      const [env] = await db.select({ kind: environment.kind, branch: environment.branch }).from(environment).where(eq(environment.id, dep.environmentId));
      // vercel.json crons (5.5): kept on the deployment for the deploy job. The app's cron secret is made first when there are some, so this
      // very deploy carries it. Production only: previews have no cron jobs.
      if (env?.kind === "production") {
        const found = await readVercelCrons(join(workDir, plan.rootDirectory), new Date());
        for (const w of found.warnings) log("system", `Warning: ${w}`);
        if (found.crons) {
          await db.update(deployment).set({ configSnapshot: { ...snapshot, ...(plan.framework ? { framework: plan.framework } : {}), ...(plan.framework === "nextjs" ? { skewId: deploymentId } : {}), vercelCrons: found.crons } }).where(eq(deployment.id, deploymentId));
          if (found.crons.length > 0) {
            await ensureCronSecret(db, ctx.encryptionKey, theApp, new Date());
            log("system", `Found ${found.crons.length} cron ${found.crons.length === 1 ? "job" : "jobs"} in vercel.json: they are set up when this deployment goes live.`);
          }
        }
      }
      // A bucket an import asked for is attached by its own job once it is running: wait for that, so this build has its variables.
      for (let waited = 0; waited < BUCKET_WAIT_MS && (await pendingBucketsFor(db, theApp.id)) > 0; waited += 2_000) {
        if (waited === 0) log("system", "Waiting for the bucket made for this app to be ready, so its variables are in this build.");
        await sleep(2_000, signal);
      }
      const vars = await snapshotEnv(db, ctx.encryptionKey, theApp.id, env?.kind ?? "production", ctx.urls, env?.branch ?? null);
      secrets.push(...secretValues(vars.vars));
      await db.update(deployment).set({ envHash: vars.hash, envSnapshot: vars.stored }).where(eq(deployment.id, deploymentId));
      await executePlan(plan, {
        contextDir: workDir, tag,
        owner: { appId: theApp.id, deploymentId },
        limits: { cpus: theApp.cpuLimit, memoryBytes: buildLimits.memoryLimitMb * 1024 * 1024 },
        onOutput: (line) => log("stdout", line),
        signal: stop.signal,
        // A Next.js build stamps its own deployment id on its assets (skew protection). The id changes with every build, so it
        // goes into the hash too: a cached build layer must not carry the previous deployment's id.
        env: plan.framework === "nextjs"
          ? { vars: { ...envRecord(vars.vars.filter((v) => !v.runtimeOnly)), [NEXT_DEPLOYMENT_ID_ENV]: deploymentId }, hash: createHash("sha256").update(`${vars.hash}|${deploymentId}`).digest("hex") }
          : { vars: envRecord(vars.vars.filter((v) => !v.runtimeOnly)), hash: vars.hash },
      });
      if (signal.aborted) {
        await removeImage(tag).catch(() => undefined);
        return await cancel();
      }
    } catch (err) {
      if (signal.aborted) return await cancel();
      const why = lockLost
        ? "The server lost its database connection while this app's build lock was held, so the build was stopped. Nothing is wrong with the app: deploy again."
        : timedOut ? null : explain(err); // the stop that ended it says "cancelled": the reason below says why
      if (why) log("system", why);
      await Promise.all(writes);
      const lines = (await lastLines(target, LAST_LINES, "build")).map((r) => r.text);
      const buildStep = buildStepOf(err);
      const failure = diagnose({
        ...(await loadBaseFacts(db, dep, theApp)), step: "build", lastLines: lines, secrets, ...(buildStep ? { buildStep } : {}),
        ...(err instanceof DiskLowError ? { diskLow: err.space } : {}),
        ...(timedOut ? { buildTimeout: { ranSeconds: (Date.now() - startedAt.getTime()) / 1000, limitSeconds: timeoutMs / 1000 } } : {}),
      });
      log("system", failure.reason);
      const failedNow = await db.update(deployment).set({
        status: "failed", failure, finishedAt: sql`now()`,
        steps: stepsWith({ status: "failed", startedAt: iso(startedAt), finishedAt: iso() }, "skipped"),
      }).where(and(eq(deployment.id, deploymentId), eq(deployment.status, "building"))).returning({ id: deployment.id });
      if (failedNow.length > 0) await tryRecordDeployFailed(db, dep, failure);
      await tryReport(db, dep);
      await finishLog();
      // The queue stores the error's message as the job's last error: a secret must not be in it (a Dockerfile build's failing line can hold one).
      if (err instanceof Error) err.message = redact(err.message, secrets);
      throw err;
    }

    log("system", `Build finished: ${tag}`);
    // The status change and the deploy job go in together, so a crash cannot leave a built deployment with no deploy job.
    await db.transaction(async (tx) => {
      const moved = await tx.update(deployment).set({
        status: "starting", image: tag,
        steps: stepsWith({ status: "succeeded", startedAt: iso(startedAt), finishedAt: iso() }, "pending"),
      }).where(and(eq(deployment.id, deploymentId), eq(deployment.status, "building"))).returning({ id: deployment.id });
      if (moved.length > 0) await enqueue(tx, { organisationId: dep.organisationId, type: DEPLOY_JOB_TYPE, payload: { deploymentId } });
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onCancel);
    await Promise.all(writes);
    await rm(workDir, { recursive: true, force: true });
    await unlock?.();
  }
}
