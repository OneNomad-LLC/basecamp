import { analyticsLimits, analyticsRanges } from "@onenomad/schema/entities/analytics";
import { z } from "zod";
import { project, app, tool, written, read, dry, type ToolDef } from "./kit.ts";

// Web Analytics: visitors, page views and bounce rate without a cookie, and the per-app switch.
const range = z.enum(analyticsRanges).default("7d").describe("How many days back, today included. `1d` is today, by hour; `all` is everything since the first view.");
const environment = z.string().min(1).optional().describe("`production` (the default), `preview`, `all`, or an environment id from list_environments.");
const filter = (what: string) => z.string().max(analyticsLimits.maxReferrerLength).optional().describe(`Keep only views ${what}, in the totals and in every list.`);
const over = (r: (typeof analyticsRanges)[number]): string => (r === "all" ? "Since the first view" : `Over ${r}`);
const none = (r: (typeof analyticsRanges)[number]): string => (r === "all" ? "so far" : `in the last ${r}`);
const pct = (n: number | null): string => (n === null ? "-" : `${Math.round(n * 1000) / 10}%`);

export const analyticsTools: ToolDef[] = [
  tool({
    name: "get_app_analytics", title: "Get an app's Web Analytics", ops: ["analyticsApp"],
    input: z.object({
      project, app, range, environment,
      limit: z.number().int().min(1).max(analyticsLimits.maxTop).default(10).describe("How many entries in each top list."),
      page: filter("of this path"), referrer: filter("from this referrer host (empty string: direct)"), utm_source: filter("with this utm_source"), utm_medium: filter("with this utm_medium"),
      utm_campaign: filter("with this utm_campaign"), country: filter("from this country (two letters; empty string: not known)"), device: filter("on this device class: desktop, mobile or tablet"),
      browser: filter("in this browser"), os: filter("on this operating system"),
    }),
    description: "Who visits an app, without a cookie: visitors, page views and bounce rate over the range (by hour for `1d`, else by day), and the top pages, referrers, UTM sources, mediums and campaigns, countries, device classes, browsers and operating systems. Each filter keeps only the views with that value and applies to the totals and every list, so call it again with a value from a list to drill down. A visitor is a hash that changes every day: over several days the days' visitors add up. Bounce rate is the share of visitors who saw one page. `enabled: false` means the switch is off (turn it on with set_app_analytics). Countries come from DB-IP (IP geolocation by DB-IP, CC BY 4.0, https://db-ip.com): say so when you show them. Returns `{ totals, series, pages, referrers, utmSources, utmMediums, utmCampaigns, countries, devices, browsers, systems, ... }`; a list entry with `value: null` is direct (referrers) or unknown (countries).",
    run: async (a, { client, signal }) => {
      const query = {
        range: a.range, limit: a.limit, ...(a.environment ? { environment: a.environment } : {}),
        ...Object.fromEntries(Object.entries({ page: a.page, referrer: a.referrer, utmSource: a.utm_source, utmMedium: a.utm_medium, utmCampaign: a.utm_campaign, country: a.country, device: a.device, browser: a.browser, os: a.os }).filter(([, v]) => v !== undefined)),
      };
      const r = await client.analyticsApp({ params: { project: a.project, app: a.app }, query, signal });
      if (!r.enabled) return read(r, `Web Analytics is off for this app. Turn it on with set_app_analytics, then the app's pages need ${r.scriptTag}.`);
      const t = r.totals;
      const first = (l: { value: string | null }[]) => l[0]?.value ?? "-";
      return read(r, t.pageViews
        ? `${over(r.range)} (${r.environment}): ${t.visitors} visitors, ${t.pageViews} page views, bounce rate ${pct(t.bounceRate)}. Top page ${first(r.pages)}, top referrer ${r.referrers[0] ? (r.referrers[0].value ?? "direct") : "-"}, top country ${first(r.countries)}.`
        : `No page views match ${none(r.range)} (${r.environment}). The pages need ${r.scriptTag}.`);
    },
  }),
  tool({
    name: "get_account_analytics", title: "Get Web Analytics of every project", ops: ["analyticsOverview"],
    input: z.object({ range, environment }),
    description: "Web Analytics of every project the token can see: visitors, page views and bounce rate for all of them by day, and for each project and its apps, busiest first. Returns `{ totals, series, projects, enabledApps, ... }`.",
    run: async (a, { client, signal }) => {
      const o = await client.analyticsOverview({ query: { range: a.range, ...(a.environment ? { environment: a.environment } : {}) }, signal });
      const rows = o.projects.slice(0, 10).map((p) => `${p.projectSlug}: ${p.visitors} visitors, ${p.pageViews} page views`).join("; ");
      return read(o, o.totals.pageViews ? `${over(a.range)} (${o.environment}): ${o.totals.visitors} visitors, ${o.totals.pageViews} page views, bounce rate ${pct(o.totals.bounceRate)}. By project: ${rows}.` : `No page views ${none(a.range)} (${o.environment}). ${o.enabledApps} app(s) have Web Analytics on.`);
    },
  }),
  tool({
    name: "set_app_analytics", title: "Turn Web Analytics on or off for an app", ops: ["analyticsSet"], idempotent: true,
    input: z.object({ project, app, enabled: z.boolean().describe("true to turn it on, false to turn it off.") }),
    description: "Turn Web Analytics on or off for an app. On: the server takes page views from the app's pages, and nothing is collected until the pages carry the script tag the answer gives (the same tag as Speed Insights, which stays off unless set_app_insights turns it on). Off: page views are refused; kept figures stay. Needs the `deploy` scope and the developer role. `dry_run` available.",
    run: async (a, { client, signal }) => written(await client.analyticsSet({ params: { project: a.project, app: a.app }, body: { enabled: a.enabled }, dryRun: dry(a), signal }), (x) => (x.enabled ? `Web Analytics is on. Add ${x.scriptTag} to the app's pages.` : "Web Analytics is off.")),
  }),
];
