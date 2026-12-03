import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { closeDb, createDb, migrateDb } from "./db/client.ts";
import { loadOrCreateKey } from "./crypto.ts";
import { pruneDanglingLayers } from "./docker/images.ts";
import { runWorker } from "./jobs/queue.ts";
import { reasonOf } from "./logger.ts";
import { ensureBaseConfig, listRoutes } from "./proxy/caddy.ts";
import { cookieSettings } from "./http/cookie.ts";
import type { Deps } from "./http/deps.ts";
import { readSettings, SettingsError } from "./http/env.ts";
import { loadJobFiles } from "./http/load.ts";
import { createServer } from "./http/server.ts";

async function main() {
  const s = readSettings(process.env);
  const db = createDb(s.databaseUrl);
  await migrateDb(db);
  const key = loadOrCreateKey(s.keyFile);
  // An unreachable Caddy is not fatal: the API still works, health says "degraded", and the check below
  // sets Caddy up as soon as it answers.
  const proxy = { adminUrl: s.caddyAdminUrl, ready: false };
  const setUpProxy = async () => {
    try { await ensureBaseConfig({ adminUrl: proxy.adminUrl }); proxy.ready = true; } catch { proxy.ready = false; }
  };
  await setUpProxy();

  const deps: Deps = {
    db, key, clock: () => new Date(),
    config: {
      dataDir: s.dataDir, publicBaseUrl: s.publicBaseUrl, caddyAdminUrl: s.caddyAdminUrl, caddyHttpUrl: s.caddyHttpUrl, appsNetwork: s.appsNetwork,
      cookie: cookieSettings(s.publicBaseUrl), maxUploadBytes: s.maxUploadBytes, trustProxy: s.trustProxy,
      sseHeartbeatMs: 15_000,
      version: (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version,
    },
    healthChecks: {
      proxy: async () => {
        if (!proxy.ready) await setUpProxy();
        if (!proxy.ready) return "fail";
        try { await listRoutes({ adminUrl: proxy.adminUrl }); return "ok"; } catch { return "fail"; }
      },
    },
  };
  const app = await createServer(deps, { logger: { level: s.logLevel } });
  // The jobs log through the same logger as requests. Each *.job.ts default export receives the deps and registers its handler.
  deps.log = app.log;
  await loadJobFiles(fileURLToPath(new URL(".", import.meta.url)), deps);
  if (!proxy.ready) app.log.warn(`Caddy is not reachable at ${s.caddyAdminUrl}. The server is starting anyway; health will say degraded until it answers.`);

  // Before the worker claims any job, so no build of ours is running: removing an image keeps its untagged layers
  // (see removeImage), and this is where they are reclaimed. Only here, never from a job: a layer an old build left
  // can be the cache hit of a build that is starting. Not where the Docker daemon is shared: ND_PRUNE_IMAGE_LAYERS=false.
  if (s.pruneImageLayers) await pruneDanglingLayers().catch((e: unknown) => app.log.warn({ reason: reasonOf(e) }, "Could not remove unused image layers."));
  else app.log.info("Not clearing unused image layers at start (ND_PRUNE_IMAGE_LAYERS is false); they stay until someone runs docker image prune.");

  const stopWorker = new AbortController();
  const worker = runWorker({
    db, workerId: `${hostname()}-${process.pid}`, pollIntervalMs: 1000, concurrency: 4, groupLimits: { build: 2 }, signal: stopWorker.signal,
  });

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    app.log.info(`${signal} received: stopping`);
    stopWorker.abort();
    try {
      await app.close(); // stops accepting requests, ends open streams
      await worker; // running jobs see the abort and finish
      await closeDb(db);
      process.exit(0);
    } catch (e) {
      app.log.error({ err: e }, "shutdown failed");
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
