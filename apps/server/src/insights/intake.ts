import { eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply } from "fastify";
import { insightsReportSchema, insightsLimits } from "@onenomad/schema/entities/insights";
import { INSIGHTS_INTAKE_PATH, INSIGHTS_SCRIPT_PATH, collectorSource } from "@onenomad/schema/insights/collector";
import { app } from "../db/schema.ts";
import type { Deps } from "../http/deps.ts";
import { issuesOf, validationFailed } from "../http/errors.ts";
import { createRateLimiter } from "../http/ratelimit.ts";
import { hostName, normaliseRoute, OTHER_ROUTE, pathOf } from "../metrics/parse.ts";
import { addReport, dayOf } from "./store.ts";

// Speed Insights (task 9.3): what browsers talk to. Caddy sends `/_basecamp/insights/*` on an app's own addresses here when the app has the switch on, with the
// Host the browser used; the app is found from that name the way request metrics find it (the routes in Caddy). Nothing here reads a cookie, an address or a
// user agent, and the request's own headers are not stored. The routes are not in the API contract: they belong to the app's address, not to /v1.

const originHost = (origin: string): string | null => { try { return new URL(origin).host.toLowerCase(); } catch { return null; } };

/** The report in a request's body (JSON, or text that is JSON), or a 400 that says what is wrong. */
function parseReport(body: unknown) {
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { throw validationFailed([{ in: "body", path: "", message: "The body is not JSON." }]); } }
  const parsed = insightsReportSchema.safeParse(body);
  if (!parsed.success) throw validationFailed(issuesOf("body", parsed.error));
  return parsed.data;
}

/**
 * Past `maxRoutesPerDay` distinct routes for an app in one UTC day, the rest count as `other`, so that a scanner trying random paths fills that many rows and no more.
 * In memory: a restart starts the count again.
 */
function routeCapper() {
  let seenDay = "";
  const seen = new Map<string, Set<string>>();
  return (appId: string, route: string, now: Date): string => {
    const day = dayOf(now.getTime());
    if (day !== seenDay) { seenDay = day; seen.clear(); }
    const routes = seen.get(appId) ?? new Set<string>();
    seen.set(appId, routes);
    if (routes.has(route)) return route;
    if (routes.size >= insightsLimits.maxRoutesPerDay) return OTHER_ROUTE;
    routes.add(route);
    return route;
  };
}

export function registerInsightsIntake(server: FastifyInstance, deps: Deps): void {
  const limit = createRateLimiter(() => deps.clock());
  const capRoutes = routeCapper();

  /** The app this request is for, when either of its switches (Speed Insights, Web Analytics) is on, and the Host the browser used; null otherwise (the answer is the same 404, so a name that is not an app learns nothing). */
  async function target(host: string | undefined) {
    if (!host || !deps.resolveHost) return null;
    const found = await deps.resolveHost(hostName(host), deps.clock().getTime());
    if (!found) return null;
    const [row] = await deps.db.select({ speed: app.insightsEnabled, views: app.analyticsEnabled }).from(app).where(eq(app.id, found.appId));
    return row && (row.speed || row.views) ? { ...found, host: host.toLowerCase(), speed: row.speed, views: row.views } : null;
  }
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: "not_found" });
  // The server's own pages answer HSTS for the dashboard's host; an app's address is its owner's to decide.
  const bare = (reply: FastifyReply) => { reply.removeHeader("strict-transport-security"); return reply; };

  server.get(INSIGHTS_SCRIPT_PATH, async (request, reply) => {
    bare(reply);
    const found = await target(request.headers.host);
    if (!found) return notFound(reply);
    // The script is the same bytes for everyone, with a line in front that says which of its two jobs the app has on (a change reaches pages within the hour of the cache).
    return reply.header("content-type", "text/javascript; charset=utf-8").header("cache-control", "public, max-age=3600").header("x-content-type-options", "nosniff")
      .send(`window.__ndOn=${JSON.stringify({ speed: found.speed ? 1 : 0, views: found.views ? 1 : 0 })};
${collectorSource}`);
  });

  server.post(INSIGHTS_INTAKE_PATH, { bodyLimit: insightsLimits.maxBodyBytes }, async (request, reply) => {
    bare(reply);
    const found = await target(request.headers.host);
    if (!found?.speed) return notFound(reply);
    // The script posts to its own page's origin. A report from a page on another site (an Origin that is not this host) is somebody forging figures.
    const origin = request.headers.origin;
    if (origin && originHost(origin) !== found.host) return reply.code(403).send({ error: "wrong_origin" });
    limit({ key: found.appId, max: insightsLimits.ratePerMinute, windowMs: 60_000 });

    const r = parseReport(request.body);
    const now = deps.clock();
    await addReport(deps.db, {
      appId: found.appId, environmentId: found.environmentId, deploymentId: found.deploymentId ?? null, at: now, route: capRoutes(found.appId, normaliseRoute(pathOf(r.route)), now), device: r.device,
      lcp: r.lcp, inp: r.inp, cls: r.cls, fcp: r.fcp, ttfb: r.ttfb,
    });
    return reply.code(204).send();
  });
}
