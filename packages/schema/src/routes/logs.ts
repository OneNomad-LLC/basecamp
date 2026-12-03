import { z } from "zod";
import { timestamp, timestampInput } from "../entities/common.ts";
import { deploymentStepNames } from "../entities/deployment.ts";
import { openEnum } from "../open-enum.ts";
import { access, defineRoute } from "./define.ts";
import { appParams } from "./apps.ts";
import { deploymentParams } from "./deployments.ts";

export const logLineSchema = z.object({
  timestamp,
  stream: openEnum(["stdout", "stderr", "system"]),
  line: z.string(),
  step: openEnum(deploymentStepNames).nullable().describe("The deployment step this line belongs to; null for a line that belongs to none (the running app's own output)."),
}).meta({ id: "LogLine" });
export type LogLine = z.infer<typeof logLineSchema>;

export const recentLogsQuery = z.object({
  tail: z.coerce.number().int().min(1).max(1000).default(200).describe("How many of the most recent lines."),
  since: timestampInput.optional().describe("Only lines from this moment on (UTC, ISO 8601), inclusive: the line at exactly that moment is sent again, so a client that resumes from its last line's timestamp drops the repeat."),
});
// Stream routes take no `tail`: they send recent lines first, then new ones as they arrive.
export const streamLogsQuery = z.object({ since: recentLogsQuery.shape.since });

export const recentLogsSchema = z.object({ lines: z.array(logLineSchema) }).meta({ id: "RecentLogs" });

// A stream route answers `text/event-stream`. Each `event: log` carries a logLineSchema as JSON `data`; the
// stream ends with one `event: end` and then closes. What `end.reason` means is stated per stream below.

/**
 * Ends a deployment's stream. Judge the outcome with `deploymentsGet`, not by this.
 *  finished   the deployment did not fail and was not cancelled: it went live, or went live and has since been superseded
 *  failed     the build, start, health check or traffic switch failed
 *  cancelled  it was cancelled before it went live
 */
export const deploymentStreamEndSchema = z.object({ reason: openEnum(["finished", "failed", "cancelled"]) });
/** Ends the running app's stream: `finished` when the container exits or the app is replaced. Read the app's deployments for why. */
export const runtimeStreamEndSchema = z.object({ reason: openEnum(["finished"]) });
export const deploymentsLogs = defineRoute({
  operationId: "deploymentsLogs",
  method: "GET",
  path: "/v1/deployments/{deployment}/logs",
  summary: "Recent build and deploy log lines for a deployment.",
  access: access.scope("logs:read"),
  params: deploymentParams,
  query: recentLogsQuery,
  response: recentLogsSchema,
});

export const deploymentsLogsStream = defineRoute({
  operationId: "deploymentsLogsStream",
  method: "GET",
  path: "/v1/deployments/{deployment}/logs/stream",
  summary: "Follow a deployment's log live (server-sent events).",
  access: access.scope("logs:read"),
  params: deploymentParams,
  query: streamLogsQuery,
  stream: { events: { log: logLineSchema, end: deploymentStreamEndSchema } },
});

export const appsLogs = defineRoute({
  operationId: "appsLogs",
  method: "GET",
  path: "/v1/projects/{project}/apps/{app}/logs",
  summary: "Recent log lines from the running app. Answers 409 (conflict) when nothing is running.",
  access: access.scope("logs:read"),
  params: appParams,
  query: recentLogsQuery,
  response: recentLogsSchema,
  errors: ["conflict"],
});

export const appsLogsStream = defineRoute({
  operationId: "appsLogsStream",
  method: "GET",
  path: "/v1/projects/{project}/apps/{app}/logs/stream",
  summary: "Follow the running app's log live (server-sent events). Answers 409 (conflict) when nothing is running.",
  access: access.scope("logs:read"),
  params: appParams,
  query: streamLogsQuery,
  stream: { events: { log: logLineSchema, end: runtimeStreamEndSchema } },
  errors: ["conflict"],
});
