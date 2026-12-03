import { and, eq, inArray, ne } from "drizzle-orm";
import type { DbOrTx } from "../db/client.ts";
import { app, deployment } from "../db/schema.ts";
import { inspectContainer } from "../docker/containers.ts";
import { listRoutes, removeRoute, setRoute, type CaddyOptions } from "../proxy/caddy.ts";
import { settingsOf } from "./facts.ts";
import { containerName } from "./names.ts";
import { RETIRED } from "./statuses.ts";

// Routes are written by the deploy job's switch and by nothing else. A route is only useful while its deployment
// is serving or about to serve; these helpers look at what a route points at and repair it.

/** Passed in so this file does not import the deploy job (which imports this one). */
export interface RouteOps {
  caddy: CaddyOptions;
  hostnameOf: (db: DbOrTx, d: { appId: string; environmentId: string }) => Promise<string>;
}

/** The app a route's deployment belongs to; null when that deployment row no longer exists (its app was deleted). */
export async function appOfRoute(db: DbOrTx, deploymentId: string): Promise<string | null> {
  const [row] = await db.select({ appId: deployment.appId }).from(deployment).where(eq(deployment.id, deploymentId));
  return row?.appId ?? null;
}

/**
 * Put `hostname` back to what it should be when the deployment `exceptId` must not be served: the environment's live
 * deployment, if its container runs and it is served at this very hostname; otherwise no route at all.
 */
export async function routeBackToLive(db: DbOrTx, ops: RouteOps, hostname: string, d: { appId: string; environmentId: string }, exceptId: string): Promise<"restored" | "removed"> {
  const [live] = await db.select().from(deployment)
    .where(and(eq(deployment.environmentId, d.environmentId), eq(deployment.status, "live"), ne(deployment.id, exceptId)));
  const [theApp] = live ? await db.select().from(app).where(eq(app.id, live.appId)) : [];
  if (live && theApp && (await inspectContainer(containerName(live.id)))?.running && (await ops.hostnameOf(db, live)) === hostname) {
    await setRoute({ hostname, upstream: `${containerName(live.id)}:${settingsOf(live, theApp).port}`, deploymentId: live.id }, ops.caddy);
    return "restored";
  }
  await removeRoute(hostname, ops.caddy);
  return "removed";
}

/**
 * Moves each live deployment's route to the address the server gives it now. The address follows how the server is installed
 * (`<label>.<ip>.sslip.io` or `<label>.<domain>`), so a re-run of the installer with another public URL changes every app's
 * address: this adds the route at the new one (when the container runs) and then removes the old one. An app's old address stops
 * answering; its new one is what the API reports as `url`. Run at every start, after Caddy's base configuration is set.
 * Returns the hostnames it added.
 */
export async function repointLiveRoutes(db: DbOrTx, ops: RouteOps): Promise<string[]> {
  const live = await db.select().from(deployment).where(eq(deployment.status, "live"));
  if (live.length === 0) return [];
  const routes = await listRoutes(ops.caddy);
  const added: string[] = [];
  for (const d of live) {
    const want = await ops.hostnameOf(db, d).catch(() => null); // an address that cannot be made is the deploy job's to report
    if (!want) continue;
    const [theApp] = await db.select().from(app).where(eq(app.id, d.appId));
    const mine = routes.filter((r) => r.deploymentId === d.id);
    if (!theApp || (mine.length > 0 && mine.every((r) => r.hostname === want))) continue;
    if (!mine.some((r) => r.hostname === want)) {
      if (!(await inspectContainer(containerName(d.id)))?.running) continue;
      await setRoute({ hostname: want, upstream: `${containerName(d.id)}:${settingsOf(d, theApp).port}`, deploymentId: d.id }, ops.caddy);
      added.push(want);
    }
    for (const r of mine) if (r.hostname !== want) await removeRoute(r.hostname, ops.caddy);
  }
  return added;
}

/**
 * Repairs routes that point at a deployment that no longer exists or has ended (superseded, failed, cancelled): an
 * app deleted while a deploy was in flight, an app whose address changed (its old address), or a switch whose
 * route could not be put back. A route for a deployment that is starting, checking or live is never touched.
 * Where the environment has a live deployment served at the same address, the route goes back to it; else it is removed.
 * Returns the hostnames it changed.
 */
export async function reapRoutes(db: DbOrTx, ops: RouteOps): Promise<string[]> {
  const routes = await listRoutes(ops.caddy);
  if (routes.length === 0) return [];
  const rows = await db.select({ id: deployment.id, status: deployment.status, appId: deployment.appId, environmentId: deployment.environmentId }).from(deployment)
    .where(inArray(deployment.id, routes.map((r) => r.deploymentId)));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const changed: string[] = [];
  for (const r of routes) {
    const d = byId.get(r.deploymentId);
    if (d && !(RETIRED as readonly string[]).includes(d.status)) continue;
    if (d) await routeBackToLive(db, ops, r.hostname, d, r.deploymentId);
    else await removeRoute(r.hostname, ops.caddy);
    changed.push(r.hostname);
  }
  return changed;
}
