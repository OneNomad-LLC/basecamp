import type { Deployment } from "@onenomad/schema/entities/deployment";
import { deploymentStatuses } from "@onenomad/schema/entities/deployment";
import { idSchema } from "@onenomad/schema/entities/common";
import { environmentKinds } from "@onenomad/schema/entities/environment";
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
  /** Replaces the route's response schema in the output (for a tool that reshapes it). */
  output?: z.ZodType;
  run(args: z.infer<I> & { dry_run?: boolean }, ctx: ToolContext): Promise<Answer>;
}): ToolDef {
  const route = routeOf(d.ops[0]);
  const changes = route.stateChanging;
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

    // ---- Settings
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
