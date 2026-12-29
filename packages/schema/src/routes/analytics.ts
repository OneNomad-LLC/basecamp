import { z } from "zod";
import { analyticsOverviewSchema, analyticsQuerySchema, analyticsRangeSchema, analyticsSchema, analyticsSwitchSchema, setAnalyticsInputSchema } from "../entities/analytics.ts";
import { access, defineRoute } from "./define.ts";
import { appParams } from "./apps.ts";

// Web Analytics (task 10.6). The intake that browsers talk to is not part of this contract: it is `/_basecamp/analytics/*` on the app's own addresses (see docs/guides/web-analytics.md).
const base = "/v1/projects/{project}/apps/{app}/analytics";

export const app = defineRoute({
  operationId: "analyticsApp",
  method: "GET",
  path: base,
  summary: "An app's Web Analytics: visitors, page views and bounce rate over the range, and the top pages, referrers, UTM values, countries, devices, browsers and operating systems, each of which can be a filter for all the rest. Hourly and daily figures are kept for as long as the app exists. No cookie, address or user agent is kept. A viewer may read.",
  access: access.authenticated,
  params: appParams,
  query: analyticsQuerySchema,
  response: analyticsSchema,
});

export const overview = defineRoute({
  operationId: "analyticsOverview",
  method: "GET",
  path: "/v1/analytics",
  summary: "The Web Analytics of every project you can see: visitors, page views and bounce rate for all of them by day, and for each project and each of its apps, busiest first.",
  access: access.authenticated,
  query: z.object({
    range: analyticsRangeSchema.default("7d").describe("How many days back, today included; `all` is everything since the first view."),
    environment: z.string().min(1).max(100).optional().describe("`production` (the default), `preview`, `all`, or an environment id."),
  }),
  response: analyticsOverviewSchema,
});

export const set = defineRoute({
  operationId: "analyticsSet",
  method: "PATCH",
  path: base,
  summary: "Turn Web Analytics on or off for an app. On: the server takes page views from the app's pages (the script tag is the one of Speed Insights, which can stay off). Off: page views are refused; what was kept stays. Needs the developer role and a token with the `deploy` scope.",
  access: access.scope("deploy"),
  params: appParams,
  body: setAnalyticsInputSchema,
  response: analyticsSwitchSchema,
  errors: ["conflict"],
});
