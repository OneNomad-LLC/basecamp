import { inArray } from "drizzle-orm";
import type { DbOrTx } from "../db/client.ts";
import { deployment } from "../db/schema.ts";
import { listDomainRoutes, listRoutes, serverDial, setDomainRoute, setRoute, type CaddyOptions, type Route } from "../proxy/caddy.ts";

/**
 * Makes every Caddy route of the app (its address, its previews, its custom domains) carry the Speed Insights path exactly when the switch is on:
 * only the flag changes, so each route keeps its upstream and its kept previous version. A route that is already right is not written (every write is
 * a config reload). Returns the hostnames it changed. Safe to run again after a failure.
 */
export async function syncInsightsRoutes(db: DbOrTx, caddy: CaddyOptions, app: { id: string; insightsEnabled: boolean }): Promise<string[]> {
  const on = app.insightsEnabled && serverDial() !== undefined;
  const kinds: [Route[], (r: Route, o: CaddyOptions) => Promise<void>][] = [[await listRoutes(caddy), setRoute], [await listDomainRoutes(caddy), setDomainRoute]];
  const ids = [...new Set(kinds.flatMap(([l]) => l.map((r) => r.deploymentId)))];
  const mine = new Set((ids.length ? await db.select({ id: deployment.id, appId: deployment.appId }).from(deployment).where(inArray(deployment.id, ids)) : []).filter((d) => d.appId === app.id).map((d) => d.id));
  const changed: string[] = [];
  for (const [list, write] of kinds) {
    for (const r of list) {
      if (!mine.has(r.deploymentId) || !!r.insights === on) continue;
      const next: Route = { ...r };
      if (on) next.insights = true; else delete next.insights;
      await write(next, caddy);
      changed.push(r.hostname);
    }
  }
  return changed;
}
