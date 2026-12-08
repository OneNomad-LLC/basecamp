import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { BUILD_GROUP } from "./build/build.job.ts";
import { pruneAuthRows } from "./auth/prune.ts";
import { serverRecordFor, syncServerRecord } from "./auth/setup.ts";
import { closeDb, createDb, migrateDb } from "./db/client.ts";
import { loadOrCreateKey } from "./crypto.ts";
import { pruneDanglingLayers } from "./docker/images.ts";
import { retireContainers } from "./deploy/deploy.job.ts";
import { RolloutManager } from "./rollout/manager.ts";
import { caddyRolloutOps } from "./rollout/ops.ts";
import { throttledDiskUpkeep } from "./deploy/disk-upkeep.ts";
import { throttledNextCacheUpkeep } from "./deploy/next-cache.ts";
import { startScheduler } from "./cron/scheduler.ts";
import { migrateAppContainers, reconcileProjectNetworks } from "./projects/networks.ts";
import { reconcileBuckets } from "./buckets/provision.job.ts";
import { BACKUP_GROUP } from "./backups/run.ts";
import { WEBHOOK_JOB_TYPE } from "./github/webhook.job.ts";
import { clearRestoring, isRestoring } from "./backups/maintenance.ts";
import { startBackupScheduler } from "./backups/scheduler.ts";
import { DrainManager } from "./drains/manager.ts";
import { startRuntimeTail } from "./drains/runtime-tail.ts";
import { setLogSink } from "./logs/store.ts";
import { createHostResolver, startMetricsScheduler } from "./metrics/scheduler.ts";
import { startInsightsScheduler } from "./insights/scheduler.ts";
import { startUsageScheduler } from "./usage/scheduler.ts";
import { startNotifyScheduler } from "./notify/scheduler.ts";
import { startDomainChecker } from "./domains/checker.ts";
import { startUpdateScheduler } from "./update/check.ts";
import { finishHost } from "./update/finish.ts";
import { runWorker } from "./jobs/queue.ts";
import { logError, reasonOf, serverLoggerOptions, type Logger } from "./logger.ts";
import { createProxyReadiness } from "./proxy/readiness.ts";
import { deriveAskSecret } from "./domains/ask.ts";
import { ACCESS_LOG_IN_CADDY, askEndpoint, ensureAccessLog, ensureBaseConfig, listRoutes, setGateSecret } from "./proxy/caddy.ts";
import { createEdgeGate, deriveGateSecret, startGate } from "./gate/index.ts";
import { openCountryLookup } from "./geo/country.ts";
import { deriveFirewallSecret } from "./firewall/check.ts";
import { startFirewallCounts } from "./firewall/counts.ts";
import { firewall } from "./gate/firewall.ts";
import { startCertificateSweep } from "./proxy/certs.ts";
import { cookieSettings } from "./http/cookie.ts";
import type { Deps } from "./http/deps.ts";
import { readSettings, SettingsError } from "./http/env.ts";
import { loadJobFiles } from "./http/load.ts";
import { createServer } from "./http/server.ts";
import { serverVersion } from "./version.ts";

const SSE_HEARTBEAT_MS = 15_000; // under every proxy's idle timeout, and the interval at which an open stream is re-authorised
const JOB_POLL_INTERVAL_MS = 1_000;
const MAX_JOBS_AT_ONCE = 4;
const MAX_BUILDS_AT_ONCE = 2; // a build is the heavy kind of job: memory and CPU (see docs/measurements.md)

async function main() {
  const s = readSettings(process.env);
  const db = createDb(s.databaseUrl);
  await migrateDb(db);
  clearRestoring(s.dataDir); // a whole-server restore leaves its flag until this start (backups/maintenance.ts); this is the start with the restored key
  const key = loadOrCreateKey(s.keyFile);
  // An unreachable Caddy is not fatal: the API still works, health says "degraded", and the check below
  // sets Caddy up as soon as it answers.
  const logRef: { current?: Logger } = {}; // the server's logger, once it exists
  const ipAddress = new URL(s.publicBaseUrl).hostname;
  const ask = askEndpoint(deriveAskSecret(key)); // where Caddy asks whether a name under a wildcard domain may have a certificate (11.4)
  const tls = s.appsDomain ? { domain: s.appsDomain, issuer: s.tlsIssuer, email: s.acmeEmail, ask } : s.ipTls ? { ip: ipAddress, issuer: s.tlsIssuer, email: s.acmeEmail, ask } : null;
  // Before Caddy is set up: a server that is already set up has its record follow the install (a re-run with another public URL).
  await syncServerRecord(db, serverRecordFor(s));
  const proxy = createProxyReadiness({
    ensure: async () => {
      await ensureBaseConfig({ adminUrl: s.caddyAdminUrl }, tls);
      // The access log (9.1): on at every start, so an upgrade of an install from before it turns it on. The server's own address is not an app.
      await ensureAccessLog({ adminUrl: s.caddyAdminUrl }, s.accessLogFile ? { file: ACCESS_LOG_IN_CADDY, skipHosts: [ipAddress] } : null);
    },
    log: () => logRef.current,
  });
  await proxy.setUp();

  const resolveHost = createHostResolver(db, { adminUrl: s.caddyAdminUrl });
  // The edge gate (10.1): Caddy asks it about requests to apps with a policy, and only answers to the secret derived from the key.
  setGateSecret(deriveGateSecret(key));
  firewall.setSecret(deriveFirewallSecret(key)); // passes and challenge tokens (10.3) survive a restart
  let geoWarning: string | undefined;
  const country = openCountryLookup(s.geoDb, (m) => { geoWarning = m; });
  const gate = createEdgeGate({ db, country });
  const deps: Deps = {
    db, key, clock: () => new Date(),
    config: {
      dataDir: s.dataDir, databaseUrl: s.databaseUrl, publicBaseUrl: s.publicBaseUrl, caddyAdminUrl: s.caddyAdminUrl, caddyHttpUrl: s.caddyHttpUrl, appsNetwork: s.appsNetwork, projectNetworkPool: s.projectNetworkPool, hostLevel: s.hostLevel, caddyContainer: s.caddyContainer,
      appsDomain: s.appsDomain, ipTls: s.ipTls, serverIp: s.serverIp, caddyHttpsUrl: s.caddyHttpsUrl, tlsIssuer: s.tlsIssuer,
      cookie: cookieSettings(s.publicBaseUrl), maxUploadBytes: s.maxUploadBytes, trustProxy: s.trustProxy,
      sseHeartbeatMs: SSE_HEARTBEAT_MS, dashboardDir: s.dashboardDir,
      githubWebUrl: s.githubWebUrl, githubApiUrl: s.githubApiUrl, dnsApiUrls: s.dnsApiUrls,
      version: serverVersion(),
    },
    resolveHost,
    country,
    gate,
    healthChecks: {
      proxy: async () => {
        if (!proxy.isReady()) await proxy.setUp();
        if (!proxy.isReady()) return "fail";
        try { await listRoutes({ adminUrl: s.caddyAdminUrl }); return "ok"; } catch { return "fail"; }
      },
    },
  };
  const app = await createServer(deps, { logger: serverLoggerOptions(s.logLevel) });
  // The jobs log through the same logger as requests. Each *.job.ts default export receives the deps and registers its handler.
  deps.log = app.log;
  await loadJobFiles(fileURLToPath(new URL(".", import.meta.url)), deps);
  logRef.current = app.log;
  if (geoWarning) app.log.warn(geoWarning);
  // Before the worker: the routes in Caddy get the server's reserved paths (an install from before them has none) and the gate where an app has a policy. A Caddy that does not answer is not fatal; the next policy change repairs it.
  await startGate(gate, { db, caddy: { adminUrl: s.caddyAdminUrl }, log: app.log }).catch((e: unknown) => app.log.warn({ reason: reasonOf(e) }, "Could not set up the edge gate on the routes in Caddy; it is tried again every few seconds."));
  const stopSweep = s.ipTls && s.caddyHttpsUrl ? startCertificateSweep({ caddy: { adminUrl: s.caddyAdminUrl }, httpsUrl: s.caddyHttpsUrl, ip: ipAddress, trusted: s.tlsIssuer === "acme" }, () => logRef.current) : undefined;
  if (!proxy.isReady()) app.log.warn({ reason: proxy.lastReason() }, `Caddy is not reachable at ${s.caddyAdminUrl}. The server is starting anyway; health will say degraded until it answers.`);

  // Before the worker claims any job, so no build of ours is running: removing an image keeps its untagged layers
  // (see removeImage), and this is where they are reclaimed. Only here, never from a job: a layer an old build left
  // can be the cache hit of a build that is starting. The hourly upkeep below repeats it, only while no build is queued or running. Not where the Docker daemon is shared: CAMP_PRUNE_IMAGE_LAYERS=false.
  if (s.pruneImageLayers) await pruneDanglingLayers().catch((e: unknown) => app.log.warn({ reason: reasonOf(e) }, "Could not remove unused image layers."));
  else app.log.info("Not clearing unused image layers at start (CAMP_PRUNE_IMAGE_LAYERS is false); they stay until someone runs docker image prune.");

  // Next.js cache volumes (F14): leftovers of deleted apps go, the others are held to their size cap; every few hours, on the worker's upkeep tick.
  const nextCacheUpkeep = throttledNextCacheUpkeep(db, { log: app.log });
  // Hourly, and only while no build is queued or running: untagged image layers, and the build cache of an app idle for two weeks.
  const diskUpkeep = throttledDiskUpkeep(db, { log: app.log, pruneLayers: s.pruneImageLayers });
  // Per-project app networks: an app from before them is moved off the shared network without a restart; in the background, and it never takes an app down.
  void migrateAppContainers(db, deps.config, app.log).catch((e: unknown) => app.log.warn({ reason: reasonOf(e) }, "Could not move the apps to their project networks; the next start tries again."));
  const stopWorker = new AbortController();
  const worker = runWorker({
    db, workerId: `${hostname()}-${process.pid}`, pollIntervalMs: JOB_POLL_INTERVAL_MS, concurrency: MAX_JOBS_AT_ONCE, groupLimits: { [BUILD_GROUP]: MAX_BUILDS_AT_ONCE, [BACKUP_GROUP]: 1, [WEBHOOK_JOB_TYPE]: 1 }, signal: stopWorker.signal, log: app.log, paused: () => isRestoring(s.dataDir),
    housekeeping: async () => { await pruneAuthRows(db, deps.clock()); await nextCacheUpkeep(); await diskUpkeep(); await reconcileProjectNetworks(db, deps.config, app.log); try { finishHost(deps, app.log); } catch (e) { app.log.warn({ reason: reasonOf(e) }, "Could not ask the updater to finish setting up the host."); } },
  });

  // Object storage (F16): if the server has buckets, Garage must be running and its name in Caddy. In the background: a server that cannot reach Docker still serves its API.
  void reconcileBuckets(deps).catch((e: unknown) => app.log.warn({ reason: reasonOf(e) }, "Could not check that the object storage is running; it is tried again when a bucket is next used."));

  // Cron jobs (F15): one timer in this process, with a database lease so a second server process would wait.
  const stopCalls = new AbortController();
  const cron = startScheduler({ db, key, clock: deps.clock, holder: `${hostname()}-${process.pid}`, log: app.log, signal: stopCalls.signal });

  // The daily backup (F17, F19): one timer, the same lease, one claim per day (see backups/scheduler.ts).
  const backups = startBackupScheduler({ db, clock: deps.clock, holder: `${hostname()}-${process.pid}`, log: app.log });

  // Usage (F25): CPU, memory, network and disk of every app container, once a minute, kept a week (see usage/scheduler.ts).
  const usage = startUsageScheduler({ db, clock: deps.clock, dataDir: s.dataDir, holder: `${hostname()}-${process.pid}`, log: app.log });
  // Log drains (10.8): the account's runtime, build and request lines, sent on in batches (see drains/manager.ts). The log store and the metrics follower below hand it their lines.
  const drains = new DrainManager({ db, key, clock: deps.clock, log: app.log });
  deps.drains = drains;
  await drains.start();
  setLogSink((deploymentId, record) => drains.ingestLog(deploymentId, record));
  // Rolling releases (10.5): moves each release by the new version's 5xx rate and its stage waits; the state is in the database, and the routes are set right from it here.
  const rollouts = new RolloutManager({ db, clock: deps.clock, ops: caddyRolloutOps(db, { adminUrl: s.caddyAdminUrl }, (appId) => retireContainers(db, { appId })), log: app.log });
  deps.rollouts = rollouts;
  await rollouts.start();
  const runtimeTail = startRuntimeTail({ db, drains, clock: deps.clock });
  // Request metrics (9.1): what Caddy's access log says about each app's traffic, by minute, kept a week (see metrics/scheduler.ts).
  const metrics = s.accessLogFile
    ? startMetricsScheduler({ db, clock: deps.clock, file: s.accessLogFile, resolve: resolveHost, holder: `${hostname()}-${process.pid}`, log: app.log, onRequest: (l, t) => { drains.ingestRequest(t.deploymentId, l); rollouts.observe(l.version, l.status); } })
    : undefined;
  if (!metrics) app.log.info("Request metrics are off: CAMP_ACCESS_LOG_FILE is not set, or the folder for it is not there (a compose file from before request metrics).");
  // The firewall's counts by minute, written every few seconds and kept a week (10.3, see firewall/counts.ts).
  const firewallCounts = startFirewallCounts({ db, clock: deps.clock, log: app.log });
  // Speed Insights (9.3): the day's reports rolled into 75th percentiles every two minutes (see insights/scheduler.ts).
  const insights = startInsightsScheduler({ db, clock: deps.clock, holder: `${hostname()}-${process.pid}`, log: app.log });
  // Notifications (F24): sends what is waiting and asks the live apps' health paths once a minute (see notify/scheduler.ts).
  const notify = startNotifyScheduler({ db, key, clock: deps.clock, baseUrl: s.publicBaseUrl, holder: `${hostname()}-${process.pid}`, log: app.log });
  // Custom domains (11.3): pending ones are checked every minute at first and verify themselves; verified ones hourly, flagged when their DNS moves (see domains/checker.ts).
  const domainChecker = startDomainChecker({ db, config: deps.config, clock: deps.clock, holder: `${hostname()}-${process.pid}`, log: app.log });
  // The server's own updates: GitHub's public releases are asked for every 6 hours unless the owner turned that off (see update/check.ts).
  try { finishHost(deps, app.log); } catch (e) { app.log.warn({ reason: reasonOf(e) }, "Could not ask the updater to finish setting up the host."); }
  const updates = startUpdateScheduler({ db, config: deps.config, clock: deps.clock, holder: `${hostname()}-${process.pid}`, log: app.log });

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    app.log.info(`${signal} received: stopping`);
    stopWorker.abort();
    stopCalls.abort(); // cuts short the cron calls in progress: each is recorded as failed
    stopSweep?.();
    try {
      await app.close(); // stops accepting requests, ends open streams
      await worker; // running jobs see the abort and finish
      await cron.stop();
      await backups.stop();
      await usage.stop();
      await metrics?.stop();
      setLogSink(null);
      await runtimeTail.stop();
      await drains.stop();
      await rollouts.stop();
      await insights.stop();
      await firewallCounts.stop();
      await notify.stop();
      await domainChecker.stop();
      await updates.stop();
      await closeDb(db);
      process.exit(0);
    } catch (e) {
      logError(app.log, e, "shutdown failed");
      process.exit(1);
    }
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  await app.listen({ host: s.host, port: s.port });
}

main().catch((e: unknown) => {
  if (e instanceof SettingsError) console.error(`Cannot start: ${e.message}`);
  else console.error("Cannot start:", e);
  process.exit(1);
});
