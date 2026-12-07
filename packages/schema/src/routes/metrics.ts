import { z } from "zod";
import { metricsOverviewSchema, metricsRangeSchema, metricsSeriesSchema } from "../entities/metrics.ts";
import { access, defineRoute } from "./define.ts";
import { appParams } from "./apps.ts";

const range = metricsRangeSchema.default("1h").describe("How far back: `1h` and `6h` by the minute, `24h` and `7d` by the hour, `30d` by 6 hours.");
const environment = z.string().min(1).max(100).optional().describe("`production` (the default), `preview` (every preview environment), `all`, or an environment id (environmentsList).");

export const app = defineRoute({
  operationId: "metricsApp",
  method: "GET",
  path: "/v1/projects/{project}/apps/{app}/metrics",
  summary: "An app's requests as the proxy saw them: totals over time (requests, status 2xx to 5xx, bytes out, median, 95th and 99th percentile time to answer) and the busiest routes. Kept by the minute for 7 days and by the hour for 30. Nothing about the visitor is kept. A viewer may read.",
  access: access.authenticated,
  params: appParams,
  query: z.object({ range, environment }),
  response: metricsSeriesSchema,
});

export const overview = defineRoute({
  operationId: "metricsOverview",
  method: "GET",
  path: "/v1/metrics",
  summary: "Requests of every project you can see: all of them over time, and each project's totals and requests over time, busiest first. Same figures and keep as metricsApp.",
  access: access.authenticated,
  query: z.object({ range, environment }),
  response: metricsOverviewSchema,
});
