import { inArray } from "drizzle-orm";
import { metricsLimits } from "@onenomad/schema/entities/metrics";
import { takeLease } from "../cron/scheduler.ts";
import type { Db } from "../db/client.ts";
import { deployment } from "../db/schema.ts";
import { byHost } from "../domains/wildcard.ts";
import { logError, type Logger } from "../logger.ts";
import { listDomainRoutes, listRoutes, type CaddyOptions } from "../proxy/caddy.ts";
import { sleep } from "../sleep.ts";
import { DAY_MS } from "../usage/maths.ts";
import { Aggregator, type Row } from "./aggregate.ts";
import { readNext, type Position } from "./follow.ts";
import { normaliseRoute, parseLine, statusClassOf, type RequestLine } from "./parse.ts";
import { hourOf, prune, readCursor, rollUp, writeMinutes } from "./store.ts";

// Request metrics (task 9.1): one timer in the server process, with a database lease like the usage sampler's. Every few seconds it reads what Caddy has
// added to the access log, counts it by minute, and writes the minutes that are over. A minute is written once it has ended and a few seconds have passed,
// because a line is written when its request finishes.

export const METRICS_TICK_MS = 2_000;
const LEASE = "metrics";
const CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_CHUNKS_PER_ROUND = 25; // a backlog is worked off over several rounds, and the round still renews the lease
export const GRACE_MS = 5_000;
const PRUNE_EVERY_MS = 10 * 60_000;
const HOSTS_REFRESH_MS = 60_000;
const UNKNOWN_HOST_RETRY_MS = 15_000;

/** `deploymentId` is the deployment the route serves now (Speed Insights notes it with each report). */
export interface Target { appId: string; environmentId: string; deploymentId?: string }
export type HostResolver = (host: string, now: number) => Promise<Target | null>;

/**
 * Which app and environment a host name belongs to, from the routes in Caddy (each carries the deployment it serves, so custom domains and previews work
 * with no table of their own). Looked up again when a name is not known (at most every 15 seconds) and every minute, so a removed name is forgotten.
 */
export function createHostResolver(db: Db, caddy: CaddyOptions): HostResolver {
  let hosts = new Map<string, Target | null>();
  let loadedAt = -Infinity;
  async function load(now: number): Promise<void> {
    const routes = [...await listRoutes(caddy), ...await listDomainRoutes(caddy)];
    const ids = [...new Set(routes.map((r) => r.deploymentId))];
    const rows = ids.length ? await db.select({ id: deployment.id, appId: deployment.appId, environmentId: deployment.environmentId }).from(deployment).where(inArray(deployment.id, ids)) : [];
    const byId = new Map(rows.map((d) => [d.id, d]));
    // A route with no deployment (a redirect) is the name's own all the same: it is there as null, so a wildcard route of another app is never taken for it (see byHost).
    hosts = new Map(routes.map((r) => { const d = byId.get(r.deploymentId); return [r.hostname.toLowerCase(), d ? { appId: d.appId, environmentId: d.environmentId, deploymentId: d.id } : null] as const; }));
    loadedAt = now;
  }
  return async (host, now) => {
    if (now - loadedAt > HOSTS_REFRESH_MS) await load(now);
    const known = byHost(hosts, host);
    if (known || now - loadedAt < UNKNOWN_HOST_RETRY_MS) return known ?? null;
    await load(now);
    return byHost(hosts, host) ?? null;
  };
}

export interface MetricsSchedulerOptions {
  db: Db;
  clock: () => Date;
  /** Where the server reads Caddy's access log. */
  file: string;
  resolve: HostResolver;
  /** Names this process in the lease. */
  holder: string;
  log?: Logger;
  tickMs?: number;
  /** No timer: the caller runs `tick()` itself (tests). */
  manual?: boolean;
  /** Hears of every request that is recent and belongs to an app (the log drains, task 10.8). Synchronous; a throw is swallowed. */
  onRequest?: (line: RequestLine, target: Target) => void;
}

/** Lines older than this are not handed to `onRequest`: after a restart the reading starts from the stored position, and an old backlog is not news. */
export const ON_REQUEST_FRESH_MS = 2 * 60_000;

export function startMetricsScheduler(o: MetricsSchedulerOptions): { tick(): Promise<void>; stop(): Promise<void> } {
  let agg = new Aggregator();
  let position: Position | null = null; // where reading stands; null until the stored position was read
  let stored: Position | null = null; // what the database holds
  let started = false;
  let lastPrune = 0;
  let running: Promise<void> | null = null;

  async function round(): Promise<void> {
    const now = o.clock();
    const lease = await takeLease(o.db, o.holder, now, LEASE);
    if (lease === "no") { started = false; return; }
    if (!started || lease === "taken") {
      // Reading starts from what is stored: whoever held the lease before may have counted more than it wrote.
      agg = new Aggregator();
      stored = await readCursor(o.db);
      position = stored;
      started = true;
    }
    const oldest = now.getTime() - metricsLimits.keepMinutesDays * DAY_MS;
    const rows: Row[] = [];
    for (let i = 0; i < MAX_CHUNKS_PER_ROUND; i++) {
      const chunk = await readNext(o.file, position, CHUNK_BYTES);
      // The log was rotated: the old file is read to its end, so no minute is open any more.
      if (chunk.switched) rows.push(...agg.takeAll());
      for (const { text, offset } of chunk.lines) {
        const l = parseLine(text);
        if (!l || l.at < oldest) continue;
        const target = await o.resolve(l.host, now.getTime());
        if (target && o.onRequest && l.at >= now.getTime() - ON_REQUEST_FRESH_MS) { try { o.onRequest(l, target); } catch { /* a drain never reaches the metrics */ } }
        if (target) agg.add({ at: l.at, ...target, route: normaliseRoute(l.path), statusClass: statusClassOf(l.status), durationMs: l.durationMs, bytes: l.bytes }, offset);
      }
      position = chunk.position;
      if (chunk.lines.length === 0 && !chunk.switched) break;
    }
    rows.push(...agg.takeClosed(now.getTime(), GRACE_MS));
    const next = position && position.inode ? { inode: position.inode, offset: agg.safeOffset(position.offset) } : null;
    const moved = next !== null && (next.inode !== stored?.inode || next.offset !== stored.offset);
    if (rows.length > 0 || moved) {
      await writeMinutes(o.db, rows, moved ? next : null);
      if (moved) stored = next;
    }
    if (rows.length > 0) await rollUp(o.db, new Date(hourOf(rows.reduce((m, r) => Math.min(m, r.at), Infinity))));
    if (now.getTime() - lastPrune >= PRUNE_EVERY_MS) { lastPrune = now.getTime(); await prune(o.db, now); }
  }

  const tick = (): Promise<void> => {
    if (running) return running; // the previous round is still going: skip, do not stack
    running = round().catch((e: unknown) => { started = false; if (o.log) logError(o.log, e, "The request metrics could not run their round; they try again in a few seconds.", {}); }).finally(() => { running = null; });
    return running;
  };

  const stopped = new AbortController();
  const loop = o.manual ? Promise.resolve() : (async () => {
    while (!stopped.signal.aborted) {
      await tick();
      await sleep(o.tickMs ?? METRICS_TICK_MS, stopped.signal);
    }
  })();
  return { tick, stop: async () => { stopped.abort(); await loop; await running; } };
}
