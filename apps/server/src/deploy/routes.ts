import { eq, inArray } from "drizzle-orm";
import type { DbOrTx } from "../db/client.ts";
import { deployment } from "../db/schema.ts";
import { listRoutes, removeRoute, type CaddyOptions } from "../proxy/caddy.ts";

// Routes are written by the deploy job's switch and by nothing else. A route is only useful while its deployment
// is serving or about to serve; these helpers look at what a route points at.

const RETIRED = ["superseded", "failed", "cancelled"] as const;

/** The app a route's deployment belongs to; null when that deployment row no longer exists (its app was deleted). */
export async function appOfRoute(db: DbOrTx, deploymentId: string): Promise<string | null> {
  const [row] = await db.select({ appId: deployment.appId }).from(deployment).where(eq(deployment.id, deploymentId));
  return row?.appId ?? null;
}

/**
 * Removes routes that point at a deployment that no longer exists or has ended (superseded, failed, cancelled): an
 * app deleted while a deploy was in flight, or an app whose address changed (its old address). A route for a
 * deployment that is starting, checking or live is never touched. Returns the hostnames removed.
 */
export async function reapRoutes(db: DbOrTx, caddy: CaddyOptions): Promise<string[]> {
  const routes = await listRoutes(caddy);
  if (routes.length === 0) return [];
  const rows = await db.select({ id: deployment.id, status: deployment.status }).from(deployment)
    .where(inArray(deployment.id, routes.map((r) => r.deploymentId)));
  const status = new Map(rows.map((r) => [r.id, r.status]));
  const removed: string[] = [];
  for (const r of routes) {
    const s = status.get(r.deploymentId);
    if (s !== undefined && !(RETIRED as readonly string[]).includes(s)) continue;
    await removeRoute(r.hostname, caddy);
    removed.push(r.hostname);
  }
  return removed;
}
