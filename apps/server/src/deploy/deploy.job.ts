import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { and, eq, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import type { StoredStep, DeploymentStepName } from "@onenomad/schema/entities/deployment";
import { deploymentStepNames } from "@onenomad/schema/entities/deployment";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { BUILD_JOB_TYPE, DEPLOY_JOB_TYPE, enqueueBuild } from "../build/build.job.ts";
import { sweepPartialUploads } from "../build/upload.ts";
import type { Db, DbOrTx } from "../db/client.ts";
import { app, deployment, environment, job } from "../db/schema.ts";
import { inspectContainer, listContainers, removeContainer, runContainer, setRestartPolicy, stopContainer } from "../docker/containers.ts";
import { DockerError } from "../docker/errors.ts";
import { ensureProjectNetwork, platformContainers } from "../docker/project-networks.ts";
import type { Deps } from "../http/deps.ts";
import { DEFAULT_PROJECT_NETWORK_POOL } from "../docker/subnets.ts";
import { DEFAULT_APPS_NETWORK } from "../http/env.ts";
import { useProjectNetworks } from "../projects/host-level.ts";
import { enqueue, failStaleJobs, registerHandler, type JobInfo } from "../jobs/queue.ts";
import { appendLog, closeLog, lastLines, readRuntimeLogs, type LogStep, type LogTarget } from "../logs/store.ts";
import { logError, reasonOf, type Logger } from "../logger.ts";
import { routeHostname } from "../proxy/address.ts";
import { getRoute, removeRoute, ROLLOUT_COOKIE, rolloutToken, setRoute, type Route } from "../proxy/caddy.ts";
import { waitForCertificate } from "../proxy/certs.ts";
import { envRecord, secretValues, varsOfSnapshot } from "../projects/env-vars.ts";
import { serviceNetworksFor } from "../services/env.ts";
import { sleep } from "../sleep.ts";
import { containerName } from "./names.ts";
import { ACTIVE, IN_PROGRESS, RETIRED } from "./statuses.ts";
import { appOfRoute, reapRoutes, repointLiveRoutes, routeBackToLive, type RouteOps } from "./routes.ts";
import { syncDomainRoutes } from "../domains/routes.ts";
import { tryReport } from "../github/report.ts";
import { FETCH_JOB_TYPE } from "../github/source.ts";
import { tryRecordDeployFailed } from "../notify/events.ts";
import { storedVercelCrons, syncVercelCrons } from "../cron/vercel-json.ts";
import { diagnose, type ContainerFacts, type Diagnosis, type DiagnoseFacts, type HealthCheckFacts } from "./diagnose.ts";
import { frameworkOf, loadBaseFacts, settingsOf, type BaseFacts } from "./facts.ts";
import { enforceNextCacheCap, prepareNextCache } from "./next-cache.ts";
import { firstSplit, openRollout, planRollout } from "../rollout/manager.ts";
import { baselinesInUse } from "../rollout/split.ts";
import { edgeFlags, keepsPrevious, NEXT_DEPLOYMENT_ID_ENV, previousOf, routeFor, sameRoute, skewIdOf, skewWindowMs } from "./skew.ts";
import { openProbe, PROBE_HEADER } from "../gate/index.ts";
import { waitUntilHealthy, type HealthOptions } from "./health.ts";
import { applyRetention, applyRetentionEverywhere, type RetentionOptions } from "./retention.ts";

// The deploy job: start the new container, wait for its health check, switch the route, stop the old container.
// The promise it keeps: nothing before the route switch touches the version that is serving. The route changes
// in one Caddy call, inside the transaction that marks the new deployment live, so the route and the database
// agree or the route is put back.
//
// Deployment states it writes (steps in brackets):
//   starting  [start_container: running]
//   checking  [start_container: succeeded, health_check: running]
//   live      [health_check: succeeded, switch_traffic: succeeded], previous live one -> superseded, same transaction
//   failed    the failing step is failed, later steps skipped, `failure` holds the whole diagnosis
//   cancelled running and pending steps skipped, `failure` holds the "cancelled" diagnosis
//   superseded without ever being live: a deployment created LATER was already live when this one reached the
//             switch. It never replaces a newer one. The switch step is skipped, the container removed, no failure recorded.
//             (A superseded row that was live has "switch_traffic: succeeded"; this one does not. `wasLive` in retention.ts tells them apart.)
// The log is closed in every outcome (by this job, or by the restart recovery below).
//
// A second run for the same deployment (after a crash, or a recovery re-queue):
//   queued, building         nothing: not ours yet
//   live, superseded, failed, cancelled   nothing: finished
//   starting                 removes any container left under the deployment's name, then starts again
//   checking                 if the route already points at this deployment and its container runs (the process died
//                            between the route switch and the database commit), only finishes the commit;
//                            otherwise as `starting`: the old container is removed and a fresh one is started
// So there is never more than one container per deployment, and the route is only ever set by the switch step.

/** Seconds the old container keeps running after the switch so requests already in flight can finish. */
export const DEFAULT_GRACE_MS = 30_000;
/** `docker stop` waits this long for the app to exit on SIGTERM before it is killed. */
export const DEFAULT_STOP_TIMEOUT_SECONDS = 10;
const RUNTIME_TAIL = 20;
/** Measuring a Next.js cache volume (and trimming it) may hold the end of a deploy this long; it is checked again by the periodic upkeep. */
const NEXT_CACHE_CHECK_MS = 90_000;
/**
 * How long a brand-new app address may wait for its certificate before the deployment fails. Issuing one takes Caddy a few
 * seconds to half a minute when DNS and the ports are right; when the first try fails it tries again after a pause of about a
 * minute, which two minutes still covers. Longer would hold the environment's lock (and the deploy) for something that is
 * almost always a DNS, firewall or rate-limit problem a retry will not fix. An address that already has a certificate (a
 * redeploy, a rollback) passes the check on its first request.
 */
export const CERTIFICATE_WAIT_MS = 120_000;
const PROXY_PROBE_MS = 10_000;
/** IP mode with HTTPS: how long a deploy waits, after the app answers over http, for its https name to get a certificate. It is never a failure: http answers meanwhile and the address is reported as http until the certificate is in. */
const IP_CERTIFICATE_WAIT_MS = 30_000;

type DeployConfig = Pick<Deps["config"], "dataDir" | "caddyAdminUrl" | "caddyHttpUrl" | "projectNetworkPool" | "hostLevel" | "appsNetwork" | "caddyContainer" | "appsDomain" | "ipTls" | "caddyHttpsUrl" | "tlsIssuer">;
/** Reading what a failed container and its log say may take this long before the deployment is failed without it. */
const EVIDENCE_TIMEOUT_MS = 20_000;

/** The promise's value, or a rejection when it has not settled in `ms`: what a hung Docker call must not be allowed to hold up. */
function withinTime<T>(ms: number, p: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`took longer than ${ms} ms`)), ms); });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

export interface DeployContext {
  db: Db;
  dataDir: string;
  /** The install key: reads the variables a deployment holds (`deployment.envSnapshot`). Only a deployment that holds some needs it. */
  encryptionKey?: Buffer;
  caddyAdminUrl: string;
  /** The range each project's app network is carved from. Default `DEFAULT_PROJECT_NETWORK_POOL`. */
  projectNetworkPool?: string;
  /** CAMP_HOST_LEVEL and the shared apps network: below the level project networks need, apps join the shared one. */
  hostLevel?: number;
  appsNetwork?: string;
  /** The proxy's container, put on every project network (the server is too, when it runs in a container). Default `nomad-caddy`. */
  caddyContainer?: string;
  /**
   * Where Caddy's HTTP listener is reached from this process. With it, the switch sends one request through the proxy
   * (Host header and health path of the app) and only commits if the new container answers. Without it, no request
   * is sent: on Docker Desktop the published ports are not where the installed stack has them.
   */
  caddyHttpUrl?: string | null;
  /**
   * Domain mode: the apps' domain (set when the server's public URL is https). Apps are then served over HTTPS and the check
   * through the proxy is made at `caddyHttpsUrl` (null: no check) with the app's name as the server name, and waits for a
   * brand-new address's certificate to be issued. Unset: IP mode, plain HTTP, `caddyHttpUrl` as before.
   */
  appsDomain?: string | null;
  /** IP mode with HTTPS (needs `caddyHttpsUrl`): after the http check, wait `ipCertificateWaitMs` (default 30 s) for the name's certificate; a late one does not fail the deploy. */
  ipTls?: boolean;
  ipCertificateWaitMs?: number;
  caddyHttpsUrl?: string | null;
  /** `acme` (a publicly trusted issuer) also requires the certificate's chain to be trusted; `internal` and `acme-staging` only require it to be for the app's name. */
  tlsIssuer?: "acme" | "acme-staging" | "internal";
  /** The check through the proxy: how long to keep trying. Default 10 s, and 120 s in domain mode (a new address's certificate, see CERTIFICATE_WAIT_MS). */
  probe?: Pick<HealthOptions, "intervalMs" | "requestTimeoutMs" | "startupMs">;
  graceMs?: number;
  stopTimeoutSeconds?: number;
  health?: Pick<HealthOptions, "intervalMs" | "requestTimeoutMs" | "startupMs">;
  /**
   * How the server reaches a new container for the health check. "internal": the container's address on its project
   * network (the server runs on Linux, or inside Docker, which puts it on the project's network). "published": a random port on 127.0.0.1
   * (Docker Desktop on Windows or macOS, where container addresses are not reachable from the host).
   */
  reach?: "internal" | "published";
  /** How long reading a failed container's state and output may take before the deployment is failed without it. Default 20 s; tests shorten it. */
  evidenceTimeoutMs?: number;
  /** The server's logger, for clean-up that cannot fail a deployment. Without one those errors are dropped. */
  log?: Logger;
  /** Image retention after a deployment ends. `false` turns it off (tests that share images between deployments). */
  retention?: RetentionOptions | false;
  /** The most a Next.js app's cache volume may hold (default 1 GiB, see next-cache.ts). A test lowers it. */
  nextCacheCapBytes?: number;
  /** How long a Next.js app's previous version is kept running (skew protection). Default: the app's setting, in minutes. A test shortens it. */
  skewWindowMs?: number;
}

/** Container addresses are reachable from a Linux host and from inside Docker; elsewhere (Docker Desktop) they are not. */
export function defaultReach(): "internal" | "published" {
  return process.platform === "linux" || existsSync("/.dockerenv") ? "internal" : "published";
}

/** What a test may change about a deploy or rollback: timings. A server never sets it. */
export type DeployTuning = Partial<Pick<DeployContext, "graceMs" | "stopTimeoutSeconds" | "health" | "probe" | "retention" | "evidenceTimeoutMs" | "nextCacheCapBytes" | "skewWindowMs">> & {
  /** Longest a rollback request waits for the outcome. */
  waitMs?: number;
};

/**
 * The one place a deploy context is made, for the deploy job and for a rollback, so both get the same logger, network,
 * proxy addresses and reach. (They were made twice, and the rollback's copy had no logger: its clean-up errors were dropped.)
 */
export function deployContextFor(deps: Pick<Deps, "db" | "log"> & Partial<Pick<Deps, "key">> & { deployTuning?: DeployTuning; config: DeployConfig }): DeployContext & { waitMs?: number } {
  return {
    db: deps.db, dataDir: deps.config.dataDir, caddyAdminUrl: deps.config.caddyAdminUrl, caddyHttpUrl: deps.config.caddyHttpUrl ?? null,
    appsDomain: deps.config.appsDomain ?? null, ipTls: deps.config.ipTls ?? false, caddyHttpsUrl: deps.config.caddyHttpsUrl ?? null, tlsIssuer: deps.config.tlsIssuer ?? "acme",
    projectNetworkPool: deps.config.projectNetworkPool ?? DEFAULT_PROJECT_NETWORK_POOL, ...(deps.config.hostLevel !== undefined ? { hostLevel: deps.config.hostLevel } : {}), ...(deps.config.appsNetwork ? { appsNetwork: deps.config.appsNetwork } : {}), caddyContainer: deps.config.caddyContainer ?? "nomad-caddy", reach: defaultReach(),
    ...(deps.log ? { log: deps.log } : {}), ...(deps.key ? { encryptionKey: deps.key } : {}),
    ...deps.deployTuning,
  };
}

/**
 * `*.job.ts` convention: the default export receives the server deps and registers the handler. It also finishes what a
 * dead process left behind. The returned promise settles when that is done: `loadJobFiles` awaits it and the worker
 * starts after, so no job is claimed while recovery is still deciding which deployments are stuck.
 */
export default async function registerDeployJob(deps: Pick<Deps, "db" | "log"> & Partial<Pick<Deps, "key">> & { deployTuning?: DeployTuning; config: DeployConfig }): Promise<void> {
  const ctx = deployContextFor(deps);
  registerHandler(DEPLOY_JOB_TYPE, (j, signal) => runDeploy(ctx, j, signal));
  // A failure here must not stop the server; the next start tries again.
  await recoverInterruptedWork(ctx).catch((e) => { if (ctx.log) logError(ctx.log, e, "Recovering interrupted deployments at start-up failed; the next start tries again."); });
}

// ---- small pieces --------------------------------------------------------------------------------------------

class Cancelled extends Error {}
/** A deployment created after this one is already live, so this one must not replace it. */
class NewerLive extends Error {
  liveId: string;
  constructor(liveId: string) {
    super("A newer deployment is live.");
    this.liveId = liveId;
  }
}
/** The address already belongs to a different app's deployment: the route is not ours to take. */
class AddressConflict extends Error {
  hostname: string;
  constructor(hostname: string) {
    super(`The address ${hostname} is already served by a different app.`);
    this.hostname = hostname;
  }
}
/** A switch failed after the route had changed, and the old route could not be put back: the proxy may still send traffic to the new container. */
class RouteNotRestored extends Error {
  constructor(cause: unknown) {
    super("The proxy could not put the old route back.", { cause });
  }
}
/** The proxy took the route, but a request through it did not reach the new container. */
class RouteNotServing extends Error {
  saw: string;
  /** Set when the request through the proxy failed for want of a certificate (domain mode): the name and how long it waited. */
  certificate: { host: string; waitedSeconds: number } | null;
  constructor(saw: string, certificate: RouteNotServing["certificate"] = null) {
    super("The proxy cannot reach the new version.");
    this.saw = saw;
    this.certificate = certificate;
  }
}
class HealthFailed extends Error {
  outcome: Awaited<ReturnType<typeof waitUntilHealthy>>;
  url: string | null;
  constructor(outcome: HealthFailed["outcome"], url: string | null) {
    super("The health check failed.");
    this.outcome = outcome;
    this.url = url;
  }
}
/** What the job throws after recording a failure, so the queue marks its own row failed with the reason. */
export class DeployFailedError extends Error {
  diagnosis: Diagnosis;
  constructor(diagnosis: Diagnosis, cause: unknown) {
    super(diagnosis.reason, { cause });
    this.name = "DeployFailedError";
    this.diagnosis = diagnosis;
  }
}

/** What the health probe sends through the proxy: the gate's pass, and during a rolling release the cookie of the version being deployed (the visitors' split would otherwise decide which version the probe tests). */
export const probeHeaders = (route: Route, passToken?: string): Record<string, string> | undefined => {
  const headers: Record<string, string> = {
    ...(passToken ? { [PROBE_HEADER]: passToken } : {}),
    ...(route.rollout ? { cookie: `${ROLLOUT_COOKIE}=${rolloutToken(route.deploymentId)}` } : {}),
  };
  return Object.keys(headers).length > 0 ? headers : undefined;
};

const iso = () => new Date().toISOString();

function normaliseSteps(steps: StoredStep[]): StoredStep[] {
  return deploymentStepNames.map((name) => steps.find((s) => s.name === name) ?? { name, status: "pending", startedAt: null, finishedAt: null });
}

function patchStep(steps: StoredStep[], name: DeploymentStepName, status: StoredStep["status"]): StoredStep[] {
  const at = iso();
  return steps.map((s) => {
    if (s.name !== name) return s;
    if (status === "running") return { ...s, status, startedAt: at, finishedAt: null };
    return { ...s, status, startedAt: s.startedAt ?? (status === "skipped" ? null : at), finishedAt: at };
  });
}

/** Old containers are retired after the new version is live, so a failure here changes nothing for the deployment: say so in the log. */
function warnCleanup(ctx: Pick<DeployContext, "log">, e: unknown, deploymentId?: string): void {
  ctx.log?.warn({ ...(deploymentId ? { deploymentId } : {}), reason: reasonOf(e) }, "Old containers could not be removed; they are removed after the next deploy of this app or the next server start.");
}

/** A sentence for the log and diagnosis, without internals: only errors we raised ourselves are quoted. */
function messageOf(err: unknown): string {
  if (err instanceof ApiException) return err.error.message;
  if (err instanceof DockerError || err instanceof AddressConflict) return err.message;
  if (err instanceof RouteNotServing && err.certificate) return `The new version passed its health check, but ${err.certificate.host} still had no certificate after ${err.certificate.waitedSeconds} seconds. The route was put back.`;
  if (err instanceof RouteNotServing) return `The new version passed its health check, but a request sent through the proxy did not reach it (${err.saw}). The route was put back.`;
  if (err instanceof RouteNotRestored) return `${err.message} The new version was kept running and the proxy may still send it traffic.`;
  return "The server hit an unexpected error while deploying. Check the server logs, then deploy again.";
}

/**
 * Stop and remove containers whose deployment is no longer wanted (superseded, failed or cancelled), for one app
 * or for every app. Unknown containers and those of live or in-flight deployments are never touched.
 * A rollback must move its target out of `superseded` (to `starting`) before it starts that deployment's container.
 */
export async function retireContainers(db: DbOrTx, options: { appId?: string; stopTimeoutSeconds?: number } = {}): Promise<number> {
  const found = await listContainers(options.appId ? { appId: options.appId } : {});
  const ids = [...new Set(found.map((c) => c.owner?.deploymentId).filter((x): x is string => !!x))];
  if (ids.length === 0) return 0;
  // The old version of a rolling release (task 10.5) is serving its share of the visitors: it stays until the release is over.
  const inUse = await baselinesInUse(db);
  const retired = new Set((await db.select({ id: deployment.id }).from(deployment)
    // Not a version kept for skew protection while its window runs.
    .where(and(inArray(deployment.id, ids), inArray(deployment.status, RETIRED), or(isNull(deployment.keptUntil), lte(deployment.keptUntil, sql`now()`))))).map((r) => r.id).filter((id) => !inUse.has(id)));
  let n = 0;
  for (const c of found) {
    if (!c.owner?.deploymentId || !retired.has(c.owner.deploymentId)) continue;
    await stopContainer(c.id, { timeoutSeconds: options.stopTimeoutSeconds ?? DEFAULT_STOP_TIMEOUT_SECONDS });
    await removeContainer(c.id, { force: true });
    n++;
  }
  return n;
}

// ---- skew protection: the end of a kept version's window --------------------------------------------------------

type ExpiryContext = Pick<DeployContext, "db" | "caddyAdminUrl" | "stopTimeoutSeconds" | "log">;
const skewTimers = new Map<string, NodeJS.Timeout>();

/**
 * Ends the window of every kept version whose time has come: the app's route (and its custom domains') loses the extra matchers
 * first, then the container stops, so a request never goes to a container that is going away. A version whose time has passed
 * is already left out of the routes (`keptDeployment` only finds one with time left), so a run that dies midway is finished by
 * the next call. Returns how many it ended.
 */
export async function expireKeptVersions(ctx: ExpiryContext): Promise<number> {
  const { db } = ctx;
  const due = await db.select({ id: deployment.id, environmentId: deployment.environmentId, appId: deployment.appId }).from(deployment)
    .where(and(eq(deployment.status, "superseded"), isNotNull(deployment.keptUntil), lte(deployment.keptUntil, sql`now()`)));
  if (due.length === 0) return 0;
  const caddy = { adminUrl: ctx.caddyAdminUrl };
  for (const environmentId of new Set(due.map((d) => d.environmentId))) {
    const [live] = await db.select().from(deployment).where(and(eq(deployment.environmentId, environmentId), eq(deployment.status, "live")));
    const [theApp] = live ? await db.select().from(app).where(eq(app.id, live.appId)) : [];
    if (!live || !theApp) continue;
    const hostname = await routeHostname(db, live);
    const route = await routeFor(db, hostname, live, theApp);
    const there = await getRoute(hostname, caddy);
    if (there?.deploymentId === live.id && !sameRoute(there, route)) await setRoute(route, caddy);
  }
  for (const appId of new Set(due.map((d) => d.appId))) await syncDomainRoutes(db, caddy, { appId });
  await retireContainers(db, { stopTimeoutSeconds: ctx.stopTimeoutSeconds });
  await db.update(deployment).set({ keptUntil: null }).where(inArray(deployment.id, due.map((d) => d.id)));
  return due.length;
}

/** Ends this deployment's window at `at`, in this process. The window is in the database, so a restart finds it again (`recoverInterruptedWork`). */
export function armSkewExpiry(ctx: ExpiryContext, deploymentId: string, at: Date): void {
  clearTimeout(skewTimers.get(deploymentId));
  const timer = setTimeout(() => {
    skewTimers.delete(deploymentId);
    expireKeptVersions(ctx).catch((e) => ctx.log?.warn({ deploymentId, reason: reasonOf(e) }, "The previous version kept for open browser tabs could not be stopped; it is stopped after the next deploy of this app or server start."));
  }, Math.min(Math.max(0, at.getTime() - Date.now()) + 250, 2 ** 31 - 1));
  timer.unref();
  skewTimers.set(deploymentId, timer);
}

// ---- the handler ---------------------------------------------------------------------------------------------

/**
 * Exported for tests; the server reaches it through the default export. Rethrows a DeployFailedError after
 * recording a failure, so the queue marks the job failed too. A cancel returns normally.
 */
export async function runDeploy(ctx: DeployContext, jobInfo: Pick<JobInfo, "payload">, signal: AbortSignal): Promise<void> {
  const { db } = ctx;
  const deploymentId = jobInfo.payload.deploymentId;
  if (typeof deploymentId !== "string") throw new Error("The deploy job has no deploymentId in its payload.");
  const [dep] = await db.select().from(deployment).where(eq(deployment.id, deploymentId));
  if (!dep || !dep.image || (dep.status !== "starting" && dep.status !== "checking")) return; // not ours, or finished
  const [theApp] = await db.select().from(app).where(eq(app.id, dep.appId));
  if (!theApp) return;

  const image = dep.image;
  const settings = settingsOf(dep, theApp);
  let hostname = ""; // set first thing in the try below: a failure to make it must end the deployment, not leave it starting
  let addressProblem: string | undefined;
  const name = containerName(deploymentId);
  const target: LogTarget = { dataDir: ctx.dataDir, deploymentId };
  const caddy = { adminUrl: ctx.caddyAdminUrl };
  const routeOps: RouteOps = { caddy, hostnameOf: routeHostname };
  const reach = ctx.reach ?? defaultReach();
  const secrets: string[] = []; // the values of the deployment's secret variables, once read at the top of the try below
  const log = (step: LogStep, stream: "stdout" | "stderr" | "system", text: string, timestamp?: Date) =>
    appendLog(target, { stream, step, text, ...(timestamp ? { timestamp } : {}) }, { secrets }).catch(() => undefined);

  let steps = normaliseSteps(dep.steps);
  let step: DeploymentStepName = "start_container";
  // What the health check saw of the container.
  const seen = { exited: false, exitCode: null as number | null, oomKilled: false };

  /** Write step changes (and anything else) to the row. A row that is no longer starting or checking was ended elsewhere: stop. */
  const save = async (changes: [DeploymentStepName, StoredStep["status"]][], extra: Partial<typeof deployment.$inferInsert> = {}) => {
    for (const [n, s] of changes) steps = patchStep(steps, n, s);
    const rows = await db.update(deployment).set({ steps, ...extra })
      .where(and(eq(deployment.id, deploymentId), inArray(deployment.status, ACTIVE))).returning({ id: deployment.id });
    if (rows.length === 0) throw new Cancelled();
  };

  const exitedNow = async (): Promise<boolean> => {
    const i = await inspectContainer(name);
    if (!i) return (seen.exited = true);
    seen.oomKilled ||= i.oomKilled;
    if (!i.running) {
      seen.exited = true;
      seen.exitCode = i.exitCode;
      return true;
    }
    return false;
  };

  const alreadySwitched = async (): Promise<boolean> => {
    const route = await getRoute(hostname, caddy).catch(() => null);
    return route?.deploymentId === deploymentId && !!(await inspectContainer(name))?.running;
  };

  /** Set by the switch when it kept the version it replaced for skew protection: that deployment and when its window ends. */
  let kept: { id: string; until: Date } | null = null;
  /** Set by the switch when it started a rolling release (task 10.5) instead of replacing the old version: the first stage's share. */
  let rolling: { percent: number } | null = null;

  /** The one place the route changes. Returns the deployments it superseded. */
  const switchTraffic = async (): Promise<string[]> => {
    const route: Route = { hostname, upstream: `${name}:${settings.port}`, deploymentId, ...edgeFlags(theApp.id) };
    const undo: { previous: Route | null; changed: boolean } = { previous: null, changed: false };
    try {
      return await db.transaction(async (tx) => {
        // One switch per environment at a time: a second deploy waits here and then supersedes this one.
        await tx.select({ id: environment.id }).from(environment).where(eq(environment.id, dep.environmentId)).for("update");
        if (signal.aborted) throw new Cancelled();
        const [cur] = await tx.select({ status: deployment.status }).from(deployment).where(eq(deployment.id, deploymentId));
        if (!cur || !(ACTIVE as readonly string[]).includes(cur.status)) throw new Cancelled();
        // A deployment never replaces one that was created after it (a slow old deploy, or a rollback's newer row).
        const [newer] = await tx.select({ id: deployment.id }).from(deployment)
          .where(and(eq(deployment.environmentId, dep.environmentId), eq(deployment.status, "live"),
            sql`${deployment.createdAt} > (select created_at from deployment where id = ${deploymentId})`));
        if (newer) throw new NewerLive(newer.id);
        // Next.js skew protection: the version being replaced keeps running, and the route sends requests that carry its id to it.
        const [outgoing] = await tx.select().from(deployment)
          .where(and(eq(deployment.environmentId, dep.environmentId), eq(deployment.status, "live"), ne(deployment.id, deploymentId)));
        // Rolling releases: with them on, the version being replaced keeps running and the route splits between the two (skew protection waits until the release is over).
        const keep = await planRollout(tx, dep, outgoing, theApp);
        const previous = !keep && outgoing && keepsPrevious(outgoing, dep, theApp, ctx.skewWindowMs) ? await previousOf(dep, outgoing, theApp) : undefined;
        if (previous) route.previous = previous;
        if (keep) route.rollout = firstSplit(keep, theApp);
        undo.previous = await getRoute(hostname, caddy);
        // Never take over an address that serves another app (names that run together, or a hash collision). A route
        // whose deployment row is gone belongs to a deleted app and may be replaced.
        if (undo.previous && undo.previous.deploymentId !== deploymentId) {
          const owner = await appOfRoute(tx, undo.previous.deploymentId);
          if (owner !== null && owner !== dep.appId) throw new AddressConflict(hostname);
        }
        undo.changed = true;
        await setRoute(route, caddy);
        // setRoute replaces atomically; read it back rather than assume.
        const now = await getRoute(hostname, caddy);
        if (now?.deploymentId !== deploymentId || now.upstream !== route.upstream) {
          throw new ApiException(apiError("internal", {}, { message: "The proxy accepted the route change but is not serving it.", hint: "Check the proxy, then deploy again." }));
        }
        // The health check reached the container directly. Reach it the way visitors will: through the proxy, on the
        // app's address. If the proxy cannot (a network it is not on, a name it cannot resolve) the route goes back.
        // In domain mode the request goes to Caddy's HTTPS listener with the app's name as the server name: it succeeds only if Caddy
        // holds a certificate for that name (and, with a public issuer, one a public root vouches for) and the route reaches the
        // container. Plain HTTP with the Host header, or following the redirect, would prove neither. It does not prove the
        // name resolves to this server from outside: that was proved to the certificate authority when it issued the certificate.
        const proxyUrl = ctx.appsDomain ? ctx.caddyHttpsUrl : ctx.caddyHttpUrl;
        if (proxyUrl) {
          const path = settings.healthCheckPath.startsWith("/") ? settings.healthCheckPath : `/${settings.healthCheckPath}`;
          if (ctx.appsDomain) await log("switch_traffic", "system", `Waiting for the certificate for ${hostname} (up to ${Math.round((ctx.probe?.startupMs ?? CERTIFICATE_WAIT_MS) / 1000)} seconds if it has to be issued).`);
          // A gated route asks the gate first: the probe carries a token the gate passes, so it reaches the version whatever the app's policy says.
          const pass = route.gate ? openProbe(hostname) : null;
          const headers = probeHeaders(route, pass?.token);
          const probe = await waitUntilHealthy({
            url: `${proxyUrl.replace(/\/+$/, "")}${path}`, host: hostname, signal, intervalMs: 500, requestTimeoutMs: 3000,
            startupMs: ctx.appsDomain ? CERTIFICATE_WAIT_MS : PROXY_PROBE_MS, ...(ctx.appsDomain ? { tls: { trusted: ctx.tlsIssuer === "acme" } } : {}), ...(headers ? { headers } : {}), ...ctx.probe,
          }).finally(() => pass?.close());
          if (probe.result === "aborted") throw new Cancelled();
          if (probe.result === "healthy") await log("switch_traffic", "system", ctx.appsDomain ? `A request through the proxy over HTTPS reached this version, with a certificate for ${hostname}.` : "A request through the proxy reached this version.");
          if (probe.result !== "healthy") {
            const saw = probe.saw === null ? "nothing was tried" : typeof probe.saw === "string"
              ? (probe.saw === "no_certificate" ? "there was no usable certificate for the name" : `the request ${probe.saw === "timeout" ? "timed out" : "was refused"}`)
              : `the proxy answered HTTP ${probe.saw.status}`;
            throw new RouteNotServing(saw, probe.saw === "no_certificate" ? { host: hostname, waitedSeconds: probe.waitedSeconds } : null);
          }
        }
        // IP mode with HTTPS: the name gets its certificate in seconds, or not for a while (sslip.io shares a rate limit). Either way the
        // app answers over http, so this only decides which address is reported, and a late certificate does not fail the deploy.
        if (ctx.ipTls && ctx.caddyHttpsUrl) {
          const waitMs = ctx.ipCertificateWaitMs ?? IP_CERTIFICATE_WAIT_MS;
          await log("switch_traffic", "system", `Waiting up to ${Math.round(waitMs / 1000)} seconds for the certificate for ${hostname}.`);
          const secure = await waitForCertificate({ httpsUrl: ctx.caddyHttpsUrl, host: hostname, trusted: ctx.tlsIssuer === "acme", waitMs, signal });
          await log("switch_traffic", "system", secure ? `The certificate for ${hostname} is in place: the app is served over https.` : `No certificate for ${hostname} yet (a rate limit or a slow authority): the app answers over http at ${hostname} meanwhile, and over https once Caddy has the certificate.`);
        }
        // Only the immediately previous version is kept: whatever an earlier switch kept loses its time now (it stops after the grace period).
        await tx.update(deployment).set({ keptUntil: null }).where(and(eq(deployment.environmentId, dep.environmentId), isNotNull(deployment.keptUntil)));
        const keptUntil = previous ? new Date(Date.now() + skewWindowMs(theApp, ctx.skewWindowMs)) : null;
        const old = await tx.update(deployment).set({ status: "superseded", keptUntil })
          .where(and(eq(deployment.environmentId, dep.environmentId), eq(deployment.status, "live"))).returning({ id: deployment.id });
        kept = keptUntil && old[0] ? { id: old[0].id, until: keptUntil } : null;
        if (keep) await openRollout(tx, dep, keep, theApp);
        rolling = keep ? { percent: route.rollout!.percent } : null;
        const finalSteps = patchStep(steps, "switch_traffic", "succeeded");
        const done = await tx.update(deployment).set({ status: "live", steps: finalSteps, finishedAt: sql`now()` })
          .where(and(eq(deployment.id, deploymentId), inArray(deployment.status, ACTIVE))).returning({ id: deployment.id });
        if (done.length === 0) throw new Cancelled();
        steps = finalSteps;
        return keep ? [] : old.map((r) => r.id); // a release keeps the old version running: nothing is retired after a grace period
      });
    } catch (e) {
      kept = null;
      rolling = null;
      // The route may have changed but the database did not: put back what was there. If the proxy will not take it
      // back, say so: the new container must then keep running, because the proxy may be sending traffic to it.
      if (undo.changed) {
        const putBack = () => (undo.previous ? setRoute(undo.previous, caddy) : removeRoute(hostname, caddy));
        const restored = await putBack().then(() => true, async () => {
          await sleep(500, signal);
          return putBack().then(() => true, (again: unknown) => { if (ctx.log) logError(ctx.log, again, "A failed switch could not put the old route back.", { deploymentId, hostname }); return false; });
        });
        if (!restored) throw new RouteNotRestored(e);
      }
      throw e;
    }
  };

  /** The facts every diagnosis starts from. If even the database cannot give them, the row must still end: use what is in hand. */
  const baseFacts = () => loadBaseFacts(db, dep, theApp).catch((): BaseFacts => ({
    deploymentId, appSlug: theApp.slug, port: settings.port, memoryLimitMb: settings.memoryLimitMb, liveDeploymentId: null,
  }));

  const fail = async (err: unknown): Promise<never> => {
    const flags = {
      ...(addressProblem ? { addressProblem } : {}),
      ...(err instanceof AddressConflict ? { addressConflict: err.hostname } : {}),
      ...(err instanceof RouteNotRestored ? { routeNotRestored: true } : {}),
      ...(err instanceof RouteNotServing && !err.certificate ? { routeProbe: err.saw } : {}),
      ...(err instanceof RouteNotServing && err.certificate ? { certificateWait: err.certificate } : {}),
    };
    const base = await baseFacts();
    // What is known without reading anything. Reading the container and its output can throw or hang; neither may stop
    // the deployment from ending, so the evidence has a time limit and a failure to gather it keeps this short form.
    // (The row is written once, with the final diagnosis: a client that polls the status must not see a half-made one.)
    let diagnosis = diagnose({ ...base, step, secrets, ...flags, lastLines: [] });
    try {
      diagnosis = await withinTime(ctx.evidenceTimeoutMs ?? EVIDENCE_TIMEOUT_MS, gatherEvidence(err, base, flags));
    } catch (e) {
      ctx.log?.warn({ deploymentId, reason: reasonOf(e) }, "The evidence for a failed deployment could not be gathered; its failure keeps the short form.");
    }
    try {
      let after = steps.map((s) => (s.name === step ? patchStep([s], step, "failed")[0]! : s));
      after = after.map((s) => (s.status === "pending" ? { ...s, status: "skipped" as const } : s));
      const failedNow = await db.update(deployment).set({ status: "failed", failure: diagnosis, steps: after, finishedAt: sql`now()` })
        .where(and(eq(deployment.id, deploymentId), inArray(deployment.status, ACTIVE))).returning({ id: deployment.id });
      if (failedNow.length > 0) await tryRecordDeployFailed(db, dep, diagnosis);
      await tryReport(db, dep);
      await log(step, "system", diagnosis.reason);
    } finally {
      await closeLog(target).catch(() => undefined);
      // Not when the proxy may still route to it: the next start puts the route back, then removes the container.
      if (!(err instanceof RouteNotRestored)) await removeContainer(name, { force: true }).catch(() => undefined);
      await sweep(); // the image of a failed deployment can never be rolled back to
    }
    throw new DeployFailedError(diagnosis, err);
  };

  /** What the container and its output say about the failure. Read BEFORE the container is removed. */
  const gatherEvidence = async (err: unknown, base: BaseFacts, flags: Partial<DiagnoseFacts>): Promise<Diagnosis> => {
    const info = await inspectContainer(name).catch(() => undefined);
    let check: HealthCheckFacts | null = null;
    if (err instanceof HealthFailed) {
      const { outcome } = err;
      check = { port: settings.port, path: settings.healthCheckPath, saw: outcome.saw ?? "refused", waitedSeconds: outcome.waitedSeconds };
      const saw = outcome.saw === null ? "nothing was tried" : typeof outcome.saw === "string" ? `the last try was ${outcome.saw}` : `the last answer was HTTP ${outcome.saw.status}`;
      await log("health_check", "system", outcome.result === "exited"
        ? `The container stopped before it answered the health check (${saw}).`
        : `No healthy answer from ${err.url ?? "the container"} after ${outcome.waitedSeconds} seconds (${saw}).`);
    } else {
      await log(step, "system", messageOf(err));
    }
    if (info && step !== "switch_traffic") {
      for (const r of await readRuntimeLogs(name, { tail: RUNTIME_TAIL }).catch(() => [])) await log("runtime", r.stream === "system" ? "stdout" : r.stream, r.text, new Date(r.timestamp));
    }
    const container: ContainerFacts | null = info || seen.exited
      ? {
        exited: seen.exited || !info?.running || info.status === "restarting",
        exitCode: seen.exited ? seen.exitCode : info && !info.running ? info.exitCode : null,
        oomKilled: seen.oomKilled || !!info?.oomKilled,
      }
      : null;
    const runtime = (await lastLines(target, RUNTIME_TAIL, "runtime")).map((r) => r.text);
    const own = (await lastLines(target, RUNTIME_TAIL, step)).map((r) => r.text);
    return diagnose({ ...base, step, secrets, container, check, ...flags, lastLines: step !== "switch_traffic" && runtime.length > 0 ? runtime : own });
  };

  const cancel = async (): Promise<void> => {
    try {
      const diagnosis = diagnose({ ...(await baseFacts()), step, cancelled: true, lastLines: [], secrets });
      const after = steps.map((s) => (s.status === "running" || s.status === "pending" ? patchStep([s], s.name, "skipped")[0]! : s));
      // If an endpoint already marked it cancelled this changes nothing, which is fine.
      await db.update(deployment).set({ status: "cancelled", failure: diagnosis, steps: after, finishedAt: sql`now()` })
        .where(and(eq(deployment.id, deploymentId), inArray(deployment.status, ACTIVE)));
      await tryReport(db, dep);
      await log(step, "system", "Deployment cancelled. The version that was serving, if any, still is.");
    } finally {
      await closeLog(target).catch(() => undefined);
      await removeContainer(name, { force: true }).catch(() => undefined);
      await sweep();
    }
  };

  /** The app's Next.js cache volume, made ready, or undefined (the reason is in the deployment's log). Never fails the deployment. */
  const nextCacheMount = async (img: string, appId: string) => {
    const notes: string[] = [];
    const mount = await prepareNextCache({ appId, image: img, note: (t) => notes.push(t) });
    for (const t of notes) await log("start_container", "system", t);
    return mount;
  };

  /** After the switch: when the app's Next.js cache is over its cap, clear the oldest entries and say so in the log. Never fails the deployment. */
  const checkNextCache = async (): Promise<void> => {
    const notes: string[] = [];
    await withinTime(NEXT_CACHE_CHECK_MS, enforceNextCacheCap(theApp.id, { ...(ctx.nextCacheCapBytes ? { capBytes: ctx.nextCacheCapBytes } : {}), note: (t) => notes.push(t) }))
      .catch((e: unknown) => notes.push(`The size of the Next.js cache could not be checked (${reasonOf(e)}); the next check tries again.`));
    for (const t of notes) await log("switch_traffic", "system", t);
  };

  /** Never fails: retention reports its own problems. */
  const sweep = async (): Promise<void> => {
    if (ctx.retention !== false) await applyRetention(db, { environmentId: dep.environmentId }, { log: ctx.log, dataDir: ctx.dataDir, ...ctx.retention });
  };

  /** A newer deployment is live: end this one as superseded (not failed), without ever having served. */
  const supersede = async (liveId: string): Promise<void> => {
    try {
      const after = steps.map((s) => (s.name === "switch_traffic" ? patchStep([s], s.name, "skipped")[0]! : s));
      await db.update(deployment).set({ status: "superseded", steps: after, finishedAt: sql`now()` })
        .where(and(eq(deployment.id, deploymentId), inArray(deployment.status, ACTIVE)));
      await tryReport(db, dep);
      await log("switch_traffic", "system", `A newer deployment (${liveId}) was already live, so this one was not switched in and received no traffic. The version that was serving, still is.`);
    } finally {
      await closeLog(target).catch(() => undefined);
      await removeContainer(name, { force: true }).catch(() => undefined);
      await sweep();
    }
  };

  let superseded: string[];
  try {
    if (signal.aborted) throw new Cancelled();
    // The set this deployment was built with (read once by the build job), or, for a rollback, the set the old version had.
    // Nothing reads the live variables here: a change since then applies to the next deploy.
    const vars = varsOfSnapshot(dep.envSnapshot, ctx.encryptionKey);
    secrets.push(...secretValues(vars));
    try {
      hostname = await routeHostname(db, dep);
    } catch (e) {
      addressProblem = e instanceof ApiException ? e.error.message : "The app, its project or its server could not be found.";
      throw e;
    }
    if (dep.status === "checking" && (await alreadySwitched())) {
      // The process died after the route switch and before the commit: finish the commit, nothing else.
      step = "switch_traffic";
      await log("switch_traffic", "system", "Finishing a switch that was interrupted.");
      superseded = await switchTraffic();
    } else {
      // A run that died after the route switch, with its container gone too (a host reboot): the route still points at
      // a dead upstream. Put it back to what is live (or remove it) before anything else, so the re-run, and a re-run
      // that fails, do not leave the address broken.
      if ((await getRoute(hostname, caddy).catch(() => null))?.deploymentId === deploymentId) {
        await log("start_container", "system", "The proxy still routed to a version that was never committed, and it is not running. Putting the route back first.");
        await routeBackToLive(db, routeOps, hostname, dep, deploymentId);
      }
      // Anything left under our name is from a run that died; there must never be two containers for one deployment.
      await removeContainer(name, { force: true });
      steps = steps.map((s) => (s.name === "build" ? s : { ...s, status: "pending" as const, startedAt: null, finishedAt: null }));
      await save([["start_container", "running"]], { status: "starting" });
      await log("start_container", "system", `Starting the new version from ${image}.`);
      const appNetwork = useProjectNetworks(ctx.hostLevel)
        ? (await ensureProjectNetwork(theApp.projectId, { pool: ctx.projectNetworkPool ?? DEFAULT_PROJECT_NETWORK_POOL, platform: platformContainers(ctx.caddyContainer) })).name
        : ctx.appsNetwork ?? DEFAULT_APPS_NETWORK;
      // A Next.js app keeps its data and image caches in a volume shared by every version (and by the old one while this one starts).
      const nextCache = frameworkOf(dep) === "nextjs" ? await nextCacheMount(image, theApp.id) : undefined;
      await runContainer({
        image, name, owner: { appId: theApp.id, deploymentId }, network: appNetwork, port: settings.port,
        extraNetworks: await serviceNetworksFor(db, theApp.id), // the private networks of its attached data services
        ...(nextCache ? { volumes: [nextCache] } : {}),
        publishPort: reach === "published", cpus: settings.cpuLimit, memoryBytes: settings.memoryLimitMb * 1024 * 1024,
        // No restarts while it is being checked: a crash must stay visible with its real exit code. It gets the
        // long-running policy (unless-stopped: survives a Docker or host restart, but not a deliberate stop) once healthy.
        restart: "no",
        // The diagnosis text tells people the app should listen on PORT.
        // PORT comes last: it is the platform's and wins over a variable of that name (the API refuses one, so this is a backstop).
        // NEXT_DEPLOYMENT_ID is the platform's too, for a Next.js build that carries an id: the build baked that id in (a rollback runs
        // the id of the build it reuses), and a different one here would make the server answer under another id than its assets carry.
        env: { ...envRecord(vars), ...(skewIdOf(dep) ? { [NEXT_DEPLOYMENT_ID_ENV]: skewIdOf(dep)! } : {}), PORT: String(settings.port) },
      });
      if (signal.aborted) throw new Cancelled();
      await save([["start_container", "succeeded"], ["health_check", "running"]], { status: "checking" });

      step = "health_check";
      const info = await inspectContainer(name);
      const address = reach === "published" ? info?.publishedAddress : info?.internalAddress;
      const path = settings.healthCheckPath.startsWith("/") ? settings.healthCheckPath : `/${settings.healthCheckPath}`;
      const url = address ? `http://${address.host}:${address.port}${path}` : null;
      await log("health_check", "system", `Waiting for ${path} on port ${settings.port} to answer.`);
      const outcome = url
        ? await waitUntilHealthy({ url, signal, hasExited: exitedNow, ...ctx.health })
        : { result: (await exitedNow()) ? ("exited" as const) : ("gave_up" as const), saw: "refused" as const, waitedSeconds: 0 };
      if (outcome.result === "aborted") throw new Cancelled();
      if (outcome.result !== "healthy") throw new HealthFailed(outcome, url);
      await log("health_check", "system", `Healthy after ${outcome.waitedSeconds} seconds.`);

      step = "switch_traffic";
      await save([["health_check", "succeeded"], ["switch_traffic", "running"]]);
      await setRestartPolicy(name, "unless-stopped");
      superseded = await switchTraffic();
    }
  } catch (err) {
    if (err instanceof NewerLive) return await supersede(err.liveId);
    if (err instanceof Cancelled || signal.aborted) return await cancel();
    return await fail(err);
  }

  // Live. Nothing below can fail the deployment.
  await tryReport(db, dep);
  // An app whose address changed has its old address's route left behind; a route for a deleted app can be too.
  await reapRoutes(db, routeOps).catch((e) => ctx.log?.warn({ deploymentId, reason: reasonOf(e) }, "Stale routes could not be removed; they are removed after the next deploy or server start."));
  // The app's custom domains follow its live version, before the old container stops (a rollback goes through here too).
  await syncDomainRoutes(db, routeOps.caddy, { appId: theApp.id }).catch((e) => ctx.log?.warn({ deploymentId, reason: reasonOf(e) }, "The app's custom domains could not be moved to this version; they are repaired by the next deploy, a verify, or a server start."));
  const keptFor = kept as { id: string; until: Date } | null; // assigned inside the switch's closure, which the compiler does not follow
  const rollingNow = rolling as { percent: number } | null;
  await log("switch_traffic", "system", rollingNow
    ? `Rolling release started: ${rollingNow.percent}% of new visitors of ${hostname} go to this version and the rest stay on the previous one, which keeps running. Each visitor stays on one version. Follow it with the rollout commands or on this app's deployment page.`
    : `Traffic for ${hostname} now goes to this version.${superseded.length ? " The previous version stops after a short grace period." : ""}`);
  if (keptFor) {
    const minutes = Math.max(1, Math.round((keptFor.until.getTime() - Date.now()) / 60_000));
    await log("switch_traffic", "system", `The previous version stays running for ${minutes} ${minutes === 1 ? "minute" : "minutes"} so browser tabs opened on it keep working (skew protection). Requests that carry its deployment id still go to it; after that they go to this version.`);
    armSkewExpiry({ db, caddyAdminUrl: ctx.caddyAdminUrl, stopTimeoutSeconds: ctx.stopTimeoutSeconds, log: ctx.log }, keptFor.id, keptFor.until);
  }
  // vercel.json crons (5.5): the app's jobs from that file follow the version that is live. A failure here never fails the deployment.
  const vercelCrons = storedVercelCrons(dep.configSnapshot);
  if (vercelCrons) {
    try {
      const [env] = await db.select({ kind: environment.kind }).from(environment).where(eq(environment.id, dep.environmentId));
      if (env?.kind === "production") {
        const mine = { appId: theApp.id, organisationId: theApp.organisationId, actorType: dep.actorType, actorUserId: dep.actorUserId, actorTokenId: dep.actorTokenId };
        for (const note of await syncVercelCrons(db, mine, vercelCrons, new Date())) await log("switch_traffic", "system", note);
      }
    } catch (e) {
      ctx.log?.warn({ deploymentId, reason: reasonOf(e) }, "The cron jobs from vercel.json could not be set up.");
      await log("switch_traffic", "system", "Warning: the cron jobs from vercel.json could not be set up. Deploy again to retry.").catch(() => undefined);
    }
  }
  if (frameworkOf(dep) === "nextjs") await checkNextCache();
  await closeLog(target);
  if (superseded.length > 0) await sleep(ctx.graceMs ?? DEFAULT_GRACE_MS, signal);
  // If the process dies before this, the old container keeps running until the next deploy of this app or the next
  // server start calls retireContainers: both find it by its deployment's status.
  if (!signal.aborted) {
    await retireContainers(db, { appId: theApp.id, stopTimeoutSeconds: ctx.stopTimeoutSeconds }).catch((e) => warnCleanup(ctx, e, deploymentId));
    // After the old container is gone, so its image can go too once it is out of the kept ten. Cannot fail this deployment.
    await sweep();
  }
}

// ---- after a restart -------------------------------------------------------------------------------------------

/**
 * Run when the server starts, before the worker claims anything. A process that died mid-job leaves job rows
 * `running`, deployments `building`, `starting` or `checking`, and logs that are never closed. This:
 *  1. fails every job still marked running (nothing can be running yet);
 *  1b. re-queues the build of a `queued` deployment with no queued or running build job (the restart failed the job
 *     that was waiting for the app's lock, or the process died between claiming it and starting): nothing was started.
 *     One from Git that has no source yet gets its download queued again instead;
 *  2. fails a `building` deployment with no queued job: a build cannot resume. Its log is closed;
 *  3. re-queues the deploy job of a `starting` or `checking` deployment with no queued job: the handler is safe to run again;
 *  4. removes containers of superseded, failed and cancelled deployments (a grace period cut short by the restart), except a
 *     version kept for skew protection whose window has time left; a window that has ended ends now, and the others are armed again;
 *  4b. removes what a dead process left on disk: partial uploads and unpacked build folders (nothing can be using them yet);
 *  5. sweeps image retention for every environment (never throws; see retention.ts). A rollback in progress is an
 *     ordinary `starting` or `checking` deployment, so step 3 covers it.
 * shortcut: assumes one server process; with several, step 1 would fail another process's running jobs. Upgrade by
 * keying it on the worker id when a second process can exist.
 */
export async function recoverInterruptedWork(ctx: Pick<DeployContext, "db" | "dataDir" | "caddyAdminUrl" | "stopTimeoutSeconds" | "retention" | "log">): Promise<{ failed: string[]; requeued: string[] }> {
  const { db } = ctx;
  await failStaleJobs(db, 0);
  await sweepPartialUploads(ctx.dataDir).catch((e) => ctx.log?.warn({ reason: reasonOf(e) }, "Partial uploads could not be removed; the next start tries again."));
  await rm(join(ctx.dataDir, "builds"), { recursive: true, force: true }).catch((e) => ctx.log?.warn({ reason: reasonOf(e) }, "Old build folders could not be removed; the next start tries again."));
  const stuck = await db.select().from(deployment).where(inArray(deployment.status, IN_PROGRESS));
  const failed: string[] = [];
  const requeued: string[] = [];
  for (const d of stuck) {
    const waiting = await db.select({ id: job.id }).from(job)
      .where(and(inArray(job.type, [FETCH_JOB_TYPE, BUILD_JOB_TYPE, DEPLOY_JOB_TYPE]), inArray(job.status, ["queued", "running"]), sql`${job.payload}->>'deploymentId' = ${d.id}`));
    if (waiting.length > 0) continue; // waiting its turn (or being worked on), not stuck
    if (d.status === "queued") {
      // A deployment from Git whose download the restart cut short has no source yet: the download is queued again (it stores a new upload), not a build with nothing to build.
      if (!d.sourceUploadId && d.commitSha) await enqueue(db, { organisationId: d.organisationId, type: FETCH_JOB_TYPE, payload: { deploymentId: d.id } });
      else await enqueueBuild(db, d);
      requeued.push(d.id);
      continue;
    }
    if (d.status !== "building" && d.image) {
      await enqueue(db, { organisationId: d.organisationId, type: DEPLOY_JOB_TYPE, payload: { deploymentId: d.id } });
      requeued.push(d.id);
      continue;
    }
    const [theApp] = await db.select().from(app).where(eq(app.id, d.appId));
    if (!theApp) continue;
    const step: DeploymentStepName = d.status === "building" ? "build" : "start_container";
    const failure = diagnose({ ...(await loadBaseFacts(db, d, theApp)), step, interrupted: true, lastLines: [] });
    const steps = normaliseSteps(d.steps).map((s) => (s.name === step ? { ...s, status: "failed" as const, finishedAt: iso() } : s.status === "pending" || s.status === "running" ? { ...s, status: "skipped" as const } : s));
    const rows = await db.update(deployment).set({ status: "failed", failure, steps, finishedAt: sql`now()` })
      .where(and(eq(deployment.id, d.id), eq(deployment.status, d.status))).returning({ id: deployment.id });
    if (rows.length === 0) continue;
    await tryRecordDeployFailed(db, d, failure);
    await tryReport(db, d);
    const target: LogTarget = { dataDir: ctx.dataDir, deploymentId: d.id };
    await appendLog(target, { stream: "system", step, text: failure.reason }).catch(() => undefined);
    await closeLog(target).catch(() => undefined);
    await rm(join(ctx.dataDir, "builds", d.id), { recursive: true, force: true });
    failed.push(d.id);
  }
  // Routes first: one left pointing at a failed switch's container goes back to the live version before that container is removed.
  const routeOps: RouteOps = { caddy: { adminUrl: ctx.caddyAdminUrl }, hostnameOf: routeHostname };
  await reapRoutes(db, routeOps).catch((e) => ctx.log?.warn({ reason: reasonOf(e) }, "Stale routes could not be repaired; the next start tries again."));
  // After a re-run of the installer with another public URL (IP to domain, or back): live apps move to their new address.
  await repointLiveRoutes(db, routeOps).catch((e) => ctx.log?.warn({ reason: reasonOf(e) }, "Live apps' routes could not be moved to their current addresses; the next start tries again."));
  // Custom domains follow the live versions; before the containers of ended deployments are removed.
  await syncDomainRoutes(db, routeOps.caddy).catch((e) => ctx.log?.warn({ reason: reasonOf(e) }, "Custom domains' routes could not be repaired; the next start tries again."));
  // Skew protection: a window that ended while the server was down ends now (route first, then the container); one that still has time is armed again.
  await expireKeptVersions(ctx).catch((e) => ctx.log?.warn({ reason: reasonOf(e) }, "A previous version kept for open browser tabs could not be stopped; the next start tries again."));
  for (const k of await db.select({ id: deployment.id, until: deployment.keptUntil }).from(deployment).where(and(eq(deployment.status, "superseded"), isNotNull(deployment.keptUntil)))) {
    if (k.until) armSkewExpiry(ctx, k.id, k.until);
  }
  await retireContainers(db, { stopTimeoutSeconds: ctx.stopTimeoutSeconds }).catch((e) => warnCleanup(ctx, e));
  if (ctx.retention !== false) await applyRetentionEverywhere(db, { log: ctx.log, dataDir: ctx.dataDir, ...ctx.retention });
  return { failed, requeued };
}
