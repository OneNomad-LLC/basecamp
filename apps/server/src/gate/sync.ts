import { inArray } from "drizzle-orm";
import type { DbOrTx } from "../db/client.ts";
import { deployment } from "../db/schema.ts";
import { gateAvailable, listDomainRoutes, listRoutes, serverDial, setDomainRoute, setRoute, type CaddyOptions, type Route } from "../proxy/caddy.ts";

/**
 * Makes every Caddy route of every app say what it should (task 10.1): the server's reserved paths whenever the server knows its own address, and the gate in front of the app
 * exactly when the app has a policy. A route that is already right is not written (every write is a config reload). Returns the hostnames it changed. It runs when the server
 * starts (an install from before the reserved folder gets it on every route) and after a policy changes (`policyChanged` in gate/index.ts); safe to run again after a failure.
 * A route that goes with a deployment the database no longer has is left alone.
 */
export async function syncEdgeRoutes(db: DbOrTx, caddy: CaddyOptions, gatedApps: ReadonlySet<string>): Promise<string[]> {
  const server = serverDial() !== undefined;
  const gateOn = gateAvailable();
  const kinds: [Route[], (r: Route, o: CaddyOptions) => Promise<void>][] = [[await listRoutes(caddy), setRoute], [await listDomainRoutes(caddy), setDomainRoute]];
  const ids = [...new Set(kinds.flatMap(([l]) => l.map((r) => r.deploymentId)))];
  const appOf = new Map((ids.length ? await db.select({ id: deployment.id, appId: deployment.appId }).from(deployment).where(inArray(deployment.id, ids)) : []).map((d) => [d.id, d.appId]));
  const changed: string[] = [];
  for (const [list, write] of kinds) {
    for (const r of list) {
      const appId = appOf.get(r.deploymentId);
      if (!appId) continue;
      const gate = gateOn && gatedApps.has(appId);
      if (!!r.server === server && !!r.gate === gate) continue;
      const next: Route = { ...r };
      for (const [key, on] of [["server", server], ["gate", gate]] as const) { if (on) next[key] = true; else delete next[key]; }
      await write(next, caddy);
      changed.push(r.hostname);
    }
  }
  return changed;
}
