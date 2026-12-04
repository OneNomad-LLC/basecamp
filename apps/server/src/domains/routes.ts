import { and, eq, inArray } from "drizzle-orm";
import type { DbOrTx } from "../db/client.ts";
import { app, deployment, domain, environment } from "../db/schema.ts";
import { inspectContainer } from "../docker/containers.ts";
import { settingsOf } from "../deploy/facts.ts";
import { containerName } from "../deploy/names.ts";
import { getDomainRoute, listDomainRoutes, removeDomainRoute, setDomainRoute, type CaddyOptions, type Route } from "../proxy/caddy.ts";

/**
 * Makes Caddy's custom-domain routes match the database: each verified domain routes to its app's live production container
 * (the same upstream as the app's automatic address), and no other route of that kind exists. A domain whose app has nothing
 * running has no route, so it never answers with an error page from a dead upstream. Safe to run at any time and repeatedly;
 * a route that is already right is not touched (every write is a Caddy reload).
 *
 * Called after a deploy or rollback goes live (before the old container stops), when a domain is verified, and at every start.
 * `appId` limits it to one app and leaves other apps' routes alone. Returns the hostnames it changed.
 */
export async function syncDomainRoutes(db: DbOrTx, caddy: CaddyOptions, scope: { appId?: string } = {}): Promise<string[]> {
  const rows = await db.select().from(domain).where(scope.appId ? and(eq(domain.status, "verified"), eq(domain.appId, scope.appId)) : eq(domain.status, "verified"));
  const wanted = new Map<string, Route | null>();
  const appIds = [...new Set(rows.map((r) => r.appId))];
  const live = appIds.length === 0 ? [] : await db.select({ dep: deployment, app }).from(deployment)
    .innerJoin(environment, eq(environment.id, deployment.environmentId))
    .innerJoin(app, eq(app.id, deployment.appId))
    .where(and(inArray(deployment.appId, appIds), eq(deployment.status, "live"), eq(environment.kind, "production")));
  const liveOf = new Map(live.map((l) => [l.dep.appId, l]));
  const running = new Map<string, boolean>();
  for (const r of rows) {
    const l = liveOf.get(r.appId);
    if (!l) { wanted.set(r.hostname, null); continue; }
    if (!running.has(l.dep.id)) running.set(l.dep.id, !!(await inspectContainer(containerName(l.dep.id)))?.running);
    wanted.set(r.hostname, running.get(l.dep.id)
      ? { hostname: r.hostname, upstream: `${containerName(l.dep.id)}:${settingsOf(l.dep, l.app).port}`, deploymentId: l.dep.id }
      : null);
  }

  const changed: string[] = [];
  for (const [hostname, route] of wanted) {
    const current = await getDomainRoute(hostname, caddy);
    if (route) {
      if (current?.upstream === route.upstream && current.deploymentId === route.deploymentId) continue;
      await setDomainRoute(route, caddy);
    } else if (current) {
      await removeDomainRoute(hostname, caddy);
    } else continue;
    changed.push(hostname);
  }
  if (!scope.appId) {
    for (const r of await listDomainRoutes(caddy)) {
      if (wanted.has(r.hostname)) continue;
      await removeDomainRoute(r.hostname, caddy);
      changed.push(r.hostname);
    }
  }
  return changed;
}
