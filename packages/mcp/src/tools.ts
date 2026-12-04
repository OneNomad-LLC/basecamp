import type { Deployment } from "@onenomad/schema/entities/deployment";
import { deploymentStatuses } from "@onenomad/schema/entities/deployment";
import { idSchema } from "@onenomad/schema/entities/common";
import { environmentKinds } from "@onenomad/schema/entities/environment";
import { flagLimits, flagRuleInputSchema, flagRolloutSchema, flagSlugSchema, flagVariantSchema } from "@onenomad/schema/entities/flag";
import { flagTypes } from "@onenomad/schema/flags/evaluate";
import { insightsDevices, insightsRanges, type InsightsFigures } from "@onenomad/schema/entities/insights";
import { metricsRanges, type MetricsTotals } from "@onenomad/schema/entities/metrics";
import { usageRanges } from "@onenomad/schema/entities/usage";
import { idPrefixes } from "@onenomad/schema/ids";
import { dryRunPlanSchema, type DryRunPlan } from "@onenomad/schema/routes/define";
import { routeList } from "@onenomad/schema/routes/registry";
import type { Client } from "@onenomad/sdk/client";
import { isNomadApiError, isNomadError } from "@onenomad/sdk/errors";
import { z } from "zod";

// The MCP tool set (F21). Each tool is one or two typed SDK calls: the contract in @onenomad/schema is the only definition of
// what the API does, so a tool adds a description written for an agent, an input shape and a short text summary, and nothing else.
// The remote endpoint (3.5) and `camp mcp` (3.6) both create an SDK client with the caller's credentials and register these.

type Op = keyof Client & string;
const routeOf = (op: Op) => routeList.find((r) => r.operationId === op)!;

/** What a tool answers: the structured result for programs and a short text for clients that only show text. */
interface Answer { data: unknown; text: string }

export interface ToolContext { client: Client; signal?: AbortSignal }

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  /** The API operations this tool calls. The first is the one that does the work (it decides read or write, and the output shape); later ones are lookups. */
  ops: readonly Op[];
  input: z.ZodObject;
  /** `dry_run` is added to the input of every tool whose first operation changes state. */
  changes: boolean;
  output: z.ZodType;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: false };
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<Answer>;
}

/** What `camp mcp` (local mode) adds: deploying a folder of this machine, which only a local process can read. */
export interface DeployFolderInput { project: string; app: string; path: string; preview_branch?: string; dry_run?: boolean }
export interface LocalMode {
  /** Pack and upload `input.path` and create the deployment (as `camp deploy` does); with `dry_run`, answer the plan and change nothing. */
  deployFolder(input: DeployFolderInput, ctx: ToolContext): Promise<Deployment | DryRunPlan>;
}
export interface McpOptions {
  /** The server name sent to MCP clients. Default `basecamp`. */
  name?: string;
  version?: string;
  /** Present only in local mode: adds the `deploy_folder` tool. The remote endpoint never passes it. */
  local?: LocalMode;
}

const project = z.string().min(1).describe("Project slug or id.");
const app = z.string().min(1).describe("App slug or id, within the project.");
const storageApp = z.string().min(1).describe("The app: its id (`app_...`), or its slug together with `project`.");
const appProject = project.optional().describe("The app's project (slug or id). Needed when `app` is a slug; not when it is an id.");
const connectionEnvironments = z.array(z.enum(["production", "preview"])).min(1).optional().describe("Which environments of the app get the variables. Default both.");
const connectionSensitive = z.boolean().optional().describe("Whether the values are secrets. Default true.");
const deploymentId = idSchema(idPrefixes.deployment).describe("Deployment id (starts with `dpl_`), from list_deployments.");
const environmentKind = z.enum(environmentKinds).describe("`production`, or `preview` (the variables every preview of the app uses).");
const limit = z.number().int().min(1).max(100).optional().describe("How many items, 1 to 100. Default 50.");
const cursor = z.string().optional().describe("The previous page's `nextCursor`; leave out for the first page.");
const dryRunInput = z.boolean().optional().describe("Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.");
const cronJobId = idSchema(idPrefixes.cronJob).describe("Cron job id (starts with `crn_`), from list_cron_jobs.");
const cronFields = {
  schedule: z.string().min(1).describe("Five fields, `minute hour day-of-month month day-of-week`, for example `*/15 * * * *`; also @hourly @daily @weekly @monthly @yearly."),
  time_zone: z.string().optional().describe("An IANA time zone such as Europe/London. Default UTC."),
  path: z.string().min(1).describe("The path called with GET, starting with /, for example /api/cron/cleanup."),
  enabled: z.boolean().optional().describe("Default true."),
  timeout_seconds: z.number().int().min(1).max(300).optional().describe("How long a call may take. Default 60."),
};
const flagRef = z.string().min(1).describe("The flag's slug or id (`flg_...`).");
const flagEnvironment = z.enum(environmentKinds).describe("`production` or `preview`: a flag has its own settings in each.");
const logTail = z.number().int().min(1).max(1000).optional().describe("How many of the most recent lines. Default 200.");

const writeOutput = (result: z.ZodType) => z.object({
  dryRun: z.boolean().describe("True when nothing was changed: `plan` says what would be."),
  plan: dryRunPlanSchema.nullable().describe("What would happen, with `dry_run`; null otherwise."),
  result: result.nullable().describe("What the API answered; null with `dry_run`."),
});

function tool<I extends z.ZodObject>(d: {
  name: string;
  title: string;
  description: string;
  ops: readonly [Op, ...Op[]];
  input: I;
  /** Removes or replaces something: says so to the client, and its description tells the agent to dry-run first. */
  destructive?: boolean;
  /** Repeating the same call leaves the same state. Reads are always idempotent. */
  idempotent?: boolean;
  /** A POST that only reads (evaluating flags): no `dry_run`, annotated read-only. */
  reads?: boolean;
  /** Replaces the route's response schema in the output (for a tool that reshapes it). */
  output?: z.ZodType;
  run(args: z.infer<I> & { dry_run?: boolean }, ctx: ToolContext): Promise<Answer>;
}): ToolDef {
  const route = routeOf(d.ops[0]);
  const changes = route.stateChanging && !d.reads;
  return {
    name: d.name, title: d.title, description: d.description, ops: d.ops, changes,
    input: changes ? d.input.extend({ dry_run: dryRunInput }) : d.input,
    output: changes ? writeOutput(d.output ?? route.response) : (d.output ?? route.response),
    annotations: { readOnlyHint: !changes, destructiveHint: changes && !!d.destructive, idempotentHint: !changes || !!d.idempotent, openWorldHint: false },
    run: (args, ctx) => d.run(args as z.infer<I> & { dry_run?: boolean }, ctx),
  };
}

const planText = (p: DryRunPlan) =>
  [`Dry run: nothing was changed. ${p.summary}`, ...p.wouldDo.map((a) => `- would ${a.action}: ${a.target}`), ...p.warnings.map((w) => `Warning: ${w}`)].join("\n");

/** A write's answer: the plan for a dry run, else the result with its own summary. */
function written<T>(res: DryRunPlan | T, text: (r: T) => string, data: (r: T) => unknown = (r) => r): Answer {
  if (typeof res === "object" && res !== null && (res as { dryRun?: unknown }).dryRun === true) {
    return { data: { dryRun: true, plan: res, result: null }, text: planText(res as DryRunPlan) };
  }
  return { data: { dryRun: false, plan: null, result: data(res as T) }, text: text(res as T) };
}

const read = (data: unknown, text: string): Answer => ({ data, text });
const dry = (a: { dry_run?: boolean }) => a.dry_run === true;
const totalsText = (t: MetricsTotals): string =>
  `${t.requests} requests (${t.status2xx} 2xx, ${t.status3xx} 3xx, ${t.status4xx} 4xx, ${t.status5xx} 5xx), ${t.bytesOut} bytes sent, answered in ${t.p50Ms ?? "-"} ms median, ${t.p95Ms ?? "-"} ms 95th, ${t.p99Ms ?? "-"} ms 99th`;
const insightsText = (f: InsightsFigures): string => `${f.samples} page views, Real Experience Score ${f.score ?? "-"} (${f.rating ?? "-"}): LCP ${f.lcp ?? "-"} ms, INP ${f.inp ?? "-"} ms, CLS ${f.cls ?? "-"}, FCP ${f.fcp ?? "-"} ms, TTFB ${f.ttfb ?? "-"} ms (75th percentile)`;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const more = (p: { nextCursor: string | null }) => (p.nextCursor ? ` More: pass cursor "${p.nextCursor}".` : "");

function describeDeployment(d: Deployment): string {
  const head = `Deployment ${d.id} is ${d.status} (${d.environmentKind}${d.url ? `, ${d.url}` : ""}).`;
  if (!d.failure) return head;
  const f = d.failure;
  const parts = [`${head} It failed at step ${f.step} (${f.kind}): ${f.reason}`, `Next: ${f.nextAction}`];
  if (f.command) parts.push(`Run: ${f.command}`);
  if (f.logsHidden) parts.push("Log lines are hidden: this token lacks the logs:read scope.");
  return parts.join("\n");
}

const logText = (lines: { timestamp: string; stream: string; step: string | null; line: string }[]) =>
  lines.length === 0 ? "No log lines." : lines.slice(-100).map((l) => `${l.timestamp} ${l.step ? `[${l.step}] ` : ""}${l.line}`).join("\n");

const buildSettings = z.object({
  builder: z.enum(["auto", "dockerfile"]).optional(),
  root_directory: z.string().optional().describe("Folder to build, relative to the source root; `.` for the top."),
  install_command: z.string().nullable().optional().describe("null uses what the builder detected."),
  build_command: z.string().nullable().optional(),
  start_command: z.string().nullable().optional(),
  build_memory_limit_mb: z.number().int().nullable().optional(),
  build_timeout_minutes: z.number().int().nullable().optional(),
}).describe("Build settings. Fields left out are kept.");

const dropUndefined = <T extends Record<string, unknown>>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
const camelBuildSettings = (b: z.infer<typeof buildSettings>) => dropUndefined({
  builder: b.builder, rootDirectory: b.root_directory, installCommand: b.install_command, buildCommand: b.build_command,
  startCommand: b.start_command, buildMemoryLimitMb: b.build_memory_limit_mb, buildTimeoutMinutes: b.build_timeout_minutes,
});

/** Every tool, in the order a client lists them. Pass `{ local }` to add `deploy_folder`. */
export function createTools(opts: McpOptions = {}): ToolDef[] {
  const tools: ToolDef[] = [
    // ---- Status
    tool({
      name: "whoami", title: "Who am I", ops: ["authMe"], input: z.object({}),
      description: "Show who these credentials act as: the user, the organisation, and the token's scopes (`token` is null for a full browser session). Needs no scope. Call it first to learn which tools will be refused (`missing_scope`).",
      run: async (_a, { client, signal }) => {
        const me = await client.authMe({ signal });
        return read(me, `${me.user.email} in ${me.organisation.name}. Scopes: ${me.token ? me.token.scopes.join(", ") || "none" : "all (browser session)"}.`);
      },
    }),
    tool({
      name: "list_projects", title: "List projects", ops: ["projectsList"], input: z.object({ limit, cursor }),
      description: "List the projects you can reach, each with its apps (slug, name, url, and the status of the newest deployment: live, building, failed, or null if never deployed). One call gives an overview of everything. Returns `{ items, nextCursor }`.",
      run: async (a, { client, signal }) => {
        const p = await client.projectsList({ query: { limit: a.limit, cursor: a.cursor }, signal });
        const rows = p.items.map((pr) => `${pr.slug}: ${pr.apps.map((x) => `${x.slug} (${x.latestDeploymentStatus ?? "never deployed"})`).join(", ") || "no apps"}`);
        return read(p, `${plural(p.items.length, "project")}.${rows.length ? `\n${rows.join("\n")}` : ""}${more(p)}`);
      },
    }),
    tool({
      name: "list_apps", title: "List apps", ops: ["appsList"], input: z.object({ project, limit, cursor }),
      description: "List the apps in a project with their settings, source and live url (null when nothing is live). Returns `{ items, nextCursor }`.",
      run: async (a, { client, signal }) => {
        const p = await client.appsList({ params: { project: a.project }, query: { limit: a.limit, cursor: a.cursor }, signal });
        return read(p, `${plural(p.items.length, "app")} in ${a.project}: ${p.items.map((x) => `${x.slug} (${x.url ?? "not live"})`).join(", ") || "none"}.${more(p)}`);
      },
    }),
    tool({
      name: "get_app", title: "Get an app", ops: ["appsGet"], input: z.object({ project, app }),
      description: "Get one app: its live url (null when nothing is live), source (an upload, or a GitHub repository and branch), port, health check path, cpu and memory limits, build settings and whether previews from forks are on.",
      run: async (a, { client, signal }) => {
        const x = await client.appsGet({ params: { project: a.project, app: a.app }, signal });
        const source = x.source.type === "github" ? `GitHub ${x.source.repo}@${x.source.branch}` : "uploaded folder";
        return read(x, `${x.name} (${x.slug}): ${x.url ?? "not live"}. Source: ${source}. Port ${x.port}, health ${x.healthCheckPath}, ${x.cpuLimit} cpu, ${x.memoryLimitMb} MB.`);
      },
    }),
    tool({
      name: "list_deployments", title: "List deployments", ops: ["deploymentsList"],
      input: z.object({
        project, app, limit, cursor,
        status: z.enum(deploymentStatuses).optional().describe("Only deployments in this status, for example `failed` or `live`."),
        environment: z.enum(environmentKinds).optional().describe("Only production deployments, or only previews."),
      }),
      description: "List an app's deployments, newest first, each with status, environment, url and steps. A failed one has `failure`. Filter by `status` or `environment`. Returns `{ items, nextCursor }`; use get_deployment for one in full.",
      run: async (a, { client, signal }) => {
        const p = await client.deploymentsList({ params: { project: a.project, app: a.app }, query: { limit: a.limit, cursor: a.cursor, status: a.status, environment: a.environment }, signal });
        return read(p, `${plural(p.items.length, "deployment")}.${p.items.length ? `\n${p.items.map((d) => `${d.id} ${d.status} ${d.environmentKind} ${d.createdAt}`).join("\n")}` : ""}${more(p)}`);
      },
    }),
    tool({
      name: "get_deployment", title: "Get a deployment", ops: ["deploymentsGet"], input: z.object({ deployment_id: deploymentId }),
      description: "Get one deployment: status, the four steps (build, start_container, health_check, switch_traffic) with their status, and, when it failed, `failure` with the failing step, a stable `kind`, the `reason`, the `nextAction`, one fixing `command` when there is one, and the last log lines. Read `failure` to diagnose a failed deploy before changing anything.",
      run: async (a, { client, signal }) => {
        const d = await client.deploymentsGet({ params: { deployment: a.deployment_id }, signal });
        return read(d, describeDeployment(d));
      },
    }),
    tool({
      name: "list_environments", title: "List environments", ops: ["environmentsList"], input: z.object({ project, app }),
      description: "List an app's environments: production, then one preview per deployed branch, each with its address while live and its live deployment. The `id` of a preview is what remove_preview needs.",
      run: async (a, { client, signal }) => {
        const l = await client.environmentsList({ params: { project: a.project, app: a.app }, signal });
        return read(l, `${plural(l.items.length, "environment")}: ${l.items.map((e) => `${e.kind === "production" ? "production" : `preview ${e.branch}`} (${e.id}, ${e.url ?? "not live"})`).join("; ")}.`);
      },
    }),

    // ---- Deploy
    tool({
      name: "redeploy", title: "Redeploy", ops: ["deploymentsCreate", "deploymentsList"],
      input: z.object({
        project, app,
        deployment_id: deploymentId.optional().describe("An earlier deployment whose source is still kept. Default: the app's newest deployment."),
        preview_branch: z.string().min(1).optional().describe("Deploy to this branch's preview environment instead of production."),
      }),
      description: "Build and deploy again from the source of an earlier deployment of this app (its newest by default), with the app's settings and variables as they are now. Use it after update_app or set_env_vars, which only take effect on the next deploy. Returns at once with status `queued`; poll get_deployment, then read get_build_logs if it fails. A source that is no longer kept answers `conflict` (reason `source_removed`).",
      run: async (a, { client, signal }) => {
        let from = a.deployment_id;
        if (!from) {
          const newest = (await client.deploymentsList({ params: { project: a.project, app: a.app }, query: { limit: 1 }, signal })).items[0];
          if (!newest) return read({ dryRun: false, plan: null, result: null }, "This app has no deployment to redeploy from.");
          from = newest.id;
        }
        const res = await client.deploymentsCreate({ params: { project: a.project, app: a.app }, body: { fromDeploymentId: from, ...(a.preview_branch && { preview: { branch: a.preview_branch } }) }, dryRun: dry(a), signal });
        return written(res, (d) => `Queued ${describeDeployment(d)}`);
      },
    }),
    tool({
      name: "sync_from_git", title: "Deploy the latest commit from GitHub", ops: ["appsSync"], input: z.object({ project, app, force: z.boolean().optional().describe("Deploy even when the latest commit is already live.") }),
      description: "For an app whose source is a GitHub repository: deploy the latest commit of its production branch. Answers `conflict` (reason `already_live`) when that commit is already live, unless `force` is true. Returns at once with status `queued`; poll get_deployment.",
      run: async (a, { client, signal }) => written(await client.appsSync({ params: { project: a.project, app: a.app }, body: { force: a.force }, dryRun: dry(a), signal }), (d) => `Queued ${describeDeployment(d)}`),
    }),
    tool({
      name: "cancel_deployment", title: "Cancel a deployment", ops: ["deploymentsCancel"], destructive: true, idempotent: true, input: z.object({ deployment_id: deploymentId }),
      description: "Cancel a deployment that is still queued, building or starting. Traffic stays on the current version; the cancelled build is discarded. Call with `dry_run: true` first. One that is already live or finished answers `conflict`.",
      run: async (a, { client, signal }) => written(await client.deploymentsCancel({ params: { deployment: a.deployment_id }, dryRun: dry(a), signal }), (d) => `Cancelled. ${describeDeployment(d)}`),
    }),
    tool({
      name: "rollback", title: "Roll back an app", ops: ["appsRollback"], destructive: true, input: z.object({ project, app, deployment_id: deploymentId.optional().describe("The deployment to make live again. Default: the one that was live before the current one.") }),
      description: "Make an earlier deployment live again without rebuilding: the current version stops serving. Needs the `rollback` scope. Call with `dry_run: true` first: the plan names the version that would go live and the one that would stop. A target whose image is gone answers `rollback_target_unusable`. The result has a `note` when the app's saved settings differ from the ones that version runs with.",
      run: async (a, { client, signal }) => written(await client.appsRollback({ params: { project: a.project, app: a.app }, body: { deploymentId: a.deployment_id }, dryRun: dry(a), signal }), (d) => `Rolled back. ${describeDeployment(d)}${d.note ? `\n${d.note}` : ""}`),
    }),

    // ---- Logs
    tool({
      name: "get_build_logs", title: "Get a deployment's log", ops: ["deploymentsLogs"],
      input: z.object({
        deployment_id: deploymentId, tail: logTail,
        step: z.enum(["build", "start_container", "health_check", "switch_traffic"]).optional().describe("Keep only the lines of this step. Applied after `tail`, so raise `tail` for an older step."),
      }),
      description: "Recent build and deploy log lines of a deployment (the most recent `tail`, default 200, at most 1000), optionally only one step. Needs the `logs:read` scope. Returns `{ lines: [{ timestamp, stream, line, step }] }`. Use it after get_deployment shows a failure.",
      run: async (a, { client, signal }) => {
        const r = await client.deploymentsLogs({ params: { deployment: a.deployment_id }, query: { tail: a.tail }, signal });
        const lines = a.step ? r.lines.filter((l) => l.step === a.step) : r.lines;
        return read({ lines }, logText(lines));
      },
    }),
    tool({
      name: "get_app_logs", title: "Get the running app's log", ops: ["appsLogs"],
      input: z.object({ project, app, tail: logTail, since: z.string().optional().describe("Only lines from this moment on (UTC, ISO 8601), inclusive.") }),
      description: "Recent log lines from the running app's container (the most recent `tail`, default 200, at most 1000), optionally from `since`. Needs the `logs:read` scope. Answers `conflict` when nothing is running. Returns `{ lines: [{ timestamp, stream, line }] }`.",
      run: async (a, { client, signal }) => {
        const r = await client.appsLogs({ params: { project: a.project, app: a.app }, query: { tail: a.tail, since: a.since }, signal });
        return read(r, logText(r.lines));
      },
    }),

    tool({
      name: "get_app_usage", title: "Get an app's CPU, memory, network and disk", ops: ["usageApp"],
      input: z.object({
        project, app,
        range: z.enum(usageRanges).default("1h").describe("How far back: `1h` or `24h` by the minute, `7d` by the hour."),
        environment: z.string().min(1).optional().describe("`production` (the default), `all` (previews and kept older versions too) or an environment id from list_environments."),
      }),
      description: "An app's usage, sampled every minute: CPU percent (100 is one core), memory in use against its limit, network bytes in and out per minute, block IO and disk, summed over the containers counted. Returns `{ points, latest, peak, resolution, ... }`; `latest` is null when nothing was sampled (the app is not running). Kept by the minute for a day and by the hour for 7 days.",
      run: async (a, { client, signal }) => {
        const u = await client.usageApp({ params: { project: a.project, app: a.app }, query: { range: a.range, ...(a.environment ? { environment: a.environment } : {}) }, signal });
        const l = u.latest;
        return read(u, l && u.peak
          ? `Over ${a.range} (${plural(u.points.length, u.resolution === "hour" ? "hourly sample" : "minute sample")}): now CPU ${l.cpuPercent}%, memory ${l.memoryBytes} of ${l.memoryLimitBytes} bytes, network ${l.networkRxBytes} in and ${l.networkTxBytes} out bytes per ${u.resolution === "hour" ? "hour-average minute" : "minute"}, disk ${l.diskBytes ?? "not measured yet"} bytes. Peak CPU ${u.peak.cpuPercent}%, memory ${u.peak.memoryBytes} bytes.`
          : `No usage in the last ${a.range}: no sampled container is running.`);
      },
    }),

    tool({
      name: "get_app_metrics", title: "Get an app's requests, errors and response times", ops: ["metricsApp"],
      input: z.object({
        project, app,
        range: z.enum(metricsRanges).default("1h").describe("How far back: `1h` and `6h` by the minute, `24h` and `7d` by the hour, `30d` by 6 hours."),
        environment: z.string().min(1).optional().describe("`production` (the default), `preview` (every preview), `all`, or an environment id from list_environments."),
      }),
      description: "An app's requests as the proxy saw them: how many, by status (2xx to 5xx), bytes sent, and how long the answers took (median, 95th and 99th percentile, milliseconds), over time and for the busiest routes (paths with ids and numbers replaced by `:id`). Use it to see that a deploy broke a route or made one slow: compare the range before and after. Returns `{ points, totals, routes, ... }`. Kept by the minute for 7 days and by the hour for 30. Nothing about the visitors is kept.",
      run: async (a, { client, signal }) => {
        const m = await client.metricsApp({ params: { project: a.project, app: a.app }, query: { range: a.range, ...(a.environment ? { environment: a.environment } : {}) }, signal });
        const top = m.routes.slice(0, 5).map((r) => `${r.route} ${r.requests} requests, ${r.status5xx} 5xx, 95th ${r.p95Ms ?? "-"} ms`).join("; ");
        return read(m, m.totals.requests ? `Over ${a.range} (${m.environment}): ${totalsText(m.totals)}.${top ? ` Busiest routes: ${top}.` : ""}` : `No requests in the last ${a.range} (${m.environment}).`);
      },
    }),

    tool({
      name: "get_account_metrics", title: "Get requests and errors of every project", ops: ["metricsOverview"],
      input: z.object({
        range: z.enum(metricsRanges).default("1h").describe("How far back: `1h` and `6h` by the minute, `24h` and `7d` by the hour, `30d` by 6 hours."),
        environment: z.string().min(1).optional().describe("`production` (the default), `preview`, `all`, or an environment id."),
      }),
      description: "Requests of every project the token can see: the totals over time, and each project's requests, 5xx and 95th percentile time to answer, busiest first. Returns `{ points, totals, projects, ... }`.",
      run: async (a, { client, signal }) => {
        const o = await client.metricsOverview({ query: { range: a.range, ...(a.environment ? { environment: a.environment } : {}) }, signal });
        const rows = o.projects.slice(0, 10).map((p) => `${p.projectSlug}: ${p.totals.requests} requests, ${p.totals.status5xx} 5xx`).join("; ");
        return read(o, o.totals.requests ? `Over ${a.range} (${o.environment}): ${totalsText(o.totals)}. By project: ${rows}.` : `No requests in the last ${a.range} (${o.environment}).`);
      },
    }),

    tool({
      name: "get_app_insights", title: "Get an app's Speed Insights", ops: ["insightsApp"],
      input: z.object({
        project, app,
        range: z.enum(insightsRanges).default("7d").describe("How many days back, today included."),
        environment: z.string().min(1).optional().describe("`production` (the default), `preview`, `all`, or an environment id from list_environments."),
        device: z.enum(["all", ...insightsDevices]).default("all"),
      }),
      description: "Page speed as real visitors' browsers measured it: the 75th percentile of LCP, INP, CLS, FCP and TTFB and the Real Experience Score (0 to 100: 90 and up good, 50 to 89 needs improvement, below 50 poor), for the range, by day, by route (paths with ids replaced by `:id`), by device and by deployment. Use it to see that a deploy made a page slower: compare `deployments` or `days`. `enabled: false` means the app's switch is off (turn it on with set_app_insights). Nothing about the visitors is kept. Returns `{ totals, devices, days, routes, deployments, ... }`.",
      run: async (a, { client, signal }) => {
        const i = await client.insightsApp({ params: { project: a.project, app: a.app }, query: { range: a.range, device: a.device, ...(a.environment ? { environment: a.environment } : {}) }, signal });
        if (!i.enabled) return read(i, `Speed Insights is off for this app. Turn it on with set_app_insights, then the app's pages need ${i.scriptTag}.`);
        const worst = i.routes.filter((r) => r.score !== null).sort((x, y) => x.score! - y.score!).slice(0, 3).map((r) => `${r.route} score ${r.score} (${r.samples} views)`).join("; ");
        return read(i, i.totals.samples ? `Over ${i.range} (${i.environment}, ${i.device}): ${insightsText(i.totals)}.${worst ? ` Slowest routes: ${worst}.` : ""}` : `No page views reported in the last ${i.range} (${i.environment}). The pages need ${i.scriptTag}.`);
      },
    }),

    // ---- Settings
    tool({
      name: "get_account_insights", title: "Get Speed Insights of every project", ops: ["insightsOverview"],
      input: z.object({
        range: z.enum(insightsRanges).default("7d").describe("How many days back, today included."),
        environment: z.string().min(1).optional().describe("`production` (the default), `preview`, `all`, or an environment id."),
        device: z.enum(["all", ...insightsDevices]).default("all"),
      }),
      description: "Page speed of every project the token can see: the Real Experience Score and the 75th percentile of LCP, INP, CLS, FCP and TTFB for all of them, and for each project and its apps, busiest first. Returns `{ totals, projects, enabledApps, ... }`.",
      run: async (a, { client, signal }) => {
        const o = await client.insightsOverview({ query: { range: a.range, device: a.device, ...(a.environment ? { environment: a.environment } : {}) }, signal });
        const rows = o.projects.slice(0, 10).map((p) => `${p.projectSlug}: ${p.samples} page views, score ${p.score ?? "-"}`).join("; ");
        return read(o, o.totals.samples ? `Over ${a.range} (${o.environment}, ${o.device}): ${insightsText(o.totals)}. By project: ${rows}.` : `No page views reported in the last ${a.range} (${o.environment}). ${o.enabledApps} app(s) have Speed Insights on.`);
      },
    }),

    tool({
      name: "set_app_insights", title: "Turn Speed Insights on or off for an app", ops: ["insightsSet"], idempotent: true,
      input: z.object({ project, app, enabled: z.boolean().describe("true to turn it on, false to turn it off.") }),
      description: "Turn Speed Insights on or off for an app. On: every address of the app (its own, previews, custom domains) sends `/_basecamp/insights/*` to the server, and nothing is collected until the app's pages carry the script tag the answer gives (or the SpeedInsights component of @onenomad/insights). Off: the route is removed and reports are refused; kept figures stay until they expire. Needs the `deploy` scope and the developer role.",
      run: async (a, { client, signal }) => written(await client.insightsSet({ params: { project: a.project, app: a.app }, body: { enabled: a.enabled }, dryRun: dry(a), signal }), (x) => (x.enabled ? `Speed Insights is on. Add ${x.scriptTag} to the app's pages.` : "Speed Insights is off.")),
    }),
    tool({
      name: "update_app", title: "Change an app's settings", ops: ["appsUpdate"], idempotent: true,
      input: z.object({
        project, app,
        name: z.string().min(1).max(100).optional(),
        port: z.number().int().min(1).max(65535).optional().describe("The port the app listens on."),
        health_check_path: z.string().optional().describe("Path that answers 200 when the app is healthy, starting with /."),
        cpu_limit: z.number().min(0.01).max(256).optional().describe("CPU cores."),
        memory_limit_mb: z.number().int().min(64).optional(),
        previews_from_forks: z.boolean().optional().describe("Whether a pull request from a fork gets a preview. A fork's code is built with the preview variables, so this needs a project admin."),
        build_settings: buildSettings.optional(),
      }),
      description: "Change an app's name, port, health check path, cpu and memory limits, build settings, or whether previews are built from forks. Fields left out are kept. Port, health path, limits and build settings only reach the running app with the next deploy: call redeploy afterwards (the answer's `appliesOnNextDeploy` says so). Needs the `deploy` scope.",
      run: async (a, { client, signal }) => {
        const body = dropUndefined({
          name: a.name, port: a.port, healthCheckPath: a.health_check_path, cpuLimit: a.cpu_limit, memoryLimitMb: a.memory_limit_mb,
          previewsFromForks: a.previews_from_forks, buildSettings: a.build_settings && camelBuildSettings(a.build_settings),
        });
        return written(await client.appsUpdate({ params: { project: a.project, app: a.app }, body, dryRun: dry(a), signal }), (x) => `Updated ${x.slug}.${x.note ? ` ${x.note}` : ""}`);
      },
    }),
    tool({
      name: "create_project", title: "Create a project", ops: ["projectsCreate"], input: z.object({ name: z.string().min(1).max(100), slug: z.string().optional().describe("Lowercase letters, digits and dashes. Derived from the name when left out; it cannot change later.") }),
      description: "Create a project, the folder that groups apps. Needs the `deploy` scope, and a token limited to certain projects cannot create one. A taken slug answers `conflict`.",
      run: async (a, { client, signal }) => written(await client.projectsCreate({ body: dropUndefined({ name: a.name, slug: a.slug }), dryRun: dry(a), signal }), (p) => `Created project ${p.slug} (${p.id}).`),
    }),
    tool({
      name: "create_app", title: "Create an app", ops: ["appsCreate"],
      input: z.object({
        project, name: z.string().min(1).max(100).describe("The app's name; its slug is derived from it and cannot change."),
        port: z.number().int().min(1).max(65535).optional(), health_check_path: z.string().optional(),
        cpu_limit: z.number().min(0.01).max(256).optional(), memory_limit_mb: z.number().int().min(64).optional(),
      }),
      description: "Create an app that takes uploaded folders. It has nothing deployed yet: its first deploy comes from a folder (deploy_folder, in local mode) or a CLI `camp deploy`. To create an app from a GitHub repository use `camp apps import`. Needs the `deploy` scope. A taken name answers `conflict`.",
      run: async (a, { client, signal }) => written(await client.appsCreate({
        params: { project: a.project },
        body: dropUndefined({ name: a.name, port: a.port, healthCheckPath: a.health_check_path, cpuLimit: a.cpu_limit, memoryLimitMb: a.memory_limit_mb }),
        dryRun: dry(a), signal,
      }), (x) => `Created app ${x.slug} (${x.id}) in ${a.project}.`),
    }),

    // ---- Environment variables
    tool({
      name: "list_env_vars", title: "List environment variables", ops: ["envList"], input: z.object({ project, app, environment: environmentKind }),
      description: "List an app's variables for production or for previews, by name. A plain variable's value is shown; a secret's `value` is null unless the caller is an owner, a project admin, or holds `secrets:read`. The text summary never contains a value. Needs the developer role.",
      run: async (a, { client, signal }) => {
        const l = await client.envList({ params: { project: a.project, app: a.app, kind: a.environment }, signal });
        return read(l, `${plural(l.items.length, "variable")} for ${a.environment}${l.items.length ? `: ${l.items.map((v) => `${v.key}${v.secret ? " (secret)" : ""}`).join(", ")}` : ""}.`);
      },
    }),
    tool({
      name: "set_env_vars", title: "Set environment variables", ops: ["envSetMany"], idempotent: true,
      input: z.object({
        project, app, environment: environmentKind,
        variables: z.array(z.object({
          key: z.string().min(1).describe("Letters, digits and underscores; not starting with a digit. `PORT` is reserved."),
          value: z.string(),
          secret: z.boolean().optional().describe("Encrypt it and hide its value from most readers. Leave out to keep what it is now (a new variable is plain)."),
        })).min(1).max(500).describe("One or many variables; all are set or none."),
      }),
      description: "Create or replace one or several variables, all or none. Variables not listed are kept. Mark credentials `secret: true`. The answer does not echo values. Takes effect on the next deploy, not on the running app: call redeploy afterwards. Needs the `deploy` scope; changing an existing secret needs a project admin, the owner, or `secrets:read`.",
      run: async (a, { client, signal }) => {
        const res = await client.envSetMany({ params: { project: a.project, app: a.app, kind: a.environment }, body: { variables: a.variables.map((v) => dropUndefined({ key: v.key, value: v.value, secret: v.secret })) }, dryRun: dry(a), signal });
        return written(res, (r) => `Set ${plural(a.variables.length, "variable")} for ${a.environment}: ${a.variables.map((v) => v.key).join(", ")}. ${r.note}`, (r) => ({ ...r, items: r.items.map((v) => ({ ...v, value: null })) }));
      },
    }),
    tool({
      name: "delete_env_var", title: "Delete an environment variable", ops: ["envDelete"], destructive: true, idempotent: true, input: z.object({ project, app, environment: environmentKind, key: z.string().min(1) }),
      description: "Delete one variable. The running app keeps it until the next deploy. Deleting a secret needs a project admin, the owner, or `secrets:read`. Call with `dry_run: true` first.",
      run: async (a, { client, signal }) => written(await client.envDelete({ params: { project: a.project, app: a.app, kind: a.environment, key: a.key }, dryRun: dry(a), signal }), (r) => `Deleted ${r.key} from ${r.kind}. ${r.note}`),
    }),

    // ---- Shared (account-level) environment variables
    tool({
      name: "list_shared_env_vars", title: "List shared environment variables", ops: ["envSharedList"], input: z.object({}),
      description: "List the account's shared variables, by name, each with where it applies (`environments`) and the projects it is linked to. The owner sees all; anyone else sees those linked to projects they may see. A plain value is shown; a secret's `value` is always null. Every app of a linked project gets them at its next deploy, unless the app has its own variable of the same name.",
      run: async (_a, { client, signal }) => {
        const l = await client.envSharedList({ signal });
        return read(l, `${plural(l.items.length, "shared variable")}${l.items.length ? `: ${l.items.map((v) => `${v.key}${v.secret ? " (secret)" : ""} -> ${v.projects.map((p) => p.slug).join(",") || "no project"}`).join("; ")}` : ""}.`);
      },
    }),
    tool({
      name: "set_shared_env_vars", title: "Set shared environment variables", ops: ["envSharedSetMany"], idempotent: true,
      input: z.object({
        variables: z.array(z.object({
          key: z.string().min(1).describe("Letters, digits and underscores; not starting with a digit. `PORT` is reserved."),
          value: z.string().optional().describe("Leave out to keep an existing variable's value (to change only where it applies). Required for a new one."),
          secret: z.boolean().optional().describe("Encrypt it and never show it again. Leave out to keep what it is now (a new variable is plain)."),
          environments: z.array(environmentKind).min(1).describe("`production`, `preview` or both."),
          projects: z.array(z.string().min(1)).describe("Project slugs to link it to. Replaces the current links; an empty list unlinks it."),
        })).min(1).max(500).describe("One or many; all are set or none."),
      }),
      description: "Create or replace shared (account-level) variables, all or none, and link them to projects: every app of a linked project gets them at its next deploy, and an app's own variable of the same name wins. Variables not listed are kept. The answer does not echo values. Takes effect on the next deploy: call redeploy afterwards. Owner only; needs the `deploy` scope and a token with no project list.",
      run: async (a, { client, signal }) => {
        const res = await client.envSharedSetMany({ body: { variables: a.variables.map((v) => dropUndefined({ key: v.key, value: v.value, secret: v.secret, environments: v.environments, projects: v.projects })) }, dryRun: dry(a), signal });
        return written(res, (r) => `Set ${plural(a.variables.length, "shared variable")}: ${a.variables.map((v) => v.key).join(", ")}. ${r.note}`, (r) => ({ ...r, items: r.items.map((v) => ({ ...v, value: null })) }));
      },
    }),
    tool({
      name: "delete_shared_env_var", title: "Delete a shared environment variable", ops: ["envSharedDelete"], destructive: true, idempotent: true, input: z.object({ key: z.string().min(1) }),
      description: "Delete a shared variable and its links. Apps keep it until their next deploy. Owner only. Call with `dry_run: true` first.",
      run: async (a, { client, signal }) => written(await client.envSharedDelete({ params: { key: a.key }, dryRun: dry(a), signal }), (r) => `Deleted the shared variable ${r.key}. ${r.note}`),
    }),

    // ---- Domains
    tool({
      name: "list_domains", title: "List domains", ops: ["domainsList"], input: z.object({ project, app }),
      description: "List an app's custom domains, each with its status (`pending` or `verified`) and the DNS record to create.",
      run: async (a, { client, signal }) => {
        const l = await client.domainsList({ params: { project: a.project, app: a.app }, signal });
        return read(l, `${plural(l.items.length, "domain")}${l.items.length ? `: ${l.items.map((d) => `${d.hostname} (${d.status})`).join(", ")}` : ""}.`);
      },
    }),
    tool({
      name: "list_all_domains", title: "List domains across projects", ops: ["domainsListAll"], input: z.object({ project: project.optional() }),
      description: "List the custom domains of every project the caller can see (or of one project), each with its project, app, environment, DNS status (`pending` or `verified`), certificate state and when it was added. Use list_domains for one app's DNS records.",
      run: async (a, { client, signal }) => {
        const l = await client.domainsListAll({ ...(a.project && { query: { project: a.project } }), signal });
        return read(l, `${plural(l.items.length, "domain")}${l.items.length ? `: ${l.items.map((d) => `${d.hostname} (${d.project.slug}/${d.app.slug}, ${d.status})`).join(", ")}` : ""}.`);
      },
    }),
    tool({
      name: "add_domain", title: "Add a custom domain", ops: ["domainsAdd"], input: z.object({ project, app, hostname: z.string().min(1).describe("For example shop.example.com: lowercase, no wildcard, no IP address.") }),
      description: "Add a custom domain to an app's production environment. It starts `pending`. The answer holds the DNS `record` to create at the DNS provider (and, for a subdomain, an `alternative` CNAME); after it exists, call verify_domain. Needs the `domains` scope and a project admin. A name that belongs to another app answers `conflict`.",
      run: async (a, { client, signal }) => written(await client.domainsAdd({ params: { project: a.project, app: a.app }, body: { hostname: a.hostname }, dryRun: dry(a), signal }),
        (d) => `Added ${d.hostname} (${d.status}). Create this DNS record: ${d.record.type} ${d.record.name} -> ${d.record.value}${d.alternative ? `. Or: ${d.alternative.type} ${d.alternative.name} -> ${d.alternative.value}` : ""}. Then call verify_domain.`),
    }),
    tool({
      name: "verify_domain", title: "Verify a custom domain", ops: ["domainsVerify"], idempotent: true, input: z.object({ project, app, domain: z.string().min(1).describe("The domain name, or its id.") }),
      description: "Check from the server that the domain's DNS points at it. On a pass the domain becomes `verified`, serves the live version and gets a certificate; on a miss it stays `pending` and `check` says what DNS returned and what was expected (DNS can take minutes to spread). Safe to repeat. Needs the `domains` scope.",
      run: async (a, { client, signal }) => written(await client.domainsVerify({ params: { project: a.project, app: a.app, domain: a.domain }, dryRun: dry(a), signal }), (r) => `${r.domain.hostname} is ${r.domain.status}. ${r.check.message}`),
    }),
    tool({
      name: "remove_domain", title: "Remove a custom domain", ops: ["domainsRemove"], destructive: true, idempotent: true, input: z.object({ project, app, domain: z.string().min(1).describe("The domain name, or its id.") }),
      description: "Remove a custom domain: it stops answering at once. The app's automatic address is not affected. Needs the `domains` scope. Call with `dry_run: true` first.",
      run: async (a, { client, signal }) => written(await client.domainsRemove({ params: { project: a.project, app: a.app, domain: a.domain }, dryRun: dry(a), signal }), () => `Removed ${a.domain}.`),
    }),

    // ---- Previews
    tool({
      name: "remove_preview", title: "Remove a preview", ops: ["environmentsRemove"], destructive: true, idempotent: true, input: z.object({ project, app, environment_id: idSchema(idPrefixes.environment).describe("The preview's id (`env_...`), from list_environments. Production cannot be removed here.") }),
      description: "Remove a preview environment: its containers, address, images, logs and sources, and its deployments. Its address stops answering at once. Production is untouched. Needs the `deploy` scope. Call with `dry_run: true` first: the plan lists what would be removed.",
      run: async (a, { client, signal }) => written(await client.environmentsRemove({ params: { project: a.project, app: a.app, environment: a.environment_id }, dryRun: dry(a), signal }), () => `Removed preview ${a.environment_id}.`),
    }),

    // ---- Cron
    tool({
      name: "list_cron_jobs", title: "List cron jobs", ops: ["cronList"], input: z.object({ project, app }),
      description: "List an app's cron jobs: schedule, time zone, path, whether it is enabled, when it runs next and its latest run. `source` is `api` or `vercel.json` (a deploy keeps those in step with the file). Returns `{ items, limit }`.",
      run: async (a, { client, signal }) => {
        const l = await client.cronList({ params: { project: a.project, app: a.app }, signal });
        return read(l, `${plural(l.items.length, "cron job")} (at most ${l.limit})${l.items.map((j) => `
${j.id} ${j.schedule} ${j.timeZone} ${j.path} ${j.enabled ? `next ${j.nextRunAt}` : "disabled"}${j.lastRun ? `, last ${j.lastRun.outcome}` : ""}`).join("")}`);
      },
    }),
    tool({
      name: "create_cron_job", title: "Create a cron job", ops: ["cronCreate"], input: z.object({ project, app, ...cronFields }),
      description: "Create a cron job: on the schedule the server calls `path` on the app's live production version with GET and `Authorization: Bearer <CRON_SECRET>`. The app's first job makes its secret, which reaches the app with its next deploy (the answer's `note` says so). At most 20 per app. Needs the `deploy` scope. Use `dry_run: true` to see the next run first.",
      run: async (a, { client, signal }) => written(await client.cronCreate({ params: { project: a.project, app: a.app }, body: dropUndefined({ schedule: a.schedule, timeZone: a.time_zone, path: a.path, enabled: a.enabled, timeoutSeconds: a.timeout_seconds }), dryRun: dry(a), signal }),
        (j) => `Created ${j.id}: ${j.schedule} ${j.timeZone} ${j.path}, next run ${j.nextRunAt ?? "never (disabled)"}.${j.note ? ` ${j.note}` : ""}`),
    }),
    tool({
      name: "update_cron_job", title: "Change a cron job", ops: ["cronUpdate"], idempotent: true,
      input: z.object({ project, app, job_id: cronJobId, ...cronFields, schedule: cronFields.schedule.optional(), path: cronFields.path.optional() }),
      description: "Change a cron job's schedule, time zone, path, timeout, or turn it on or off with `enabled`. Fields left out are kept. Changing the timing works out the next run from now. Needs the `deploy` scope.",
      run: async (a, { client, signal }) => written(await client.cronUpdate({ params: { project: a.project, app: a.app, job: a.job_id }, body: dropUndefined({ schedule: a.schedule, timeZone: a.time_zone, path: a.path, enabled: a.enabled, timeoutSeconds: a.timeout_seconds }), dryRun: dry(a), signal }),
        (j) => `Updated ${j.id}: ${j.schedule} ${j.timeZone} ${j.path}, ${j.enabled ? `next run ${j.nextRunAt}` : "disabled"}.${j.note ? ` ${j.note}` : ""}`),
    }),
    tool({
      name: "delete_cron_job", title: "Delete a cron job", ops: ["cronDelete"], destructive: true, idempotent: true, input: z.object({ project, app, job_id: cronJobId }),
      description: "Delete a cron job and its run history. A call already in progress is not stopped. A job from `vercel.json` comes back on the next production deploy unless it is removed from the file. Needs the `deploy` scope. Call with `dry_run: true` first.",
      run: async (a, { client, signal }) => written(await client.cronDelete({ params: { project: a.project, app: a.app, job: a.job_id }, dryRun: dry(a), signal }), () => `Deleted ${a.job_id}.`),
    }),
    tool({
      name: "run_cron_job", title: "Run a cron job now", ops: ["cronRun"], input: z.object({ project, app, job_id: cronJobId }),
      description: "Call the job's path now, once, whether or not it is enabled. Returns at once with the run, `running` until the app answers: read it with list_cron_runs. It is recorded as `skipped` (with the reason) when the previous run is still going or the app has no live version. Needs the `deploy` scope.",
      run: async (a, { client, signal }) => written(await client.cronRun({ params: { project: a.project, app: a.app, job: a.job_id }, dryRun: dry(a), signal }), (r) => `Run ${r.id} is ${r.outcome}.${r.error ? ` ${r.error}` : ""}`),
    }),
    tool({
      name: "list_cron_runs", title: "List a cron job's runs", ops: ["cronRuns"], input: z.object({ project, app, job_id: cronJobId, limit, cursor }),
      description: "A cron job's runs, newest first: when, outcome (`running`, `succeeded`, `failed`, `timed_out`, `skipped`, `missed`), the app's status code, duration and a short `error`. Runs are kept 30 days. Returns `{ items, nextCursor }`.",
      run: async (a, { client, signal }) => {
        const p = await client.cronRuns({ params: { project: a.project, app: a.app, job: a.job_id }, query: { limit: a.limit, cursor: a.cursor }, signal });
        return read(p, `${plural(p.items.length, "run")}${p.items.map((r) => `
${r.startedAt} ${r.outcome}${r.statusCode ? ` ${r.statusCode}` : ""}${r.durationMs !== null ? ` ${r.durationMs} ms` : ""}${r.error ? ` ${r.error}` : ""}`).join("")}.${more(p)}`);
      },
    }),

    // ---- Flags
    tool({
      name: "list_flags", title: "List feature flags", ops: ["flagsList"], input: z.object({ project, archived: z.boolean().optional().describe("Also list archived flags.") }),
      description: "List a project's feature flags with their variants and their settings (on or off, off variant, fallthrough, rules, rollout) in production and preview. Needs the `flags:read` scope. Returns `{ items, limit }`.",
      run: async (a, { client, signal }) => {
        const l = await client.flagsList({ params: { project: a.project }, ...(a.archived && { query: { archived: true } }), signal });
        return read(l, `${plural(l.items.length, "flag")} (at most ${l.limit})${l.items.map((f) => `\n${f.slug} ${f.type}${f.archivedAt ? " archived" : ""}: ${f.environments.map((e) => `${e.environment} ${e.enabled ? "on" : "off"}`).join(", ")}`).join("")}`);
      },
    }),
    tool({
      name: "get_flag", title: "Show a feature flag", ops: ["flagsGet"], input: z.object({ project, flag: flagRef }),
      description: "One flag with its variants and its full settings in each environment: the ordered rules (with their ids) and the rollout. Needs the `flags:read` scope.",
      run: async (a, { client, signal }) => {
        const f = await client.flagsGet({ params: { project: a.project, flag: a.flag }, signal });
        return read(f, `${f.slug} (${f.type}): ${f.environments.map((e) => `${e.environment} ${e.enabled ? "on" : "off"}, ${plural(e.rules.length, "rule")}${e.rollout ? ", rollout" : ""}`).join("; ")}.`);
      },
    }),
    tool({
      name: "create_flag", title: "Create a feature flag", ops: ["flagsCreate"],
      input: z.object({
        project, slug: flagSlugSchema, type: z.enum(flagTypes), description: z.string().max(flagLimits.descriptionMax).optional(),
        variants: z.array(flagVariantSchema).optional().describe("Left out for a boolean flag (`off` is false, `on` is true). Needed for the other types: each variant's value is of the flag's type."),
        off_variant: z.string().optional().describe("What it serves while off. Default: the first variant."), fallthrough: z.string().optional().describe("What it serves when on and no rule applies. Default: the second variant."),
      }),
      description: "Create a feature flag, off in production and preview. Then change it with configure_flag. At most 200 per project; a slug stays taken after archiving. Needs the developer role and the `flags:write` scope. Use `dry_run: true` to check the input first.",
      run: async (a, { client, signal }) => written(await client.flagsCreate({ params: { project: a.project }, body: dropUndefined({ slug: a.slug, type: a.type, description: a.description, variants: a.variants, offVariant: a.off_variant, fallthrough: a.fallthrough }), dryRun: dry(a), signal }),
        (f) => `Created ${f.slug} (${f.type}), off in production and preview.`),
    }),
    tool({
      name: "update_flag", title: "Change a feature flag's description or variants", ops: ["flagsUpdate"], idempotent: true,
      input: z.object({ project, flag: flagRef, description: z.string().max(flagLimits.descriptionMax).optional(), variants: z.array(flagVariantSchema).optional().describe("The whole list, replacing the old one. A variant that an off value, fallthrough, rule or rollout uses cannot be left out.") }),
      description: "Change a flag's description, or replace its variants. The type and slug never change. Needs the developer role and the `flags:write` scope.",
      run: async (a, { client, signal }) => written(await client.flagsUpdate({ params: { project: a.project, flag: a.flag }, body: dropUndefined({ description: a.description, variants: a.variants }), dryRun: dry(a), signal }), (f) => `Updated ${f.slug}.`),
    }),
    tool({
      name: "configure_flag", title: "Change a feature flag in one environment", ops: ["flagsEnvironmentUpdate"], idempotent: true,
      input: z.object({
        project, flag: flagRef, environment: flagEnvironment,
        enabled: z.boolean().optional().describe("Off serves `off_variant` to everyone and ignores rules and rollout."),
        off_variant: z.string().optional(), fallthrough: z.string().optional().describe("Served when on and no rule matched and there is no rollout (or the context lacks the rollout's key)."),
        rules: z.array(flagRuleInputSchema).optional().describe("The whole ordered list, replacing the old; the first rule that matches decides. Leave out `id` for a new rule. Operators: is, is_not, one_of, contains, starts_with, greater_than, less_than, semver_equal, semver_greater, semver_less. Values are compared as text."),
        rollout: flagRolloutSchema.nullable().optional().describe("After the rules: `{ by, split: [{ variant, percent }] }` with percentages adding up to 100, by a stable attribute (default `userId`). Null removes it."),
      }),
      description: "Turn a flag on or off in an environment and change its off variant, fallthrough, rules or percentage rollout. Fields left out are kept. Apps see the change within seconds, with no redeploy. Needs the developer role and the `flags:write` scope. Use `dry_run: true` first for a change to production.",
      run: async (a, { client, signal }) => written(await client.flagsEnvironmentUpdate({
        params: { project: a.project, flag: a.flag, environment: a.environment },
        body: dropUndefined({ enabled: a.enabled, offVariant: a.off_variant, fallthrough: a.fallthrough, rules: a.rules, rollout: a.rollout }), dryRun: dry(a), signal,
      }), (f) => `${f.slug} in ${a.environment}: ${f.environments.find((e) => e.environment === a.environment)?.enabled ? "on" : "off"}. Apps see it within seconds.`),
    }),
    tool({
      name: "archive_flag", title: "Archive a feature flag", ops: ["flagsArchive"], destructive: true, idempotent: true, input: z.object({ project, flag: flagRef }),
      description: "Archive a flag: apps stop receiving it at once (their code falls back to its default) and it cannot be changed. Its slug stays taken; unarchive_flag brings it back. Needs the developer role and the `flags:write` scope. Call with `dry_run: true` first.",
      run: async (a, { client, signal }) => written(await client.flagsArchive({ params: { project: a.project, flag: a.flag }, dryRun: dry(a), signal }), (f) => `Archived ${f.slug}.`),
    }),
    tool({
      name: "unarchive_flag", title: "Bring back an archived feature flag", ops: ["flagsUnarchive"], idempotent: true, input: z.object({ project, flag: flagRef }),
      description: "Bring an archived flag back with the settings it had; apps receive it again. Needs the developer role and the `flags:write` scope.",
      run: async (a, { client, signal }) => written(await client.flagsUnarchive({ params: { project: a.project, flag: a.flag }, dryRun: dry(a), signal }), (f) => `Unarchived ${f.slug}.`),
    }),
    tool({
      name: "evaluate_flags", title: "Evaluate feature flags for a context", ops: ["flagsEvaluate"], reads: true,
      input: z.object({
        project, environment: flagEnvironment, flags: z.array(z.string()).optional().describe("Only these slugs. Default: every flag that is not archived."),
        context: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional().describe("Attributes of whoever is asking, for example `{ \"userId\": \"u_1\", \"plan\": \"pro\" }`."),
      }),
      description: "Say what each flag serves for a context in an environment, and why (`off`, `rule` with its id, `rollout`, `fallthrough`, or `error`): the same answer an app's SDK computes. Changes nothing. Needs the `flags:read` scope. Returns `{ environment, results }`.",
      run: async (a, { client, signal }) => {
        const r = await client.flagsEvaluate({ body: dropUndefined({ project: a.project, environment: a.environment, context: a.context ?? {}, flags: a.flags }), signal });
        return read(r, `${plural(r.results.length, "flag")} in ${r.environment}${r.results.map((e) => `\n${e.slug} = ${JSON.stringify(e.value)} (${e.variant ?? "-"}, ${e.reason}${e.ruleId ? ` ${e.ruleId}` : ""})`).join("")}`);
      },
    }),

    // ---- Notifications
    tool({
      name: "list_notification_channels", title: "List notification channels", ops: ["notificationsList"], input: z.object({ project }),
      description: "List a project's notification channels (webhooks and email): what each is, where it goes (a webhook's address is masked, never shown) and which of `deploy.failed`, `app.down` (also sends the recovery), `cron.failed` and `backup.failed` it hears about. Needs the `deploy` scope and a project admin (or the owner) behind the token. Returns `{ items }`.",
      run: async (a, { client, signal }) => {
        const l = await client.notificationsList({ params: { project: a.project }, signal });
        return read(l, `${plural(l.items.length, "channel")}${l.items.map((c) => `\n${c.name} ${c.kind}${c.format ? ` (${c.format})` : ""} -> ${c.kind === "email" ? c.to.join(", ") : c.url}: ${c.events.join(", ") || "silenced"}`).join("")}`);
      },
    }),
    tool({
      name: "add_notification_channel", title: "Add a notification channel", ops: ["notificationsCreate"],
      input: z.object({
        project,
        name: z.string().min(1).max(60).describe("A name for the channel, unique in the project."),
        kind: z.enum(["webhook", "email"]),
        url: z.string().optional().describe("A webhook's address (it carries a token and is never shown again). Required for `webhook`."),
        format: z.enum(["slack", "discord", "json"]).optional().describe("A webhook's message format. Default `json`."),
        to: z.array(z.string()).optional().describe("An email channel's recipients. Required for `email`; the owner must have saved SMTP settings."),
        events: z.array(z.enum(["deploy.failed", "app.down", "cron.failed", "backup.failed"])).optional().describe("The events it hears about. Default: all four."),
      }),
      description: "Add a channel that hears about the project's deploy failures, apps going down and recovering, cron failures and backup failures. A webhook posts a Slack, Discord or plain JSON message; email needs the owner's SMTP settings (otherwise `conflict`, reason `smtp_not_configured`). Run test_notification_channel afterwards. At most 20 per project. Needs the `deploy` scope and a project admin. Use `dry_run: true` to check the input first.",
      run: async (a, { client, signal }) => written(await client.notificationsCreate({ params: { project: a.project }, body: dropUndefined({ name: a.name, kind: a.kind, url: a.url, format: a.format, to: a.to, events: a.events }), dryRun: dry(a), signal }),
        (c) => `Added ${c.name} (${c.kind}${c.format ? `, ${c.format}` : ""}), for ${c.events.join(", ") || "no events"}. Test it with test_notification_channel.`),
    }),
    tool({
      name: "test_notification_channel", title: "Send a test notification", ops: ["notificationsTest"], input: z.object({ project, channel: z.string().min(1).describe("The channel's name or id (`ntf_...`), from list_notification_channels.") }),
      description: "Send a test message to a channel now. Returns `{ ok, error }`: `error` says why it did not arrive (never the address). Needs the `deploy` scope and a project admin.",
      run: async (a, { client, signal }) => written(await client.notificationsTest({ params: { project: a.project, channel: a.channel }, dryRun: dry(a), signal }), (r) => (r.ok ? `The test message to ${a.channel} was sent.` : `The test message to ${a.channel} did not arrive: ${r.error}`)),
    }),
    tool({
      name: "remove_notification_channel", title: "Remove a notification channel", ops: ["notificationsDelete"], destructive: true, idempotent: true, input: z.object({ project, channel: z.string().min(1).describe("The channel's name or id (`ntf_...`).") }),
      description: "Delete a notification channel and its delivery history. Whatever it was sent to stops hearing about the project. Needs the `deploy` scope and a project admin. Call with `dry_run: true` first.",
      run: async (a, { client, signal }) => written(await client.notificationsDelete({ params: { project: a.project, channel: a.channel }, dryRun: dry(a), signal }), () => `Deleted the channel ${a.channel}.`),
    }),

    // ---- Databases (Postgres, Redis) and backups
    tool({
      name: "list_databases", title: "List databases", ops: ["storageList"], input: z.object({ project: project.optional().describe("Only the databases connected to this project. Leave out for the whole account.") }),
      description: "List the account's databases (Postgres and Redis, which runs Valkey), each with its kind, version, status (`creating`, `running`, `failed` with `statusReason`), memory and the projects and apps it is connected to. The owner sees all of them, anyone else those connected to their projects. Never shows a password: use get_database for the connection.",
      run: async (a, { client, signal }) => {
        const { services } = await client.storageList({ query: dropUndefined({ project: a.project }), signal });
        return read({ items: services }, `${plural(services.length, "database")}.${services.map((s) => `\n${s.slug} (${s.kind} ${s.version}): ${s.status}${s.statusReason ? `, ${s.statusReason}` : ""}, ${s.memoryMb} MiB${s.attachments.length ? `, connected to ${s.attachments.map((x) => `${x.project}/${x.app} as ${x.variable}`).join(", ")}` : ""}`).join("")}`);
      },
    }),
    tool({
      name: "create_database", title: "Create a database", ops: ["storageServicesCreate"],
      input: z.object({
        kind: z.enum(["postgres", "redis"]).describe("`postgres`, or `redis` (runs Valkey 9, same protocol)."), name: z.string().min(1).max(100).describe("What to call it; the slug made from it is also its host name on the private network."),
        version: z.string().optional().describe("The major: 16, 17 or 18 for Postgres (default 18); 9 for Redis."), memory_mb: z.number().int().min(128).max(16384).optional().describe("Memory limit in MiB. Default 256 (Redis 128)."),
      }),
      description: "Create a database in its own container on a private network, with a generated password; it is not reachable from the internet. Returns at once with status `creating`: poll get_database until `running` (a `failed` one says why). Needs the owner and the `deploy` scope. Then attach_database gives an app its connection string.",
      run: async (a, { client, signal }) => written(
        await client.storageServicesCreate({ body: dropUndefined({ kind: a.kind, name: a.name, version: a.version, memoryMb: a.memory_mb }), dryRun: dry(a), signal }),
        (s) => `Creating ${s.slug} (${s.kind} ${s.version}): ${s.status}. Poll get_database until it is running.`),
    }),
    tool({
      name: "get_database", title: "Get a database", ops: ["storageServicesGet"], input: z.object({ database: z.string().min(1).describe("The database's slug or id (`svc_...`).") }),
      description: "One database: status, memory, public access, the projects and apps it is connected to and `connection` (host, port, user, password, the connection string). The connection is non-null only if these credentials may read secrets (the owner, a project admin of a connected project, or a token with `secrets:read`); for anyone else it is null. The password is in the structured result only, never in the text.",
      run: async (a, { client, signal }) => {
        const s = await client.storageServicesGet({ params: { service: a.database }, signal });
        return read(s, `${s.slug} (${s.kind} ${s.version}) is ${s.status}${s.statusReason ? `: ${s.statusReason}` : ""}. ${s.memoryMb} MiB, public access ${s.publicAccess ? "on" : "off"}. ${s.connection ? `Connection: see \`connection\` (host ${s.connection.host}, port ${s.connection.port}).` : "Connection details are hidden from these credentials."}`);
      },
    }),
    tool({
      name: "attach_database", title: "Connect a database to an app", ops: ["storageServicesAttach"],
      input: z.object({
        database: z.string().min(1).describe("The database's slug or id."), app: storageApp, project: appProject,
        variable: z.string().optional().describe("The variable to inject. Default `DATABASE_URL` (Postgres) or `REDIS_URL` (Redis)."), environments: connectionEnvironments, sensitive: connectionSensitive,
      }),
      description: "Connect a database to an app in any project: the connection string is injected as a secret variable (unless `sensitive` is false), from the app's next deploy, into the environments named (both by default; a preview shares the production database in this version). Redeploy the app afterwards. Needs the developer role on the app's project and the `deploy` scope.",
      run: async (a, { client, signal }) => written(
        await client.storageServicesAttach({ params: { service: a.database }, body: dropUndefined({ app: a.app, project: a.project, variable: a.variable, environments: a.environments, sensitive: a.sensitive }), dryRun: dry(a), signal }),
        (r) => `Connected ${r.service.slug} to ${r.attachment.project}/${r.attachment.app} as ${r.attachment.variable}. ${r.note}`),
    }),
    tool({
      name: "detach_database", title: "Disconnect a database from an app", ops: ["storageServicesDetach"], idempotent: true,
      input: z.object({ database: z.string().min(1).describe("The database's slug or id."), app: storageApp, project: appProject }),
      description: "Take the connection string away from an app, from its next deploy. The data stays in the database. Needs the developer role on the app's project and the `deploy` scope.",
      run: async (a, { client, signal }) => written(await client.storageServicesDetach({ params: { service: a.database, app: a.app }, ...(a.project && { query: { project: a.project } }), dryRun: dry(a), signal }), (r) => `Detached from ${a.app}. ${r.note}`),
    }),
    tool({
      name: "delete_database", title: "Delete a database", ops: ["storageServicesDelete"], destructive: true, idempotent: true,
      input: z.object({ database: z.string().min(1).describe("The database's slug or id.") }),
      description: "Delete a database: its container, its volume and every row in it, and its connections. Cannot be undone. Needs the owner and the `delete` scope. Call with `dry_run: true` first, and list_backups to see whether a backup exists.",
      run: async (a, { client, signal }) => written(await client.storageServicesDelete({ params: { service: a.database }, dryRun: dry(a), signal }), (r) => `Deleted ${r.id}.`),
    }),
    tool({
      name: "restart_database", title: "Restart a database", ops: ["storageServicesRestart"],
      input: z.object({ database: z.string().min(1).describe("The database's slug or id.") }),
      description: "Recreate the database's container on the same volume. Connections drop for a few seconds and the status is `creating` until it answers again: poll get_database. Needs the owner and the `deploy` scope.",
      run: async (a, { client, signal }) => written(await client.storageServicesRestart({ params: { service: a.database }, dryRun: dry(a), signal }), (s) => `Restarting ${s.slug}: ${s.status}.`),
    }),
    tool({
      name: "list_backups", title: "List backups", ops: ["backupsList"],
      input: z.object({
        limit, cursor, kind: z.enum(["platform", "service"]).optional().describe("`platform` (the server's own database) or `service` (a database)."), database: z.string().optional().describe("Only this database's backups: its id (`svc_...`)."),
        status: z.enum(["running", "succeeded", "failed"]).optional(),
      }),
      description: "List backups, newest first: target, status, size, when, and whether the copy off the server worked (`remote.status`). Postgres databases and the server's own database are backed up daily; Redis is not dumped. Owner only. Returns `{ items, nextCursor }`.",
      run: async (a, { client, signal }) => {
        const p = await client.backupsList({ query: dropUndefined({ limit: a.limit, cursor: a.cursor, kind: a.kind, service: a.database, status: a.status }), signal });
        return read(p, `${plural(p.items.length, "backup")}.${p.items.map((b) => `\n${b.id} ${b.target} ${b.startedAt} ${b.status}${b.sizeBytes !== null ? ` ${b.sizeBytes} bytes` : ""}, copy off the server: ${b.remote.status}${b.error ? `, ${b.error}` : ""}`).join("")}${more(p)}`);
      },
    }),
    tool({
      name: "run_backup", title: "Back up now", ops: ["backupsRun"], input: z.object({ target: z.string().optional().describe("`platform`, or a database by its name. Leave out for all of them.") }),
      description: "Take a backup now: the server's own database and every Postgres database, or one target. Returns at once with the backups `running`: poll list_backups until each is `succeeded` or `failed`. Owner only.",
      run: async (a, { client, signal }) => written(await client.backupsRun({ body: dropUndefined({ target: a.target }), dryRun: dry(a), signal }), (r) => `Started ${plural(r.items.length, "backup")}: ${r.items.map((b) => b.id).join(", ")}. Poll list_backups.`),
    }),
    tool({
      name: "restore_database", title: "Restore a database from a backup", ops: ["storageServicesRestore"], destructive: true,
      input: z.object({ database: z.string().min(1).describe("The database's slug or id."), backup_id: idSchema(idPrefixes.backup).describe("One of this database's own backups (`bak_...`), from list_backups.") }),
      description: "Replace what a Postgres database holds with one of its backups, in one transaction (if it fails, nothing changes). Anything written since the backup is lost for the tables the backup has. Connected apps keep running. Needs the owner or a project admin of a connected project, and the `delete` scope. Call with `dry_run: true` first: it refuses a backup that cannot be restored and says what is replaced.",
      run: async (a, { client, signal }) => written(await client.storageServicesRestore({ params: { service: a.database }, body: { backup: a.backup_id }, dryRun: dry(a), signal }), (r) => `Restored ${a.database} from ${r.backup} in ${r.durationMs} ms. ${r.note}`),
    }),

    // ---- Buckets (object storage)
    tool({
      name: "list_buckets", title: "List buckets", ops: ["storageList"], input: z.object({ project: project.optional().describe("Only the buckets connected to this project. Leave out for the whole account.") }),
      description: "List the account's buckets (S3-compatible object storage), each public or private, with its size limit, status and the projects and apps it is connected to. The owner sees all of them, anyone else those connected to their projects. Never shows access keys.",
      run: async (a, { client, signal }) => {
        const { buckets } = await client.storageList({ query: dropUndefined({ project: a.project }), signal });
        return read({ items: buckets }, `${plural(buckets.length, "bucket")}.${buckets.map((b) => `\n${b.name}: ${b.public ? "public" : "private"}, ${b.status}${b.statusReason ? ` (${b.statusReason})` : ""}, ${b.maxSizeMb === null ? "no size limit" : `${b.maxSizeMb} MiB limit`}${b.attachments.length ? `, connected to ${b.attachments.map((x) => `${x.project}/${x.app}`).join(", ")}` : ""}`).join("")}`);
      },
    }),
    tool({
      name: "create_bucket", title: "Create a bucket", ops: ["storageBucketsCreate"],
      input: z.object({ name: z.string().min(1).max(40).describe("Lowercase letters, digits and dashes. Unique in the account."), public: z.boolean().optional().describe("Default false. Public means every object is readable by anyone who knows its address."), max_size_mb: z.number().int().min(1).optional().describe("A size limit in MiB. Default none.") }),
      description: "Create a bucket, private unless `public`. Returns at once with status `creating` (the first bucket on a server also starts the storage, which takes longer): poll list_buckets until `running`. Needs the owner and the `deploy` scope. Then attach_bucket gives an app its `S3_*` variables.",
      run: async (a, { client, signal }) => written(await client.storageBucketsCreate({ body: dropUndefined({ name: a.name, public: a.public, maxSizeMb: a.max_size_mb }), dryRun: dry(a), signal }), (b) => `Creating ${b.name}: ${b.status}. Poll list_buckets until it is running.`),
    }),
    tool({
      name: "attach_bucket", title: "Connect a bucket to an app", ops: ["storageBucketsAttach"],
      input: z.object({
        bucket: z.string().min(1).describe("The bucket's name or id (`bkt_...`)."), app: storageApp, project: appProject,
        prefix: z.string().optional().describe("What the variables start with, capital letters. Default `S3`."), environments: connectionEnvironments, sensitive: connectionSensitive,
      }),
      description: "Connect a bucket to an app in any project: give the app its own access key for the bucket and the variables `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` (and `S3_FORCE_PATH_STYLE`, `S3_PUBLIC_URL`) from the app's next deploy, and allow the app's addresses in the bucket's CORS rule. Redeploy the app afterwards. Needs the developer role on the app's project and the `deploy` scope.",
      run: async (a, { client, signal }) => written(
        await client.storageBucketsAttach({ params: { bucket: a.bucket }, body: dropUndefined({ app: a.app, project: a.project, prefix: a.prefix, environments: a.environments, sensitive: a.sensitive }), dryRun: dry(a), signal }),
        (r) => `Connected ${r.bucket.name} to ${r.attachment.project}/${r.attachment.app}: ${r.variables.join(", ")}. ${r.note}`),
    }),
    tool({
      name: "detach_bucket", title: "Disconnect a bucket from an app", ops: ["storageBucketsDetach"], idempotent: true,
      input: z.object({ bucket: z.string().min(1).describe("The bucket's name or id."), app: storageApp, project: appProject }),
      description: "Delete the app's access key for the bucket (the running app loses access at once) and remove its variables from the next deploy. The objects stay. Needs the developer role on the app's project and the `deploy` scope.",
      run: async (a, { client, signal }) => written(await client.storageBucketsDetach({ params: { bucket: a.bucket, app: a.app }, ...(a.project && { query: { project: a.project } }), dryRun: dry(a), signal }), (r) => `Detached from ${a.app}. ${r.note}`),
    }),
    tool({
      name: "delete_bucket", title: "Delete a bucket", ops: ["storageBucketsDelete"], destructive: true, idempotent: true,
      input: z.object({ bucket: z.string().min(1).describe("The bucket's name or id."), force: z.boolean().optional().describe("Delete even though apps are connected: they lose their storage.") }),
      description: "Delete a bucket and every object in it. Cannot be undone, and there is no backup of the objects unless one was made. Refused while apps are connected unless `force`. Needs the owner and the `delete` scope. Call with `dry_run: true` first: it says how many objects and how much data would be lost.",
      run: async (a, { client, signal }) => written(await client.storageBucketsDelete({ params: { bucket: a.bucket }, query: dropUndefined({ force: a.force }), dryRun: dry(a), signal }), (r) => `Deleted ${r.id}.`),
    }),
    tool({
      name: "list_objects", title: "List the objects in a bucket", ops: ["storageBucketsObjectsList"],
      input: z.object({ bucket: z.string().min(1).describe("The bucket's name or id."), prefix: z.string().optional().describe("The folder to list: empty for the top, else ending in `/`."), limit: z.number().int().min(1).max(1000).optional().describe("How many entries, 1 to 1000. Default 100."), cursor }),
      description: "List one folder level of a bucket: `folders` (prefixes ending in `/`) and `items` (key, size, last modified), in key order, a page at a time. Needs the bucket running. Returns `{ prefix, folders, items, nextCursor }`.",
      run: async (a, { client, signal }) => {
        const l = await client.storageBucketsObjectsList({ params: { bucket: a.bucket }, query: dropUndefined({ prefix: a.prefix ?? "", limit: a.limit, cursor: a.cursor }), signal });
        return read(l, `${plural(l.folders.length, "folder")} and ${plural(l.items.length, "object")} under "${l.prefix}".${l.folders.map((f) => `\n${f}`).join("")}${l.items.map((o) => `\n${o.key} ${o.size} bytes`).join("")}${more(l)}`);
      },
    }),

    // ---- Audit
    tool({
      name: "list_audit_events", title: "List audit events", ops: ["auditList"],
      input: z.object({
        limit, cursor,
        project: z.string().optional().describe("Only events of this project (slug or id)."),
        actor_type: z.enum(["user", "token", "server"]).optional(),
        actor_user: idSchema(idPrefixes.user).optional().describe("Only events by this person (`usr_...`), including through their tokens."),
        actor_token: idSchema(idPrefixes.token).optional().describe("Only events by this token (`tok_...`)."),
        action: z.string().optional().describe("One action such as `deployment.create`, or a prefix ending in a dot such as `deployment.`."),
        target_type: z.string().optional().describe("For example `app`."),
        target_id: z.string().optional(),
        since: z.string().optional().describe("At or after this moment (UTC, ISO 8601)."),
        until: z.string().optional().describe("Before this moment (UTC, ISO 8601)."),
      }),
      description: "List audit events, newest first: who did what, to what, when. The owner sees all; a project admin sees their projects'. Needs the elevated `audit:read` scope. Returns `{ items, nextCursor }`.",
      run: async (a, { client, signal }) => {
        const p = await client.auditList({
          query: dropUndefined({ limit: a.limit, cursor: a.cursor, project: a.project, actorType: a.actor_type, actorUser: a.actor_user, actorToken: a.actor_token, action: a.action, targetType: a.target_type, targetId: a.target_id, since: a.since, until: a.until }),
          signal,
        });
        return read(p, `${plural(p.items.length, "event")}${p.items.length ? `\n${p.items.map((e) => `${e.createdAt} ${e.actor.label ?? e.actor.type} ${e.action}${e.target ? ` ${e.target.type} ${e.target.label ?? e.target.id}` : ""}`).join("\n")}` : ""}.${more(p)}`);
      },
    }),
  ];

  const local = opts.local;
  if (local) {
    tools.push(tool({
      name: "deploy_folder", title: "Deploy a folder from this machine", ops: ["deploymentsCreate"],
      input: z.object({ project, app, path: z.string().min(1).describe("The folder to deploy, absolute or relative to where this server runs."), preview_branch: z.string().min(1).optional().describe("Deploy to this branch's preview environment instead of production.") }),
      description: "Pack a folder of this machine (respecting its .gitignore and .campignore, as `camp deploy` does), upload it and deploy it. Production unless `preview_branch` is given. Returns at once with status `queued`; poll get_deployment. Only available when this server runs on your own machine.",
      run: async (a, ctx) => written(await local.deployFolder(a, ctx), (d) => `Queued ${describeDeployment(d)}`),
    }));
  }
  return tools;
}

/** An error as a tool result: `isError` with the API's `{ code, message, hint, detail }`, so an agent can read `missing_scope` and the scope's name. Never throws. */
export function errorResult(e: unknown) {
  const body = isNomadApiError(e)
    ? { code: e.code, message: e.message, hint: e.hint, ...(e.detail !== undefined && { detail: e.detail }) }
    : isNomadError(e)
      ? { code: "client_error", message: e.message, hint: "The request did not reach the API or its answer was not understood. Check that the server is reachable and up to date." }
      : { code: "tool_error", message: "The tool failed unexpectedly.", hint: "Try again; if it keeps failing, report it with the time it happened." };
  return { isError: true as const, content: [{ type: "text" as const, text: `${body.code}: ${body.message} ${body.hint}` }], structuredContent: body as Record<string, unknown> };
}

/** Run a tool and turn anything it throws into an error result. */
export async function callTool(t: ToolDef, args: unknown, ctx: ToolContext) {
  try {
    const { data, text } = await t.run((args ?? {}) as Record<string, unknown>, ctx);
    return { content: [{ type: "text" as const, text }], structuredContent: data as Record<string, unknown> };
  } catch (e) {
    return errorResult(e);
  }
}
