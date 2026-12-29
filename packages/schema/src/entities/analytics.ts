import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { idSchema } from "./common.ts";
import { insightsRanges } from "./insights.ts";

/**
 * Web Analytics (task 10.6): page views and visitors, without a cookie. A view is kept as a row for 2 days (so the day's figures can be worked out again),
 * hourly totals and daily figures for as long as the app exists. A visitor is a hash of a salt that changes every day, the app, the address and the user agent: the salt is
 * deleted after a day, and the address and the user agent are never stored. The intake takes at most `ratePerIpPerMinute` views from one address and
 * `ratePerAppPerMinute` for one app per minute; the rest are answered 429 and dropped.
 */
export const analyticsLimits = {
  keepRawDays: 2, ratePerIpPerMinute: 60, ratePerAppPerMinute: 3000, maxBodyBytes: 4096,
  maxPathLength: 200, maxReferrerLength: 2048, maxSearchLength: 500, maxUtmLength: 100,
  /** Past this many distinct values for an app in one UTC day, the rest count as `other`, so a scanner inventing paths fills this many rows and no more. */
  maxPathsPerDay: 500, maxReferrersPerDay: 200, maxUtmPerDay: 200,
  /** Past this many distinct mixes of path, referrer and UTM values for an app in one UTC day, a view with a new mix keeps its path and loses the rest: the daily figures have a row per mix, and the caps above do not bound how many mixes their values make. */
  maxCombinationsPerDay: 2000,
  maxTop: 50,
} as const;

/** How far back to read. `all` is everything kept: it starts at the first day with a view. */
export const analyticsRanges = [...insightsRanges, "all"] as const;
export const analyticsRangeSchema = z.enum(analyticsRanges);
export type AnalyticsRange = z.infer<typeof analyticsRangeSchema>;

/** What the script sends for one page view. The server keeps the path (no query), the referrer's host and the three UTM values of the query; the rest of it is dropped. */
export const analyticsViewSchema = z.object({
  path: z.string().min(1).max(analyticsLimits.maxPathLength),
  referrer: z.string().max(analyticsLimits.maxReferrerLength).optional(),
  search: z.string().max(analyticsLimits.maxSearchLength).optional(),
});
export type AnalyticsView = z.infer<typeof analyticsViewSchema>;

export const analyticsDevices = ["desktop", "mobile", "tablet"] as const;

const figures = {
  visitors: z.number().int().min(0).describe("Different visitors. A visitor is counted once a day; over several days the days' visitors add up (a visitor who comes back on another day counts again, because nothing links the days)."),
  pageViews: z.number().int().min(0),
  bounceRate: z.number().min(0).max(1).nullable().describe("The share of visitors who viewed one page only, in the day (or hour). Null with no visitors."),
};
export const analyticsFiguresSchema = z.object(figures).meta({ id: "AnalyticsFigures" });
export type AnalyticsFigures = z.infer<typeof analyticsFiguresSchema>;

export const analyticsPointSchema = z.object({ at: z.string().describe("The UTC day (YYYY-MM-DD), or the UTC hour (YYYY-MM-DDTHH:00Z) when the granularity is `hour`."), ...figures }).meta({ id: "AnalyticsPoint" });
export const analyticsTopSchema = z.object({
  value: z.string().nullable().describe("The path, referrer host, UTM value, country code (ISO 3166-1 alpha-2), device class, browser or operating system. Null: no referrer (direct) or a country that is not known."),
  ...figures,
}).meta({ id: "AnalyticsTop" });

/** The filters: each keeps only the views with that value, and applies to the totals, the series and every list. An empty `referrer` or `country` means none (direct, unknown). */
export const analyticsFilterKeys = ["page", "referrer", "utmSource", "utmMedium", "utmCampaign", "country", "device", "browser", "os"] as const;
export type AnalyticsFilterKey = (typeof analyticsFilterKeys)[number];
const filter = z.string().max(analyticsLimits.maxReferrerLength).optional();
export const analyticsQuerySchema = z.object({
  range: analyticsRangeSchema.default("7d").describe("How many days back, today included. `1d` is today, by hour; `all` is everything since the first view."),
  environment: z.string().min(1).max(100).optional().describe("`production` (the default), `preview`, `all`, or an environment id (environmentsList)."),
  limit: z.coerce.number().int().min(1).max(analyticsLimits.maxTop).default(10).describe("How many entries in each top list."),
  page: filter.describe("Only views of this path."),
  referrer: filter.describe("Only views that came from this referrer host (empty: direct)."),
  utmSource: filter.describe("Only views with this utm_source."),
  utmMedium: filter.describe("Only views with this utm_medium."),
  utmCampaign: filter.describe("Only views with this utm_campaign."),
  country: filter.describe("Only views from this country (two letters; empty: not known)."),
  device: filter.describe("Only `desktop`, `mobile` or `tablet`."),
  browser: filter.describe("Only this browser."),
  os: filter.describe("Only this operating system."),
});

const top = z.array(analyticsTopSchema).max(analyticsLimits.maxTop);
export const analyticsSchema = z.object({
  enabled: z.boolean().describe("Whether Web Analytics is on for the app. Off: nothing is collected."),
  scriptTag: z.string().describe("The tag to put in the app's HTML head (the same one as Speed Insights)."),
  range: analyticsRangeSchema,
  from: z.string().describe("The first UTC day counted."),
  to: z.string().describe("The last UTC day counted."),
  environment: z.string().describe("What was counted: `production`, `preview`, `all`, or an environment id."),
  granularity: z.enum(["hour", "day"]).describe("`hour` for the range `1d` without filters, otherwise `day`."),
  totals: analyticsFiguresSchema,
  series: z.array(analyticsPointSchema).describe("Oldest first. An hour or a day with no view is not there."),
  pages: top,
  referrers: top,
  utmSources: top,
  utmMediums: top,
  utmCampaigns: top,
  countries: top.describe("Countries come from the DB-IP Lite database (IP geolocation by DB-IP, CC BY 4.0, https://db-ip.com); show that credit wherever they are shown."),
  devices: top,
  browsers: top,
  systems: top.describe("Operating systems."),
}).meta({ id: "Analytics" });
export type Analytics = z.infer<typeof analyticsSchema>;

const analyticsProjectSchema = z.object({
  projectId: idSchema(idPrefixes.project), projectSlug: z.string(), projectName: z.string(), ...figures,
  apps: z.array(z.object({ appSlug: z.string(), appName: z.string(), ...figures })).describe("The project's apps with views in the range, busiest first."),
}).meta({ id: "AnalyticsProject" });

export const analyticsOverviewSchema = z.object({
  range: analyticsRangeSchema, from: z.string(), to: z.string(), environment: z.string(),
  totals: analyticsFiguresSchema.describe("Every project you can see, together."),
  series: z.array(analyticsPointSchema).describe("By day, oldest first."),
  enabledApps: z.number().int().min(0).describe("How many apps you can see have Web Analytics switched on."),
  projects: z.array(analyticsProjectSchema).max(50).describe("The projects with views, busiest first (at most 50)."),
}).meta({ id: "AnalyticsOverview" });
export type AnalyticsOverview = z.infer<typeof analyticsOverviewSchema>;

export const setAnalyticsInputSchema = z.object({ enabled: z.boolean() });
export const analyticsSwitchSchema = z.object({ enabled: z.boolean(), scriptTag: z.string() }).meta({ id: "AnalyticsSwitch" });
