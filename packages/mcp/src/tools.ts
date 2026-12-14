import { appLimits } from "@onenomad/schema/entities/app";
import type { Deployment } from "@onenomad/schema/entities/deployment";
import { deploymentStatuses } from "@onenomad/schema/entities/deployment";
import { domainPairs, isWildcard, redirectStatuses, wildcardNote } from "@onenomad/schema/entities/domain";
import { branchNameSchema as branchName, idSchema } from "@onenomad/schema/entities/common";
import { notificationEvents } from "@onenomad/schema/entities/notification";
import { environmentKinds } from "@onenomad/schema/entities/environment";
import { idPrefixes } from "@onenomad/schema/ids";
import { type DryRunPlan } from "@onenomad/schema/routes/define";
import { isNomadApiError, isNomadError } from "@onenomad/sdk/errors";
import { z } from "zod";
import { project, app, deploymentId, environmentKind, limit, cursor, cronJobId, cronFields, logTail, tool, written, read, dry, plural, more, describeDeployment, logText, buildSettings, dropUndefined, camelBuildSettings, type ToolContext, type ToolDef } from "./kit.ts";
import { metricsTools } from "./tools-metrics.ts";
import { analyticsTools } from "./tools-analytics.ts";
import { insightsTools } from "./tools-insights.ts";
import { flagTools } from "./tools-flags.ts";
import { storageTools } from "./tools-storage.ts";
import { peopleTools } from "./tools-people.ts";
import { serverTools } from "./tools-server.ts";
import { drainTools } from "./tools-drains.ts";
import { dnsTools } from "./tools-dns.ts";
import { protectionTools } from "./tools-protection.ts";
import { firewallTools } from "./tools-firewall.ts";
import { rolloutTools } from "./tools-rollouts.ts";
import { githubTools } from "./tools-github.ts";

// The MCP tool set (F21). Each tool is one or two typed SDK calls: the contract in @onenomad/schema is the only definition of
// what the API does, so a tool adds a description written for an agent, an input shape and a short text summary, and nothing else.
// The remote endpoint (3.5) and `camp mcp` (3.6) both create an SDK client with the caller's credentials and register these.
// The shared pieces are in kit.ts; the flags, metrics, insights, analytics, storage, people, server and GitHub tools are in tools-*.ts and listed here in their place.
export type { Answer, ToolContext, ToolDef } from "./kit.ts";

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
      description: "List the projects you can reach, each with its apps (slug, name, url, `downSince`, and the status of the newest deployment: live, building, failed, or null if never deployed). `downSince` is set while an app's live version does not answer its health check: a deployment stays `live` through an outage, so read it to know whether a site is up. One call gives an overview of everything. Returns `{ items, nextCursor }`.",
      run: async (a, { client, signal }) => {
        const p = await client.projectsList({ query: { limit: a.limit, cursor: a.cursor }, signal });
        const rows = p.items.map((pr) => `${pr.slug}: ${pr.apps.map((x) => `${x.slug} (${x.downSince ? `DOWN since ${x.downSince}` : x.latestDeploymentStatus ?? "never deployed"})`).join(", ") || "no apps"}`);
        return read(p, `${plural(p.items.length, "project")}.${rows.length ? `\n${rows.join("\n")}` : ""}${more(p)}`);
      },
    }),
    tool({
      name: "list_apps", title: "List apps", ops: ["appsList"], input: z.object({ project, limit, cursor }),
      description: "List the apps in a project with their settings, source, live url (null when nothing is live) and `downSince` (set while the live version does not answer its health check). Returns `{ items, nextCursor }`.",
      run: async (a, { client, signal }) => {
        const p = await client.appsList({ params: { project: a.project }, query: { limit: a.limit, cursor: a.cursor }, signal });
        return read(p, `${plural(p.items.length, "app")} in ${a.project}: ${p.items.map((x) => `${x.slug} (${x.url ?? "not live"}${x.downSince ? `, DOWN since ${x.downSince}` : ""})`).join(", ") || "none"}.${more(p)}`);
      },
    }),
    tool({
      name: "get_app", title: "Get an app", ops: ["appsGet"], input: z.object({ project, app }),
      description: "Get one app: its live url (null when nothing is live), `downSince` (set while the live version does not answer its health check; null when it does), source (an upload, or a GitHub repository and its production branch), port, health check path, cpu and memory limits, build settings, which branches get previews (`previewBranches`) and whether previews from forks are on.",
      run: async (a, { client, signal }) => {
        const x = await client.appsGet({ params: { project: a.project, app: a.app }, signal });
        const source = x.source.type === "github" ? `GitHub ${x.source.repo}@${x.source.branch}` : "uploaded folder";
        const previews = x.source.type !== "github" ? "" : ` Deploy on push: ${x.deployOnPush ? "on" : "off"}. Previews: ${x.previewBranches.enabled ? x.previewBranches.patterns.join(", ") || "every branch" : "off"}.`;
        return read(x, `${x.name} (${x.slug}): ${x.url ?? "not live"}.${x.downSince ? ` DOWN since ${x.downSince}: the live version does not answer its health check.` : ""} Source: ${source}. Port ${x.port}, health ${x.healthCheckPath}, ${x.cpuLimit} cpu, ${x.memoryLimitMb} MB.${previews}`);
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

    ...metricsTools,
    ...insightsTools,
    ...analyticsTools,
    tool({
      name: "update_app", title: "Change an app's settings", ops: ["appsUpdate"], idempotent: true,
      input: z.object({
        project, app,
        name: z.string().min(1).max(100).optional(),
        port: z.number().int().min(1).max(65535).optional().describe("The port the app listens on."),
        health_check_path: z.string().optional().describe("Path that answers 200 when the app is healthy, starting with /."),
        cpu_limit: z.number().min(0.01).max(256).optional().describe("CPU cores."),
        memory_limit_mb: z.number().int().min(64).optional(),
        skew_protection_minutes: z.number().int().min(appLimits.skewProtectionMinutes.min).max(appLimits.skewProtectionMinutes.max).optional()
          .describe("Next.js apps: how many minutes the previous version keeps running after a deploy, so browser tabs opened on it keep working (skew protection). 0 turns it off. Applies from the next deploy."),
        rollback_versions_kept: z.number().int().min(appLimits.rollbackVersions.min).max(appLimits.rollbackVersions.max).optional()
          .describe("How many earlier versions that were live keep their image so a rollback can reach them (default 10). Older ones are removed to save disk space. Applies from the next deploy."),
        previews_from_forks: z.boolean().optional().describe("Whether a pull request from a fork gets a preview. A fork's code is built with the preview variables, so this needs a project admin."),
        deploy_on_push: z.boolean().optional().describe("GitHub apps: whether a push to the production branch deploys it (default true). False: a push builds nothing for production; deploy with sync_from_git. Needs the owner or a project admin. Applies at once."),
        production_branch: z.string().min(1).optional().describe("GitHub apps: the branch that deploys to production. Deploys nothing by itself: the next push to it, or sync_from_git, does. Needs the owner or a project admin."),
        preview_branches: z.object({
          enabled: z.boolean().optional().describe("Whether a push to another branch, or a pull request, deploys a preview. Off: only a branch with a domain gets one."),
          patterns: z.array(z.string().min(1)).optional().describe("Which branches get a preview. Empty: every branch. `*` matches anything, including `/`; `!` leaves branches out, for example [\"*\", \"!dependabot/*\"]."),
        }).optional().describe("Which branches get a preview. Fields left out are kept. Needs the owner or a project admin. Applies at once."),
        build_settings: buildSettings.optional(),
      }),
      description: "Change an app's name, port, health check path, cpu and memory limits, skew protection (how long the previous version keeps running), how many earlier versions are kept for rollback, build settings, production branch, whether a push to the production branch deploys it (deploy_on_push), which branches get previews, or whether previews are built from forks. Fields left out are kept. Port, health path, limits and build settings only reach the running app with the next deploy: call redeploy afterwards (the answer's `appliesOnNextDeploy` says so). The production branch and previews apply at once. Needs the `deploy` scope.",
      run: async (a, { client, signal }) => {
        const body = dropUndefined({
          name: a.name, port: a.port, healthCheckPath: a.health_check_path, cpuLimit: a.cpu_limit, memoryLimitMb: a.memory_limit_mb, skewProtectionMinutes: a.skew_protection_minutes, rollbackVersionsKept: a.rollback_versions_kept,
          previewsFromForks: a.previews_from_forks, productionBranch: a.production_branch, deployOnPush: a.deploy_on_push, previewBranches: a.preview_branches,
          buildSettings: a.build_settings && camelBuildSettings(a.build_settings),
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
      name: "list_env_vars", title: "List environment variables", ops: ["envList"], input: z.object({ project, app, environment: environmentKind, branch: branchName.optional().describe("Only the variables set for this git branch (preview only). Leave out for all, general and per-branch.") }),
      description: "List an app's variables for production or for previews, by name. A preview variable may be for one git branch (`branch`; null for a general one): a preview of that branch gets it in place of the general preview variable of the same name. A plain variable's value is shown; a secret's `value` is null unless the caller is an owner, a project admin, or holds `secrets:read`. The text summary never contains a value. Needs the developer role.",
      run: async (a, { client, signal }) => {
        const all = await client.envList({ params: { project: a.project, app: a.app, kind: a.environment }, signal });
        const l = a.branch ? { ...all, items: all.items.filter((v) => v.branch === a.branch) } : all;
        return read(l, `${plural(l.items.length, "variable")} for ${a.environment}${l.items.length ? `: ${l.items.map((v) => `${v.key}${v.branch ? ` (branch ${v.branch})` : ""}${v.secret ? " (secret)" : ""}`).join(", ")}` : ""}.`);
      },
    }),
    tool({
      name: "set_env_vars", title: "Set environment variables", ops: ["envSetMany"], idempotent: true,
      input: z.object({
        project, app, environment: environmentKind,
        branch: branchName.optional().describe("Preview only: set these for the preview of this git branch. A preview of that branch gets them in place of the general preview variables of the same name; other previews do not. Leave out for general variables. Refused for production."),
        variables: z.array(z.object({
          key: z.string().min(1).describe("Letters, digits and underscores; not starting with a digit. `PORT` is reserved."),
          value: z.string(),
          secret: z.boolean().optional().describe("Encrypt it and hide its value from most readers. Leave out to keep what it is now (a new variable is plain)."),
        })).min(1).max(500).describe("One or many variables; all are set or none."),
      }),
      description: "Create or replace one or several variables, all or none. Variables not listed are kept. Mark credentials `secret: true`. The answer does not echo values. Takes effect on the next deploy, not on the running app: call redeploy afterwards. Needs the `deploy` scope, which also replaces an existing secret without reading it (the old value is never shown).",
      run: async (a, { client, signal }) => {
        const res = await client.envSetMany({ params: { project: a.project, app: a.app, kind: a.environment }, body: { variables: a.variables.map((v) => dropUndefined({ key: v.key, value: v.value, secret: v.secret, branch: a.branch })) }, dryRun: dry(a), signal });
        return written(res, (r) => `Set ${plural(a.variables.length, "variable")} for ${a.environment}${a.branch ? ` (branch ${a.branch})` : ""}: ${a.variables.map((v) => v.key).join(", ")}. ${r.note}`, (r) => ({ ...r, items: r.items.map((v) => ({ ...v, value: null })) }));
      },
    }),
    tool({
      name: "delete_env_var", title: "Delete an environment variable", ops: ["envDelete"], destructive: true, idempotent: true, input: z.object({ project, app, environment: environmentKind, key: z.string().min(1), branch: branchName.optional().describe("Delete the variable for this git branch (preview only). Leave out for the general variable of that name.") }),
      description: "Delete one variable: the general one, or with `branch` the one for that git branch. The running app keeps it until the next deploy. Deleting a secret needs a project admin, the owner, or `secrets:read`. Call with `dry_run: true` first.",
      run: async (a, { client, signal }) => written(await client.envDelete({ params: { project: a.project, app: a.app, kind: a.environment, key: a.key }, ...(a.branch && { query: { branch: a.branch } }), dryRun: dry(a), signal }), (r) => `Deleted ${r.key} from ${r.kind}${r.branch ? ` (branch ${r.branch})` : ""}. ${r.note}`),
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
      description: "List an app's custom domains, each with its status (`pending` or `verified`), the DNS record to create, `check` (the last DNS check by the server, which checks on its own: when, whether it passed, what DNS answered and, when wrong, the record to fix), `misconfiguredSince` (set when a verified domain's DNS no longer points at the server: `Invalid configuration`; it keeps serving) and, `branch` (the git branch whose preview it serves; null for production) and, for a domain that redirects instead of serving the app, `redirect` (where to, and the HTTP status).",
      run: async (a, { client, signal }) => {
        const l = await client.domainsList({ params: { project: a.project, app: a.app }, signal });
        return read(l, `${plural(l.items.length, "domain")}${l.items.length ? `: ${l.items.map((d) => `${d.hostname} (${d.misconfiguredSince ? "verified, invalid configuration: DNS no longer points here" : d.status}${d.branch ? `, preview of ${d.branch}` : ""}${d.redirect ? `, redirects to ${d.redirect.to}` : ""})`).join(", ")}` : ""}.`);
      },
    }),
    tool({
      name: "list_all_domains", title: "List domains across projects", ops: ["domainsListAll"], input: z.object({ project: project.optional() }),
      description: "List the custom domains of every project the caller can see (or of one project), each with its project, app, environment, DNS status (`pending` or `verified`), certificate state, the last DNS `check`, `misconfiguredSince` (`Invalid configuration`: verified, but DNS no longer points at the server), where it redirects (null when it serves the app) and when it was added. Use list_domains for one app's DNS records.",
      run: async (a, { client, signal }) => {
        const l = await client.domainsListAll({ ...(a.project && { query: { project: a.project } }), signal });
        return read(l, `${plural(l.items.length, "domain")}${l.items.length ? `: ${l.items.map((d) => `${d.hostname} (${d.project.slug}/${d.app.slug}, ${d.misconfiguredSince ? "verified, invalid configuration: DNS no longer points here" : d.status}${d.branch ? `, preview of ${d.branch}` : ""}${d.redirect ? `, redirects to ${d.redirect.to}` : ""})`).join(", ")}` : ""}.`);
      },
    }),
    tool({
      name: "add_domain", title: "Add a custom domain", ops: ["domainsAdd"], input: z.object({
        project, app, hostname: z.string().min(1).describe("For example shop.example.com, or a wildcard such as *.example.com (every name one label below example.com serves the app; it needs a wildcard DNS record named *.example.com, each name gets a certificate on its first visit, and a domain added on its own wins over it). Lowercase, no IP address. A wildcard can redirect but cannot be a redirect target and has no pair."),
        redirect_to: z.string().min(1).optional().describe("Make the name redirect to this other domain of the app (it must already be added and serve the app) instead of serving the app."),
        redirect_status: z.literal([...redirectStatuses]).optional().describe("The redirect's HTTP status (default 308). Only with redirect_to or a pair that redirects."),
        branch: z.string().min(1).nullable().optional().describe("Serve this git branch's preview instead of production (null or omitted: production). Both halves of a pair get it; a redirect takes its target's branch unless given. A branch domain follows the branch's live deployment, has no route while it has none, and is protected as a preview address. For an app from GitHub, a branch the repository does not have (and with no preview yet) is added anyway, and the answer carries a `warning`."),
        pair: z.enum(domainPairs).optional().describe("For an apex (example.com) or its www: add the other half too, in the same call. `apex-to-www` makes the apex redirect to www (the usual choice), `www-to-apex` the reverse, `both` serves the app on both. Not with redirect_to."),
        dns_record: z.boolean().optional().describe("Create the DNS record at the provider when the name's zone is managed in Basecamp (a DNS connection holds it; see list_dns_zones). Default true there. Only the account owner changes DNS: for anyone else leave it out."),
        replace_dns_record: z.boolean().optional().describe("Replace what the name already has at the provider (another A or AAAA, a CNAME) with the record this domain needs. Default false: those are reported in `dnsRecords.conflicts` and left."),
      }),
      description: "Add a custom domain to an app's production environment, or with `branch` to the preview of a git branch. It starts `pending`. The answer holds the DNS `record` to create at the DNS provider (and, for a subdomain, an `alternative` CNAME), and with `pair` the same for the other half as `companion`; after the records exist, call verify_domain for each. A domain either serves the app or, with redirect_to, redirects to another domain of the same app (path and query kept, answered by the proxy). Needs the `domains` scope and a project admin. A name that belongs to another app answers `conflict`. A wildcard (`*.example.com`) is added the same way: the record to create is named `*.example.com`; verify_domain checks a random name under it. When the name's zone is managed in Basecamp the A record is created at the provider too (`dnsRecords` in the answer lists what was created, kept, replaced or left as a conflict, and a `warning` says when the provider refused: the domain is added all the same) and the domain is checked at once; otherwise create the record by hand. Call with `dry_run: true` first to see which records would be created or replaced.",
      run: async (a, { client, signal }) => written(await client.domainsAdd({
        params: { project: a.project, app: a.app }, dryRun: dry(a), signal,
        body: { hostname: a.hostname, ...(a.redirect_to && { redirectTo: a.redirect_to }), ...(a.redirect_status && { redirectStatus: a.redirect_status }), ...(a.branch !== undefined && { branch: a.branch }), ...(a.pair && { pair: a.pair }), ...(a.dns_record !== undefined && { dnsRecord: a.dns_record }), ...(a.replace_dns_record && { replaceDnsRecord: true }) },
      }), (d) => [d, ...(d.companion ? [d.companion] : [])].map((x) => `Added ${x.hostname} (${x.status})${x.redirect ? `, redirecting to ${x.redirect.to} with ${x.redirect.status}` : ""}. ${[...(d.dnsRecords?.created ?? []), ...(d.dnsRecords?.kept ?? [])].some((r) => r.name === x.hostname) ? "Its DNS record exists." : "Create this DNS record:"} ${x.record.type} ${x.record.name} -> ${x.record.value}${x.alternative ? `. Or: ${x.alternative.type} ${x.alternative.name} -> ${x.alternative.value}` : ""}.${isWildcard(x.hostname) ? ` ${wildcardNote(x.hostname)}` : ""}`).join(" ") + (d.warning ? ` Warning: ${d.warning}` : "") + (d.dnsRecords ? ` DNS at ${d.dnsRecords.provider}: created ${d.dnsRecords.created.length}, kept ${d.dnsRecords.kept.length}, replaced ${d.dnsRecords.replaced.length}${d.dnsRecords.conflicts.length ? `; not made because the name already has other records: ${d.dnsRecords.conflicts.map((c) => `${c.name} (${c.found.join(", ")})`).join(", ")}` : ""}.${d.dnsRecords.warning ? ` Warning: ${d.dnsRecords.warning}` : ""}` : "") + " Then call verify_domain."),
    }),
    tool({
      name: "update_domain", title: "Change what a custom domain does", ops: ["domainsUpdate"], idempotent: true, input: z.object({
        project, app, domain: z.string().min(1).describe("The domain name, or its id."),
        redirect_to: z.string().min(1).nullable().optional().describe("Redirect to this other domain of the app, or null to serve the app again. Omit to keep what it does now."),
        redirect_status: z.literal([...redirectStatuses]).optional().describe("The redirect's HTTP status (a new redirect gets 308). Omit to keep it."),
        branch: z.string().min(1).nullable().optional().describe("Serve this git branch's preview, or null for production. Omit to keep the current one. A domain that others redirect to cannot leave their environment."),
      }),
      description: "Make a domain redirect to another domain of the same app (301, 302, 307 or 308; the path and query are kept; the proxy answers, the app is not reached), or serve the app again with redirect_to null, or change the environment it serves with `branch` (a git branch's preview, or null for production; a redirect stays in its target's environment). The target must serve the app: not itself, not a redirecting domain, not another app's. A domain that others redirect to cannot become a redirect. A verified domain changes at once. Needs the `domains` scope and a project admin. Call with `dry_run: true` first.",
      run: async (a, { client, signal }) => written(await client.domainsUpdate({
        params: { project: a.project, app: a.app, domain: a.domain }, dryRun: dry(a), signal,
        body: { ...(a.redirect_to !== undefined && { redirectTo: a.redirect_to }), ...(a.redirect_status && { redirectStatus: a.redirect_status }), ...(a.branch !== undefined && { branch: a.branch }) },
      }), (d) => (d.redirect ? `${d.hostname} now redirects to ${d.redirect.to} with ${d.redirect.status}.` : d.branch ? `${d.hostname} serves the ${d.branch} preview.` : `${d.hostname} serves the app.`) + (d.warning ? ` Warning: ${d.warning}` : "")),
    }),
    tool({
      name: "verify_domain", title: "Verify a custom domain", ops: ["domainsVerify"], idempotent: true, input: z.object({ project, app, domain: z.string().min(1).describe("The domain name, or its id.") }),
      description: "Check from the server that the domain's DNS points at it. The server also checks on its own (every minute for the first hour, then every 15 minutes for 14 days, then hourly; verified domains hourly), so a pending domain verifies itself once its record is in place; this checks now. On a pass the domain becomes `verified`, serves the live version and gets a certificate; on a miss it stays `pending` and `check` says what DNS returned and what was expected (DNS can take minutes to spread). Safe to repeat. Needs the `domains` scope.",
      run: async (a, { client, signal }) => written(await client.domainsVerify({ params: { project: a.project, app: a.app, domain: a.domain }, dryRun: dry(a), signal }), (r) => `${r.domain.hostname} is ${r.domain.status}. ${r.check.message}`),
    }),
    tool({
      name: "check_domain_dns", title: "Check a domain's DNS at the connected providers", ops: ["domainsDnsCheck"], input: z.object({
        project, app, hostname: z.string().min(1).describe("The domain name, added or not yet, for example shop.example.com."),
        pair: z.boolean().optional().describe("Also check its apex or www half, as add_domain with `pair` would add it."),
      }),
      description: "Before add_domain (or for a domain already added): whether a connected DNS provider holds the name's zone and what is at the name now. Each name is `missing` (Basecamp can make the A record), `right` (already there), `conflict` (other records are at the name, listed in `found`: ask the person before replacing them), `unmanaged` (no connected zone can change it; `note` says why, for example a zone whose nameservers are elsewhere) or `unreadable`. A name in no known zone makes Basecamp ask the providers again, so a zone added there since is found. Changes nothing. Only the account owner.",
      run: async (a, { client, signal }) => {
        const r = await client.domainsDnsCheck({ params: { project: a.project, app: a.app }, query: { hostname: a.hostname, ...(a.pair && { pair: true }) }, signal });
        return read(r, r.items.map((i) => `${i.hostname}: ${i.state}${i.zone ? ` (zone ${i.zone}${i.provider ? ` at ${i.provider}` : ""})` : ""}${i.found.length ? `, has ${i.found.join(", ")}` : ""}; needs ${i.record.type} ${i.record.value}.${i.note ? ` ${i.note}` : ""}`).join(" "));
      },
    }),
    tool({
      name: "set_domain_dns_record", title: "Make an added domain's DNS record", ops: ["domainsDnsRecord"], idempotent: true, input: z.object({
        project, app, domain: z.string().min(1).describe("The domain name, or its id."),
        replace: z.boolean().optional().describe("Delete the other A, AAAA, CNAME or ALIAS records at the name first (a CNAME or ALIAS before the A record is made: the name has no address for a moment, and it is put back if the A is refused). Only with the person's yes: check_domain_dns shows what would go."),
      }),
      description: "Make the A record of a domain that is already added, at the connected provider that holds its zone: for a domain added before the zone was connected, or one whose name had other records. Without `replace` a name that has others is left alone and reported in `dnsRecords.conflicts`. The domain is checked right after. A name no connected zone can change answers `conflict` (`domain_dns_unmanaged`). Only the account owner. Call with `dry_run: true` first.",
      run: async (a, { client, signal }) => written(await client.domainsDnsRecord({ params: { project: a.project, app: a.app, domain: a.domain }, body: { ...(a.replace && { replace: true }) }, dryRun: dry(a), signal }),
        (r) => `${r.domain.hostname} is ${r.domain.status}. DNS at ${r.dnsRecords.provider}: created ${r.dnsRecords.created.length}, kept ${r.dnsRecords.kept.length}, replaced ${r.dnsRecords.replaced.length}${r.dnsRecords.conflicts.length ? `; not made because the name has other records: ${r.dnsRecords.conflicts.map((c) => `${c.name} (${c.found.join(", ")})`).join(", ")}` : ""}.${r.dnsRecords.warning ? ` Warning: ${r.dnsRecords.warning}` : ""}`),
    }),
    tool({
      name: "remove_domain", title: "Remove a custom domain", ops: ["domainsRemove"], destructive: true, idempotent: true, input: z.object({
        project, app, domain: z.string().min(1).describe("The domain name, or its id."),
        dns_records: z.boolean().optional().describe("Also delete the DNS records Basecamp made for the domain at the provider (default true). Records it did not make are never deleted; one changed at the provider since is left, with a note. False keeps them all."),
      }),
      description: "Remove a custom domain: it stops answering at once. The app's automatic address is not affected. The DNS records Basecamp made for it at the provider (when its zone is managed here) are deleted too and no others; the answer's `dns` lists what was deleted and what was left and why (dns_records false leaves them all). Needs the `domains` scope. Call with `dry_run: true` first.",
      run: async (a, { client, signal }) => written(await client.domainsRemove({ params: { project: a.project, app: a.app, domain: a.domain }, ...(a.dns_records === false && { query: { dnsRecords: false } }), dryRun: dry(a), signal }),
        (r) => `Removed ${a.domain}.${r.dns ? ` DNS records deleted: ${r.dns.removed.map((x) => `${x.type} ${x.name}`).join(", ") || "none"}.${r.dns.left.length ? ` Left at the provider: ${r.dns.left.map((x) => `${x.type} ${x.name} (${x.why})`).join(", ")}` : ""}` : ""}`),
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
    ...flagTools,
    tool({
      name: "list_notification_channels", title: "List notification channels", ops: ["notificationsList"], input: z.object({ project }),
      description: "List a project's notification channels (webhooks and email): what each is, where it goes (a webhook's address is masked, never shown) and which of `deploy.failed`, `app.down` (also sends the recovery), `cron.failed`, `backup.failed`, `domain.misconfigured` (also sends the recovery) `update.waiting` and `disk.high` (the server's channels only) it hears about. Needs the `deploy` scope and a project admin (or the owner) behind the token. Returns `{ items }`.",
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
        events: z.array(z.enum(notificationEvents)).optional().describe("The events it hears about. Default: all of them."),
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
    ...storageTools,
    // ---- Project settings, people, the server, GitHub
    ...peopleTools,
    ...serverTools,
    ...drainTools,
    ...dnsTools,
    ...protectionTools,
    ...firewallTools,
    ...rolloutTools,
    ...githubTools,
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
      input: z.object({ project, app, path: z.string().min(1).describe("The folder to deploy: the folder this server was started in, or one below it."), preview_branch: z.string().min(1).optional().describe("Deploy to this branch's preview environment instead of production.") }),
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

