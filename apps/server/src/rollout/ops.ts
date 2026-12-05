import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { app, deployment, environment } from "../db/schema.ts";
import { routeFor, sameRoute } from "../deploy/skew.ts";
import { syncDomainRoutes } from "../domains/routes.ts";
import { routeHostname } from "../proxy/address.ts";
import { getRoute, setRoute, type CaddyOptions } from "../proxy/caddy.ts";
import type { RolloutOps } from "./manager.ts";

/**
 * Makes the proxy's routes for one app say what the database says: its production address (a split while a release runs, one version otherwise) and its custom domains.
 * A route that is already right is not written (every write is a config reload). An app with nothing live is left alone.
 */
export async function syncAppRoutes(db: Db, caddy: CaddyOptions, appId: string): Promise<void> {
  const [row] = await db.select({ dep: deployment, app }).from(deployment)
    .innerJoin(environment, eq(environment.id, deployment.environmentId))
    .innerJoin(app, eq(app.id, deployment.appId))
    .where(and(eq(deployment.appId, appId), eq(deployment.status, "live"), eq(environment.kind, "production")));
  if (!row) return;
  const hostname = await routeHostname(db, row.dep);
  const route = await routeFor(db, hostname, row.dep, row.app);
  if (!sameRoute(await getRoute(hostname, caddy), route)) await setRoute(route, caddy);
  await syncDomainRoutes(db, caddy, { appId });
}

/** The manager's hands in the real server: Caddy for routes, and `retire` (the deploy job's `retireContainers`) for the containers. */
export const caddyRolloutOps = (db: Db, caddy: CaddyOptions, retire: (appId: string) => Promise<unknown>): RolloutOps => ({
  syncRoutes: (appId) => syncAppRoutes(db, caddy, appId),
  retire: async (appId) => { await retire(appId); },
});
