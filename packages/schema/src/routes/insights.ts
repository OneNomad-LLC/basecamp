import { z } from "zod";
import { insightsDevices, insightsOverviewSchema, insightsRangeSchema, insightsSchema, insightsSwitchSchema, setInsightsInputSchema } from "../entities/insights.ts";
import { access, defineRoute } from "./define.ts";
import { appParams } from "./apps.ts";

// Speed Insights (task 9.3). The intake that browsers talk to is not part of this contract: it is `/_basecamp/insights/*` on the app's own addresses (see docs/guides/speed-insights.md).
const base = "/v1/projects/{project}/apps/{app}/insights";

export const app = defineRoute({
  operationId: "insightsApp",
  method: "GET",
  path: base,
  summary: "An app's Speed Insights: the Real Experience Score and the 75th percentile of LCP, INP, CLS, FCP and TTFB from real visitors' browsers, for the range, by day, by route and by deployment, for mobile and desktop. Daily figures are kept 90 days. Nothing about the visitor is kept. A viewer may read.",
  access: access.authenticated,
  params: appParams,
  query: z.object({
    range: insightsRangeSchema.default("7d").describe("How many days back, today included."),
    environment: z.string().min(1).max(100).optional().describe("`production` (the default), `preview`, `all`, or an environment id (environmentsList)."),
    device: z.enum(["all", ...insightsDevices]).default("all").describe("`mobile`, `desktop`, or `all` (the default)."),
  }),
  response: insightsSchema,
});

export const overview = defineRoute({
  operationId: "insightsOverview",
  method: "GET",
  path: "/v1/insights",
  summary: "The Speed Insights of every project you can see: the Real Experience Score and the 75th percentile of each vital for all of them, and for each project and each of its apps, busiest first. Same range, environment and device as insightsApp.",
  access: access.authenticated,
  query: z.object({
    range: insightsRangeSchema.default("7d").describe("How many days back, today included."),
    environment: z.string().min(1).max(100).optional().describe("`production` (the default), `preview`, `all`, or an environment id."),
    device: z.enum(["all", ...insightsDevices]).default("all").describe("`mobile`, `desktop`, or `all` (the default)."),
  }),
  response: insightsOverviewSchema,
});

export const set = defineRoute({
  operationId: "insightsSet",
  method: "PATCH",
  path: base,
  summary: "Turn Speed Insights on or off for an app. On: Caddy sends `/_basecamp/insights/*` on every address of the app (its own, previews and custom domains) to the server, and the app adds the script tag. Off: the route is removed and reports are refused; what was kept stays until it expires. Needs the developer role and a token with the `deploy` scope.",
  access: access.scope("deploy"),
  params: appParams,
  body: setInsightsInputSchema,
  response: insightsSwitchSchema,
  errors: ["conflict"],
});
