import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { idSchema } from "./common.ts";

/**
 * Speed Insights (task 9.3): what visitors' browsers measured. A raw sample is kept 2 days, only to work out each day's 75th percentile; the daily
 * figures (per app, environment, route, device and deployment) are kept 90 days. Nothing about the visitor is kept: no cookie, no address, no user agent.
 * The intake takes at most `ratePerMinute` reports per minute for one app; the rest are answered 429 and dropped.
 */
export const insightsLimits = { keepRawDays: 2, keepDailyDays: 90, ratePerMinute: 600, maxRouteLength: 200, maxBodyBytes: 2048, maxRoutesPerDay: 100 } as const;

export const insightsDevices = ["mobile", "desktop"] as const;
export const insightsDeviceSchema = z.enum(insightsDevices).describe("From the width of the browser window: under 768 pixels is `mobile`.");
export type InsightsDevice = z.infer<typeof insightsDeviceSchema>;

/** The longest a timing is believed to be (10 minutes, in milliseconds); a bigger number is a broken clock or a forged report. */
const MAX_MS = 600_000;
const ms = z.number().min(0).max(MAX_MS);

/** What the script sends, one report per page view. At least one measurement is needed; a field that is not a number in range makes the whole report invalid. */
export const insightsReportSchema = z.object({
  route: z.string().min(1).max(insightsLimits.maxRouteLength),
  device: insightsDeviceSchema,
  lcp: ms.optional(),
  inp: ms.optional(),
  cls: z.number().min(0).max(100).optional(),
  fcp: ms.optional(),
  ttfb: ms.optional(),
}).refine((r) => [r.lcp, r.inp, r.cls, r.fcp, r.ttfb].some((x) => x !== undefined), { message: "Send at least one of lcp, inp, cls, fcp, ttfb." });
export type InsightsReport = z.infer<typeof insightsReportSchema>;

export const insightsRanges = ["1d", "7d", "30d", "90d"] as const;
export const insightsRangeSchema = z.enum(insightsRanges);
export type InsightsRange = z.infer<typeof insightsRangeSchema>;
export const insightsRangeDays: Record<InsightsRange, number> = { "1d": 1, "7d": 7, "30d": 30, "90d": 90 };

export const ratingSchema = z.enum(["good", "needs-improvement", "poor"]);

const sampleCount = z.number().int().min(0);
const vital = z.number().min(0).nullable();

/** The 75th percentile of each vital and the Real Experience Score they give. Null where nothing was measured (INP needs an interaction). */
const figures = {
  samples: sampleCount.describe("Page views reported."),
  score: z.number().int().min(0).max(100).nullable().describe("The Real Experience Score, 0 to 100: 90 and up good, 50 to 89 needs improvement, below 50 poor. Null with no samples."),
  rating: ratingSchema.nullable(),
  lcp: vital.describe("Largest Contentful Paint, 75th percentile, milliseconds."),
  inp: vital.describe("Interaction to Next Paint, 75th percentile, milliseconds."),
  cls: vital.describe("Cumulative Layout Shift, 75th percentile, no unit."),
  fcp: vital.describe("First Contentful Paint, 75th percentile, milliseconds."),
  ttfb: vital.describe("Time to First Byte, 75th percentile, milliseconds."),
};

export const insightsFiguresSchema = z.object(figures).meta({ id: "InsightsFigures" });
export type InsightsFigures = z.infer<typeof insightsFiguresSchema>;

export const insightsDaySchema = z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("The UTC day, YYYY-MM-DD."), ...figures }).meta({ id: "InsightsDay" });
export const insightsRouteSchema = z.object({ route: z.string().describe("The path with numbers, ids and hashes replaced by `:id` and `:hash`; routes past the day's limit count as `other`."), ...figures }).meta({ id: "InsightsRoute" });
export const insightsDeploymentSchema = z.object({
  deploymentId: idSchema(idPrefixes.deployment).nullable().describe("The deployment that served the page when the report arrived. Null when the server could not tell."),
  ...figures,
}).meta({ id: "InsightsDeployment" });

export const insightsSchema = z.object({
  enabled: z.boolean().describe("Whether Speed Insights is on for the app. Off: nothing is collected and the app's addresses have no insights route."),
  scriptTag: z.string().describe("The tag to put in the app's HTML head. The React component in `@onenomad/insights` renders the same tag."),
  range: insightsRangeSchema,
  from: z.string().describe("The first UTC day counted."),
  to: z.string().describe("The last UTC day counted."),
  environment: z.string().describe("What was counted: `production`, `preview`, `all`, or an environment id."),
  device: z.enum(["all", ...insightsDevices]),
  totals: insightsFiguresSchema.describe("The whole range. The 75th percentile of a range is the mean of its days' 75th percentiles, weighted by their page views."),
  devices: z.object({ mobile: insightsFiguresSchema.nullable(), desktop: insightsFiguresSchema.nullable() }),
  days: z.array(insightsDaySchema).describe("Oldest first. A day with no report is not there."),
  routes: z.array(insightsRouteSchema).max(100).describe("The routes with the most page views, busiest first."),
  deployments: z.array(insightsDeploymentSchema).max(50).describe("The deployments with reports in the range, most recent day first. Compare two to see whether a deploy made a page slower."),
}).meta({ id: "Insights" });
export type Insights = z.infer<typeof insightsSchema>;

const insightsProjectSchema = z.object({
  projectId: idSchema(idPrefixes.project),
  projectSlug: z.string(),
  projectName: z.string(),
  ...figures,
  apps: z.array(z.object({ appSlug: z.string(), appName: z.string(), ...figures })).describe("The project's apps with page views in the range, busiest first."),
}).meta({ id: "InsightsProject" });

export const insightsOverviewSchema = z.object({
  range: insightsRangeSchema,
  from: z.string(),
  to: z.string(),
  environment: z.string(),
  device: z.enum(["all", ...insightsDevices]),
  totals: insightsFiguresSchema.describe("Every project you can see, together."),
  enabledApps: z.number().int().min(0).describe("How many apps you can see have Speed Insights switched on."),
  projects: z.array(insightsProjectSchema).max(50).describe("The projects with page views, busiest first (at most 50)."),
}).meta({ id: "InsightsOverview" });
export type InsightsOverview = z.infer<typeof insightsOverviewSchema>;

export const setInsightsInputSchema = z.object({ enabled: z.boolean() });
export const insightsSwitchSchema = z.object({ enabled: z.boolean(), scriptTag: z.string() }).meta({ id: "InsightsSwitch" });
