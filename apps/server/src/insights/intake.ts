import { eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply } from "fastify";
import { insightsReportSchema, insightsLimits } from "@onenomad/schema/entities/insights";
import { INSIGHTS_INTAKE_PATH, INSIGHTS_SCRIPT_PATH, collectorSource } from "@onenomad/schema/insights/collector";
import { app } from "../db/schema.ts";
import type { Deps } from "../http/deps.ts";
import { issuesOf, validationFailed } from "../http/errors.ts";
import { createRateLimiter } from "../http/ratelimit.ts";
import { normaliseRoute } from "../metrics/parse.ts";
import { addReport, dayOf } from "./store.ts";

// Speed Insights (task 9.3): what browsers talk to. Caddy sends `/_basecamp/insights/*` on an app's own addresses here when the app has the switch on, with the
// Host the browser used; the app is found from that name the way request metrics find it (the routes in Caddy). Nothing here reads a cookie, an address or a
// user agent, and the request's own headers are not stored. The routes are not in the API contract: they belong to the app's address, not to /v1.

const OTHER_ROUTE = "other";
const originHost = (origin: string): string | null => { try { return new URL(origin).host.toLowerCase(); } catch { return null; } };

export function registerInsightsIntake(server: FastifyInstance, deps: Deps): void {
  const limit = createRateLimiter(() => deps.clock());
  // The routes seen for an app on a day, so that a scanner trying random paths fills 100 rows and no more. In memory: a restart starts the count again.
  let seenDay = "";
  const seen = new Map<string, Set<string>>();

  /** The app this request is for, when its switch is on; null otherwise (the answer is the same 404, so a name that is not an app learns nothing). */
  async function target(host: string | undefined) {
    const name = host?.toLowerCase().replace(/:\d+$/, "");
    const found = name && deps.resolveHost ? await deps.resolveHost(name, deps.clock().getTime()) : null;
    if (!found) return null;
    const [row] = await deps.db.select({ enabled: app.insightsEnabled }).from(app).where(eq(app.id, found.appId));
    return row?.enabled ? found : null;
  }
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: "not_found" });
  // The server's own pages answer HSTS for the dashboard's host; an app's address is its owner's to decide.
  const bare = (reply: FastifyReply) => { reply.removeHeader("strict-transport-security"); return reply; };

  server.get(INSIGHTS_SCRIPT_PATH, async (request, reply) => {
    bare(reply);
    if (!(await target(request.headers.host))) return notFound(reply);
    return reply.header("content-type", "text/javascript; charset=utf-8").header("cache-control", "public, max-age=3600").header("x-content-type-options", "nosniff").send(collectorSource);
  });

  server.post(INSIGHTS_INTAKE_PATH, { bodyLimit: insightsLimits.maxBodyBytes }, async (request, reply) => {
    bare(reply);
    const host = request.headers.host;
    const found = await target(host);
    if (!found) return notFound(reply);
    // The script posts to its own page's origin. A report from a page on another site (an Origin that is not this host) is somebody forging figures.
    const origin = request.headers.origin;
    if (origin && originHost(origin) !== host!.toLowerCase()) return reply.code(403).send({ error: "wrong_origin" });
    limit({ key: found.appId, max: insightsLimits.ratePerMinute, windowMs: 60_000 });

    let body = request.body;
    if (typeof body === "string") { try { body = JSON.parse(body); } catch { throw validationFailed([{ in: "body", path: "", message: "The body is not JSON." }]); } }
    const parsed = insightsReportSchema.safeParse(body);
    if (!parsed.success) throw validationFailed(issuesOf("body", parsed.error));
    const r = parsed.data;

    const now = deps.clock();
    const day = dayOf(now.getTime());
    if (day !== seenDay) { seenDay = day; seen.clear(); }
    const cut = r.route.search(/[?#]/);
    let route = normaliseRoute(cut === -1 ? r.route : r.route.slice(0, cut));
    const routes = seen.get(found.appId) ?? new Set<string>();
    seen.set(found.appId, routes);
    if (!routes.has(route)) {
      if (routes.size >= insightsLimits.maxRoutesPerDay) route = OTHER_ROUTE;
      else routes.add(route);
    }
    await addReport(deps.db, {
      appId: found.appId, environmentId: found.environmentId, deploymentId: found.deploymentId ?? "", at: now, route, device: r.device,
      lcp: r.lcp, inp: r.inp, cls: r.cls, fcp: r.fcp, ttfb: r.ttfb,
    });
    return reply.code(204).send();
  });
}
