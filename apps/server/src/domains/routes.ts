import { and, eq, inArray } from "drizzle-orm";
import { defaultRedirectStatus, isWildcard } from "@onenomad/schema/entities/domain";
import type { DbOrTx } from "../db/client.ts";
import { app, deployment, domain, environment } from "../db/schema.ts";
import { inspectContainer } from "../docker/containers.ts";
import { containerName } from "../deploy/names.ts";
import { routeFor, sameRoute } from "../deploy/skew.ts";
import { getDomainRoute, listDomainRoutes, removeDomainRoute, setDomainRoute, setWildcardCertificates, type CaddyOptions, type Route } from "../proxy/caddy.ts";

/**
 * Makes Caddy's custom-domain routes match the database: each verified domain routes to the live container of its environment (production, or the preview of the branch it is set to; the same upstream as that environment's automatic address), and no other route of that kind exists. A domain whose app has nothing
 * running has no route, so it never answers with an error page from a dead upstream. A domain that redirects has a route of its own kind whatever the app is doing: Caddy answers it, never the app. Safe to run at any time and repeatedly;
 * a route that is already right is not touched (every write is a Caddy reload).
 *
 * Called after a deploy or rollback goes live (before the old container stops), when a preview is removed, when a domain is verified or changed, and at every start.
 * `appId` limits it to one app and leaves other apps' routes alone. Returns the hostnames it changed.
 */
export async function syncDomainRoutes(db: DbOrTx, caddy: CaddyOptions, scope: { appId?: string } = {}): Promise<string[]> {
  const rows = await db.select().from(domain).where(scope.appId ? and(eq(domain.status, "verified"), eq(domain.appId, scope.appId)) : eq(domain.status, "verified"));
  const wanted = new Map<string, Route | null>();
  const appIds = [...new Set(rows.filter((r) => !r.redirectTo).map((r) => r.appId))];
  const live = appIds.length === 0 ? [] : await db.select({ dep: deployment, app, env: environment }).from(deployment)
    .innerJoin(environment, eq(environment.id, deployment.environmentId))
    .innerJoin(app, eq(app.id, deployment.appId))
    .where(and(inArray(deployment.appId, appIds), eq(deployment.status, "live")));
  // Production is the key with no branch, a preview its branch: a domain finds its environment's live version by the branch it is set to.
  const liveKey = (appId: string, branch: string | null) => `${appId}|${branch ?? ""}`;
  const liveOf = new Map(live.map((l) => [liveKey(l.dep.appId, l.env.kind === "production" ? null : l.env.branch), l]));
  const running = new Map<string, boolean>();
  for (const r of rows) {
    if (r.redirectTo) { wanted.set(r.hostname, { hostname: r.hostname, upstream: "", deploymentId: "", redirect: { to: r.redirectTo, status: r.redirectStatus ?? defaultRedirectStatus } }); continue; }
    const l = liveOf.get(liveKey(r.appId, r.branch));
    if (!l) { wanted.set(r.hostname, null); continue; }
    if (!running.has(l.dep.id)) running.set(l.dep.id, !!(await inspectContainer(containerName(l.dep.id)))?.running);
    wanted.set(r.hostname, running.get(l.dep.id) ? await routeFor(db, r.hostname, l.dep, l.app) : null);
  }

  // Before the routes, so a wildcard's route never exists without its certificate policy (Caddy would try to get one certificate for `*.example.com` and fail). Every app's wildcards, whatever the scope.
  // Skipped for one app when the server has no wildcard at all, so a sync that touches no route needs no proxy (a removed wildcard drops its policy in domainsRemove; the sync at start clears any left over).
  const wildcards = (await db.select({ hostname: domain.hostname }).from(domain).where(eq(domain.status, "verified"))).map((r) => r.hostname).filter(isWildcard);
  if (wildcards.length || !scope.appId) await setWildcardCertificates(wildcards, caddy);

  const changed: string[] = [];
  for (const [hostname, route] of wanted) {
    const current = await getDomainRoute(hostname, caddy);
    if (route) {
      if (sameRoute(current, route)) continue;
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
