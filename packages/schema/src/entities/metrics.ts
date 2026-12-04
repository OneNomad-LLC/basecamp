import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { idSchema, timestamp } from "./common.ts";

/**
 * Request metrics (task 9.1): what the proxy saw. Totals are kept per minute for 7 days and per hour for 30 days. Nothing about the visitor is kept:
 * no address, no user agent, no query string.
 */
export const metricsLimits = { keepMinutesDays: 7, keepHourlyDays: 30 } as const;

/** How far back, and the width of one point: 1h and 6h by the minute, 24h and 7d by the hour, 30d by 6 hours. */
export const metricsRanges = ["1h", "6h", "24h", "7d", "30d"] as const;
export const metricsRangeSchema = z.enum(metricsRanges);
export type MetricsRange = z.infer<typeof metricsRangeSchema>;
export const metricsStepSeconds: Record<MetricsRange, number> = { "1h": 60, "6h": 60, "24h": 3600, "7d": 3600, "30d": 21600 };

const count = z.number().int().min(0);
const ms = z.number().min(0);

/** Requests and how they went, for a moment, a route or the whole range. Percentiles are of the time Caddy took to answer, in milliseconds, within about 12%. */
const figures = {
  requests: count,
  status2xx: count,
  status3xx: count,
  status4xx: count,
  status5xx: count,
  bytesOut: count.describe("Bytes of response bodies sent to visitors."),
  p50Ms: ms.nullable().describe("Median time to answer, milliseconds. Null with no requests."),
  p95Ms: ms.nullable(),
  p99Ms: ms.nullable(),
};

export const metricsPointSchema = z.object({
  time: timestamp, // the start of the minute, hour or 6 hours the point covers
  ...figures,
}).meta({ id: "MetricsPoint" });
export type MetricsPoint = z.infer<typeof metricsPointSchema>;

export const metricsTotalsSchema = z.object({
  ...figures,
  errorRate: z.number().min(0).max(1).describe("Share of requests answered 5xx, 0 to 1."),
}).meta({ id: "MetricsTotals" });
export type MetricsTotals = z.infer<typeof metricsTotalsSchema>;

export const metricsRouteSchema = z.object({
  route: z.string().describe("The path with numbers, ids and hashes replaced by `:id` and `:hash`, no query string, for example `/api/users/:id`. A route past the limit of distinct routes in a minute counts as `other`."),
  ...figures,
}).meta({ id: "MetricsRoute" });

export const metricsSeriesSchema = z.object({
  range: metricsRangeSchema,
  stepSeconds: z.number().int().describe("The width of one point."),
  from: timestamp,
  to: timestamp,
  environment: z.string().describe("What was counted: `production`, `preview` (every preview), `all`, or an environment id."),
  points: z.array(metricsPointSchema).describe("Oldest first. A step with no request is not there."),
  totals: metricsTotalsSchema,
  routes: z.array(metricsRouteSchema).max(100).describe("The 100 busiest routes in the range, busiest first."),
}).meta({ id: "MetricsSeries" });
export type MetricsSeries = z.infer<typeof metricsSeriesSchema>;

export const projectMetricsSchema = z.object({
  projectId: idSchema(idPrefixes.project),
  projectSlug: z.string(),
  projectName: z.string(),
  totals: metricsTotalsSchema,
  points: z.array(z.object({ time: timestamp, requests: count, status5xx: count })).describe("Requests and 5xx per step, oldest first."),
}).meta({ id: "ProjectMetrics" });

export const metricsOverviewSchema = z.object({
  range: metricsRangeSchema,
  stepSeconds: z.number().int(),
  from: timestamp,
  to: timestamp,
  environment: z.string(),
  points: z.array(metricsPointSchema).describe("Every project you can see, together."),
  totals: metricsTotalsSchema,
  projects: z.array(projectMetricsSchema).max(50).describe("The projects with requests, busiest first (at most 50)."),
}).meta({ id: "MetricsOverview" });
export type MetricsOverview = z.infer<typeof metricsOverviewSchema>;
