import { z } from "zod";
import { hostUsageSchema, projectUsageSchema, usageRangeSchema, usageSeriesSchema } from "../entities/usage.ts";
import { access, defineRoute } from "./define.ts";
import { appParams } from "./apps.ts";
import { projectParams } from "./projects.ts";

const range = usageRangeSchema.default("1h").describe("How far back: `1h` and `24h` by the minute, `7d` by the hour.");

export const app = defineRoute({
  operationId: "usageApp",
  method: "GET",
  path: "/v1/projects/{project}/apps/{app}/usage",
  summary: "An app's CPU, memory, network, block IO and disk over the last hour, day or 7 days: sampled every minute, kept by the minute for a day and by the hour for 7 days. Summed over the containers counted: production's by default, or `environment` (an environment id, or `all` for production, previews and kept older versions). A viewer may read.",
  access: access.authenticated,
  params: appParams,
  query: z.object({ range, environment: z.string().min(1).max(100).optional().describe("`production` (the default), `all`, or an environment id (environmentsList).") }),
  response: usageSeriesSchema,
});

export const project = defineRoute({
  operationId: "usageProject",
  method: "GET",
  path: "/v1/projects/{project}/usage",
  summary: "The newest production usage of every app in a project, one row each. A viewer may read.",
  access: access.authenticated,
  params: projectParams,
  response: projectUsageSchema,
});

export const host = defineRoute({
  operationId: "usageHost",
  method: "GET",
  path: "/v1/usage/host",
  summary: "The server's own CPU, memory and the free disk of the data directory over the last hour, day or 7 days. The owner only.",
  access: access.authenticated,
  params: z.object({}),
  query: z.object({ range }),
  response: hostUsageSchema,
});
