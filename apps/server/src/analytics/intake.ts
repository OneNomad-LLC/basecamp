import { eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply } from "fastify";
import { analyticsLimits, analyticsViewSchema } from "@onenomad/schema/entities/analytics";
import { ANALYTICS_INTAKE_PATH } from "@onenomad/schema/insights/collector";
import { app } from "../db/schema.ts";
import type { Deps } from "../http/deps.ts";
import { issuesOf, validationFailed } from "../http/errors.ts";
import { createRateLimiter } from "../http/ratelimit.ts";
import { visitorKey } from "../firewall/address.ts";
import { dayOf } from "../insights/store.ts";
import { hostName } from "../metrics/parse.ts";
import { parseAgent } from "./agent.ts";
import { addView, saltFor, visitorHash } from "./store.ts";

// Web Analytics (task 10.6): what browsers talk to. `/_basecamp/*` on every address of an app goes to the server (task 10.1); the app is found from the Host the way request
// metrics and Speed Insights find it, and the page view is taken only when the app's switch is on. From the request this keeps the country (from the address), the device
// class, the browser and the system (from the user agent) and a visitor hash; the address and the user agent themselves are not stored, and neither is a cookie (there is none).
// The routes are not in the API contract: they belong to the app's address, not to /v1.

const originHost = (origin: string): string | null => { try { return new URL(origin).host.toLowerCase(); } catch { return null; } };
const bareHost = (host: string): string => hostName(host).replace(/^www\./, "");
// eslint-disable-next-line no-control-regex
const clean = (s: string, max: number): string => s.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max);

/** The path without its query or fragment, no trailing slash (but the root), at most 200 characters. */
export function pathOf(path: string): string {
  const p = clean(path.split(/[?#]/)[0]!, analyticsLimits.maxPathLength);
  const rooted = p.startsWith("/") ? p : `/${p}`;
  return rooted.length > 1 ? rooted.replace(/\/+$/, "") || "/" : rooted;
}

/** The referrer's host (no `www.`), or "" when there is none, it is not a web address, or it is the app's own address. */
export function referrerHost(referrer: string | undefined, own: string): string {
  if (!referrer) return "";
  try {
    const u = new URL(referrer);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    const host = bareHost(u.host);
    return host === bareHost(own) ? "" : host.slice(0, 253);
  } catch { return ""; }
}

/** The three UTM values of a query string, lower case, each at most 100 characters. Nothing else of the query is read. */
export function utmOf(search: string | undefined): { source: string; medium: string; campaign: string } {
  const q = new URLSearchParams(search ?? "");
  const one = (k: string) => clean(q.get(k) ?? "", analyticsLimits.maxUtmLength).toLowerCase();
  return { source: one("utm_source"), medium: one("utm_medium"), campaign: one("utm_campaign") };
}

/** Past `max` distinct values of a kind for an app in one UTC day, the rest count as `other`. In memory: a restart starts the count again. */
function valueCapper() {
  let seenDay = "";
  const seen = new Map<string, Set<string>>();
  return (kind: string, appId: string, value: string, max: number, now: Date): string => {
    if (value === "") return value;
    const day = dayOf(now.getTime());
    if (day !== seenDay) { seenDay = day; seen.clear(); }
    const key = `${kind}:${appId}`;
    const values = seen.get(key) ?? new Set<string>();
    seen.set(key, values);
    if (values.has(value)) return value;
    if (values.size >= max) return "other";
    values.add(value);
    return value;
  };
}

export function registerAnalyticsIntake(server: FastifyInstance, deps: Deps): void {
  const limit = createRateLimiter(() => deps.clock());
  const cap = valueCapper();

  /** The app this request is for, when its Web Analytics switch is on, and the Host the browser used; null otherwise (the same 404, so a name that is not an app learns nothing). */
  async function target(host: string | undefined) {
    if (!host || !deps.resolveHost) return null;
    const found = await deps.resolveHost(hostName(host), deps.clock().getTime());
    if (!found) return null;
    const [row] = await deps.db.select({ enabled: app.analyticsEnabled }).from(app).where(eq(app.id, found.appId));
    return row?.enabled ? { ...found, host: host.toLowerCase() } : null;
  }
  const bare = (reply: FastifyReply) => { reply.removeHeader("strict-transport-security"); return reply; };

  server.post(ANALYTICS_INTAKE_PATH, { bodyLimit: analyticsLimits.maxBodyBytes }, async (request, reply) => {
    bare(reply);
    const found = await target(request.headers.host);
    if (!found) return reply.code(404).send({ error: "not_found" });
    // The script posts to its own page's origin. A view from a page on another site (an Origin that is not this host) is somebody forging figures.
    const origin = request.headers.origin;
    if (origin && originHost(origin) !== found.host) return reply.code(403).send({ error: "wrong_origin" });

    // Robots are answered like people and not counted. They do not use up the limit either.
    const userAgent = String(request.headers["user-agent"] ?? "");
    const agent = parseAgent(userAgent);
    if (agent.bot) return reply.code(204).send();
    limit({ key: `ip:${visitorKey(request.ip)}`, max: analyticsLimits.ratePerIpPerMinute, windowMs: 60_000 });
    limit({ key: `app:${found.appId}`, max: analyticsLimits.ratePerAppPerMinute, windowMs: 60_000 });

    let body = request.body;
    if (typeof body === "string") { try { body = JSON.parse(body); } catch { throw validationFailed([{ in: "body", path: "", message: "The body is not JSON." }]); } }
    const parsed = analyticsViewSchema.safeParse(body);
    if (!parsed.success) throw validationFailed(issuesOf("body", parsed.error));
    const v = parsed.data;

    const now = deps.clock();
    const utm = utmOf(v.search);
    const path = cap("path", found.appId, pathOf(v.path), analyticsLimits.maxPathsPerDay, now);
    const from = {
      referrer: cap("referrer", found.appId, referrerHost(v.referrer, found.host), analyticsLimits.maxReferrersPerDay, now),
      utmSource: cap("utm_source", found.appId, utm.source, analyticsLimits.maxUtmPerDay, now),
      utmMedium: cap("utm_medium", found.appId, utm.medium, analyticsLimits.maxUtmPerDay, now),
      utmCampaign: cap("utm_campaign", found.appId, utm.campaign, analyticsLimits.maxUtmPerDay, now),
    };
    // The daily figures have a row per mix of these five, and each being capped does not cap their mixes: one address sending a new mix of allowed values every second would add a row each time.
    // So the mixes of a day are capped too. Past the cap a view with a new mix keeps its path and loses where it came from (a path alone is not a mix: the path cap bounds those).
    const mix = [path, ...Object.values(from)].join("\n"); // no value has a line break in it
    const over = Object.values(from).some(Boolean) && cap("mix", found.appId, mix, analyticsLimits.maxCombinationsPerDay, now) !== mix;
    await addView(deps.db, {
      appId: found.appId, environmentId: found.environmentId, at: now,
      visitor: visitorHash(await saltFor(deps.db, dayOf(now.getTime())), found.appId, request.ip, userAgent),
      path, ...(over ? { referrer: "", utmSource: "", utmMedium: "", utmCampaign: "" } : from),
      country: deps.country?.(request.ip) ?? "",
      device: agent.device, browser: agent.browser, os: agent.os,
    });
    return reply.code(204).send();
  });
}
