import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { redeployCommand } from "@onenomad/schema/brand";
import {
  appLimits, defaultRollbackVersionsKept, defaultSkewProtectionMinutes, buildMemoryLimitBounds, buildTimeoutBounds, defaultBuildMemoryLimitMb, defaultBuildTimeoutMinutes, healthCheckPathProblem, rootDirectoryProblem,
  type App, type UpdateAppInput,
} from "@onenomad/schema/entities/app";
import { envVarInputSchema, envVarLimits } from "@onenomad/schema/entities/env-var";
import { detectedServiceKinds } from "@onenomad/schema/entities/git-connection";
import type { Command } from "commander";
import type { Deployment } from "@onenomad/schema/entities/deployment";
import { canPrompt, confirmByName, needsPrompt } from "../confirm.ts";
import { parseDotenv } from "../dotenv.ts";
import { brief, cancelIt, followToOutcome, showState } from "../deploy-outcome.ts";
import { exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import { addPageFlags, loadPages, showPage, type PageFlags } from "../listing.ts";
import type { Context } from "../main.ts";
import { resolveApp, resolveProject } from "../resolve.ts";
import { resolveAppOrOnly } from "../target-app.ts";
import { parseDuration } from "./deploy.ts";

const deployCommand = redeployCommand; // the one string the server's diagnosis prints too

const columns = [
  { header: "NAME", value: (a: App) => a.name },
  { header: "SLUG", value: (a: App) => a.slug },
  { header: "ID", value: (a: App) => a.id },
  { header: "PORT", value: (a: App) => String(a.port) },
  { header: "URL", value: (a: App) => a.url ?? "-" },
  { header: "DOWN SINCE", value: (a: App) => a.downSince ?? "-" },
];

interface SettingFlags {
  port?: string;
  healthPath?: string;
  cpu?: string;
  memory?: string;
  builder?: string;
  rootDir?: string;
  installCommand?: string;
  buildCommand?: string;
  startCommand?: string;
  buildMemory?: string;
  buildTimeout?: string;
}

const whole = (flag: string, raw: string, min: number, max: number, unit = ""): number => {
  const n = Number(raw);
  if (!raw.trim() || !Number.isInteger(n) || n < min || n > max) {
    throw usageError(`${flag} must be a whole number from ${min} to ${max}${unit}, not "${raw}".`, `Run \`${nd} apps set --help\` for the settings and their limits.`);
  }
  return n;
};

/** The settings flags every app command shares. Each is its own flag; only the ones given are sent. */
function addSettingFlags(cmd: Command): Command {
  return cmd
    .option("--port <n>", `the port the app listens on (${appLimits.port.min} to ${appLimits.port.max}, default 3000). The app is given it as PORT`)
    .option("--health-path <path>", `the path the health check requests; it must answer 200 (starts with /, at most ${appLimits.healthCheckPathMaxLength} characters, default /)`)
    .option("--cpu <cores>", `CPU limit in cores, for example 0.5 or 2 (${appLimits.cpuLimit.min} to ${appLimits.cpuLimit.max}, default 1)`)
    .option("--memory <mb>", `memory limit in MB (${appLimits.memoryLimitMb.min} to ${appLimits.memoryLimitMb.max}, default 512)`)
    .option("--builder <auto|dockerfile>", "how to build: detect the project, or use its Dockerfile")
    .option("--root-dir <path>", "the folder, inside what you deploy, that holds the app: relative, with / between folders, no .. (default .)")
    .option("--install-command <cmd>", `install command, at most ${appLimits.commandMaxLength} characters; an empty string goes back to the detected one`)
    .option("--build-command <cmd>", `build command, at most ${appLimits.commandMaxLength} characters; an empty string goes back to the detected one`)
    .option("--start-command <cmd>", `start command, at most ${appLimits.commandMaxLength} characters; an empty string goes back to the detected one`)
    .option("--build-memory <mb>", `memory limit for building, in MB (${buildMemoryLimitBounds.min} to ${buildMemoryLimitBounds.max}, default ${defaultBuildMemoryLimitMb}); separate from --memory. An empty string goes back to the default`)
    .option("--build-timeout <minutes>", `a build still running after this many minutes is stopped (${buildTimeoutBounds.min} to ${buildTimeoutBounds.max}, default ${defaultBuildTimeoutMinutes}). An empty string goes back to the default`);
}

/** Turn the flags into the update body, with exactly the settings the person gave. */
function settingsBody(opts: SettingFlags): UpdateAppInput {
  const body: UpdateAppInput = {};
  if (opts.port !== undefined) body.port = whole("--port", opts.port, appLimits.port.min, appLimits.port.max);
  if (opts.healthPath !== undefined) {
    const problem = healthCheckPathProblem(opts.healthPath);
    if (problem) throw usageError(`--health-path "${opts.healthPath}" is not usable. ${problem}`, `For example --health-path /health, or --health-path / for the home page.`);
    body.healthCheckPath = opts.healthPath;
  }
  if (opts.cpu !== undefined) {
    const n = Number(opts.cpu);
    if (!opts.cpu.trim() || !Number.isFinite(n) || n < appLimits.cpuLimit.min || n > appLimits.cpuLimit.max) {
      throw usageError(`--cpu must be a number of cores from ${appLimits.cpuLimit.min} to ${appLimits.cpuLimit.max}, not "${opts.cpu}".`, "For example --cpu 0.5 or --cpu 2.");
    }
    body.cpuLimit = n;
  }
  if (opts.memory !== undefined) body.memoryLimitMb = whole("--memory", opts.memory, appLimits.memoryLimitMb.min, appLimits.memoryLimitMb.max, " (MB)");
  const build: NonNullable<UpdateAppInput["buildSettings"]> = {};
  if (opts.builder !== undefined) {
    if (opts.builder !== "auto" && opts.builder !== "dockerfile") throw usageError(`--builder must be auto or dockerfile, not "${opts.builder}".`, "auto detects the project; dockerfile builds the Dockerfile in the app's root directory.");
    build.builder = opts.builder;
  }
  if (opts.rootDir !== undefined) {
    const problem = rootDirectoryProblem(opts.rootDir);
    if (problem) throw usageError(`--root-dir "${opts.rootDir}" is not usable. ${problem}`, "For example --root-dir apps/web, or --root-dir . for the top folder.");
    build.rootDirectory = opts.rootDir;
  }
  for (const [flag, value, key] of [["--install-command", opts.installCommand, "installCommand"], ["--build-command", opts.buildCommand, "buildCommand"], ["--start-command", opts.startCommand, "startCommand"]] as const) {
    if (value === undefined) continue;
    if (value.length > appLimits.commandMaxLength) throw usageError(`${flag} is ${value.length} characters long; the limit is ${appLimits.commandMaxLength}.`, "Put the steps in a script in the app and run that.");
    build[key] = value || null;
  }
  if (opts.buildMemory !== undefined) build.buildMemoryLimitMb = opts.buildMemory === "" ? null : whole("--build-memory", opts.buildMemory, buildMemoryLimitBounds.min, buildMemoryLimitBounds.max, " (MB)");
  if (opts.buildTimeout !== undefined) build.buildTimeoutMinutes = opts.buildTimeout === "" ? null : whole("--build-timeout", opts.buildTimeout, buildTimeoutBounds.min, buildTimeoutBounds.max, " (minutes)");
  if (Object.keys(build).length) body.buildSettings = build;
  return body;
}

const describe = (a: App): string =>
  [
    `${a.name}`,
    `  slug:         ${a.slug}`,
    `  id:           ${a.id}`,
    `  url:          ${a.url ?? "(not live)"}`,
    ...(a.downSince ? [`  DOWN since:   ${a.downSince} (the live version does not answer its health check)`] : []),
    `  port:         ${a.port}`,
    `  health check: ${a.healthCheckPath}`,
    `  cpu:          ${a.cpuLimit} core${a.cpuLimit === 1 ? "" : "s"}`,
    `  memory:       ${a.memoryLimitMb} MB`,
    `  source:       ${a.source.type === "github" ? `github ${a.source.repo} (${a.source.branch})` : "upload"}`,
    `  builder:      ${a.buildSettings.builder}, root ${a.buildSettings.rootDirectory}`,
    `  install:      ${a.buildSettings.installCommand ?? "(detected)"}`,
    `  build:        ${a.buildSettings.buildCommand ?? "(detected)"}`,
    `  start:        ${a.buildSettings.startCommand ?? "(detected)"}`,
    `  build memory: ${a.buildSettings.buildMemoryLimitMb ?? defaultBuildMemoryLimitMb} MB${a.buildSettings.buildMemoryLimitMb === null ? " (default)" : ""}`,
    `  build limit:  ${a.buildSettings.buildTimeoutMinutes ?? defaultBuildTimeoutMinutes} minutes${a.buildSettings.buildTimeoutMinutes === null ? " (default)" : ""}`,
    `  skew window:  ${a.skewProtectionMinutes} minutes (Next.js: how long the previous version is kept)`,
    `  rollbacks:    ${a.rollbackVersionsKept} earlier versions kept`,
    ...(a.source.type === "github" ? [
      `  deploy on push: ${a.deployOnPush ? "on" : `off (deploy with \`${nd} apps sync\`)`}`,
      `  previews:     ${a.previewBranches.enabled ? `on, ${a.previewBranches.patterns.join(", ") || "every branch"}` : "off (only branches with a domain)"}`,
      `  fork previews: ${a.previewsFromForks ? "on" : "off"}`,
    ] : []),
  ].join("\n");

interface FollowFlags { wait: boolean; timeout: string }

type ImportService = { kind: (typeof detectedServiceKinds)[number]; variable?: string; extensions?: "vector"[] };
/** `--service postgres`, `postgres+vector`, `redis=KV_URL`, `bucket=MEDIA`. */
function parseService(spec: string, all: ImportService[] = []): ImportService[] {
  const m = /^(\w+)(\+vector)?(?:=([A-Z][A-Z0-9_]*))?$/.exec(spec.trim());
  const kind = m?.[1] as ImportService["kind"] | undefined;
  if (!m || !kind || !detectedServiceKinds.includes(kind) || (m[2] && kind !== "postgres")) {
    throw usageError(`--service "${spec}" is not one this command takes.`, `Use ${detectedServiceKinds.join(", ")}; postgres+vector for pgvector; =NAME for the variable (a bucket: the prefix), for example --service redis=KV_URL.`);
  }
  return [...all, { kind, ...(m[3] && { variable: m[3] }), ...(m[2] && { extensions: ["vector"] as "vector"[] }) }];
}

/** The variables of a .env file for `apps import`: each is set for production and preview. Problems name the line or the variable, never a value. */
function readEnvFile(ctx: Context, file: string, secret: boolean) {
  let text: string;
  try {
    text = readFileSync(resolve(ctx.cwd, file), "utf8");
  } catch {
    throw usageError(`Could not read "${file}".`, "Check the path and that this user may read the file.");
  }
  const parsed = parseDotenv(text);
  ctx.out.hide(...parsed.variables.map((v) => v.value));
  if (parsed.problems.length) {
    throw usageError(`${file} has lines that are not KEY=value, so nothing was sent:\n${parsed.problems.slice(0, 10).map((p) => `  line ${p.line}: ${p.reason}`).join("\n")}`, "Fix those lines. Comments start with #; values with spaces or # can be put in quotes.");
  }
  if (!parsed.variables.length) throw usageError(`${file} has no variables, so nothing was sent.`, "A line looks like KEY=value.");
  if (parsed.variables.length > envVarLimits.perAppAndKind) throw usageError(`${file} has ${parsed.variables.length} variables; at most ${envVarLimits.perAppAndKind} are taken.`, "Split the file.");
  const bad = parsed.variables.flatMap((v) => { const r = envVarInputSchema.safeParse(v); return r.success ? [] : [`${v.key}: ${r.error.issues.map((i) => i.message).join(" ")}`]; });
  if (bad.length) throw usageError(`${bad.length === 1 ? "A variable is" : `${bad.length} variables are`} not acceptable, so nothing was sent.\n  ${bad.join("\n  ")}`, "Names use letters, digits and underscores; PORT is set by the platform.");
  if (parsed.repeated.length) ctx.out.warn(`${parsed.repeated.join(", ")} appear more than once in ${file}; the last value is used.`);
  return parsed.variables.map((v) => ({ key: v.key, value: v.value, secret, target: ["production", "preview"] as Array<"production" | "preview"> }));
}

/** What `import` and `sync` do once the deployment is queued: say what was queued, then follow it to its outcome like `deploy` (or stop at once with --no-wait). */
async function followNew(ctx: Context, input: { project: string; app: App; deployment: Deployment; flags: FollowFlags; extra?: Record<string, unknown> }): Promise<void> {
  const { project, app, deployment, flags } = input;
  const c = deployment.commit;
  const created = { deployment: brief(deployment), commit: c, app: { id: app.id, slug: app.slug }, project, ...input.extra, next: { state: showState(deployment.id), cancel: cancelIt(deployment.id) } };
  const what = c ? `commit ${c.sha.slice(0, 7)} "${c.message}" of ${c.repository}` : "the source";
  if (!flags.wait) {
    return ctx.out.result(created, [`Deployment ${deployment.id} created (${deployment.status}) for app ${app.slug} from ${what}. It is being fetched and built on the server; this command did not wait.`, `  see where it is: ${created.next.state}`, `  cancel it:       ${created.next.cancel}`].join("\n"));
  }
  const stream = ctx.out.stream();
  stream.event("created", created);
  ctx.out.info(`Deployment ${deployment.id} created from ${what}: following the build. Ctrl-C stops watching; it does NOT cancel the deployment.`);
  await followToOutcome(ctx, { client: ctx.client(), project, app, deployment, timeoutMs: parseDuration(flags.timeout), created, stream });
}

const followFlags = (cmd: Command): Command =>
  cmd
    .option("--no-wait", "return as soon as the deployment is created; print its id and how to check on it")
    .option("--timeout <duration>", "stop waiting for the deployment after this long: 90s, 15m, 2h; the deployment itself carries on", "15m");

const projectNote = "The project comes from --project, then CAMP_PROJECT; with neither, the only project you can see is used.";

export default function register(program: Command, ctx: Context): void {
  const apps = program.command("apps").description("Create, list, configure and delete the apps in a project");

  helpAfter(
    addPageFlags(apps.command("list").description("List the apps in a project")).action(async (opts: PageFlags) => {
      const project = await resolveProject(ctx);
      const client = ctx.client();
      const page = await loadPages(opts, (query) => client.appsList({ params: { project }, query, signal: ctx.signal }));
      showPage(ctx, page, columns, { empty: `No apps in this project yet. Create one: ${nd} apps create <name>`, command: "apps list" });
    }),
    [`${nd} apps list`, `${nd} apps list --project my-site --all --json`],
    [exitCodes.usage, exitCodes.notFound],
    projectNote,
  );

  const create = addSettingFlags(
    apps
      .command("create")
      .description("Create an app in a project; its slug comes from the name and never changes")
      .argument("<name>", "the app's name"),
  ).action(async (name: string, opts: SettingFlags) => {
    const project = await resolveProject(ctx);
    const res = await ctx.client().appsCreate({ params: { project }, body: { name, ...settingsBody(opts) }, dryRun: ctx.dryRun, signal: ctx.signal });
    if ("dryRun" in res) return ctx.out.plan(res);
    ctx.out.result(
      { ...res, next: deployCommand },
      [`Created app ${res.name}.`, `  slug: ${res.slug}`, `  id:   ${res.id}`, `  port: ${res.port}`, "", `Next: deploy the folder it should run with \`${deployCommand}\` (run it in that folder).`].join("\n"),
    );
  });
  ctx.supportsDryRun(create);
  helpAfter(create, [`${nd} apps create web --port 8080`, `${nd} apps create api --project my-site --memory 1024 --dry-run`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.conflict], projectNote);

  helpAfter(
    apps
      .command("get")
      .description("Show one app and its settings")
      .argument("<app>", "app slug or id")
      .action(async (appRef: string) => {
        const { project, app } = await resolveApp(ctx, appRef);
        const a = await ctx.client().appsGet({ params: { project, app }, signal: ctx.signal });
        ctx.out.result(a, describe(a));
      }),
    `${nd} apps get web --json`,
    [exitCodes.usage, exitCodes.notFound],
    projectNote,
  );

  const set = addSettingFlags(
    apps
      .command("set")
      .description("Change an app's settings. Port, health check path, CPU, memory and build settings take effect on the next deploy; the production branch and previews at once")
      .argument("<app>", "app slug or id")
      .option("--name <name>", "rename the app (its slug does not change)")
      .option("--skew-window <minutes>", `Next.js apps: keep the previous version running this long after a deploy so open browser tabs keep working (${appLimits.skewProtectionMinutes.min} to ${appLimits.skewProtectionMinutes.max}, default ${defaultSkewProtectionMinutes}; 0 turns it off)`)
      .option("--rollback-versions <count>", `how many earlier versions that were live keep their image so you can roll back to them (${appLimits.rollbackVersions.min} to ${appLimits.rollbackVersions.max}, default ${defaultRollbackVersionsKept}). Older ones are removed to save disk space`)
      .option("--fork-previews <on|off>", "whether a pull request from a fork gets a preview (default off: a fork's code is built with the preview variables, so only a project admin can turn it on). Applies at once")
      .option("--deploy-on-push <on|off>", "GitHub apps: whether a push to the production branch deploys it (default on). Off: deploy with `apps sync`. Owner or project admin; applies at once")
      .option("--production-branch <branch>", "GitHub apps: the branch that deploys to production. Deploys nothing now: the next push to it, or `apps sync`, does. Owner or project admin")
      .option("--previews <on|off>", "whether a push to another branch, or a pull request, deploys a preview (default on). Off: only a branch with a domain gets one. Owner or project admin; applies at once")
      .option("--preview-branches <patterns>", "which branches get a preview, comma-separated: * matches anything, including /; !pattern leaves branches out, for example \"*,!dependabot/*\". \"\" means every branch"),
  ).action(async (appRef: string, opts: SettingFlags & { name?: string; forkPreviews?: string; skewWindow?: string; rollbackVersions?: string; productionBranch?: string; deployOnPush?: string; previews?: string; previewBranches?: string }) => {
    const body = settingsBody(opts);
    if (opts.name !== undefined) body.name = opts.name;
    if (opts.skewWindow !== undefined) body.skewProtectionMinutes = whole("--skew-window", opts.skewWindow, appLimits.skewProtectionMinutes.min, appLimits.skewProtectionMinutes.max, " (minutes)");
    if (opts.rollbackVersions !== undefined) body.rollbackVersionsKept = whole("--rollback-versions", opts.rollbackVersions, appLimits.rollbackVersions.min, appLimits.rollbackVersions.max);
    if (opts.forkPreviews !== undefined) {
      if (opts.forkPreviews !== "on" && opts.forkPreviews !== "off") throw usageError(`--fork-previews must be on or off, not "${opts.forkPreviews}".`, "For example --fork-previews off.");
      body.previewsFromForks = opts.forkPreviews === "on";
    }
    if (opts.productionBranch !== undefined) body.productionBranch = opts.productionBranch;
    if (opts.deployOnPush !== undefined) {
      if (opts.deployOnPush !== "on" && opts.deployOnPush !== "off") throw usageError(`--deploy-on-push must be on or off, not "${opts.deployOnPush}".`, "For example --deploy-on-push off.");
      body.deployOnPush = opts.deployOnPush === "on";
    }
    if (opts.previews !== undefined && opts.previews !== "on" && opts.previews !== "off") throw usageError(`--previews must be on or off, not "${opts.previews}".`, "For example --previews off.");
    if (opts.previews !== undefined || opts.previewBranches !== undefined) {
      body.previewBranches = {
        ...(opts.previews !== undefined && { enabled: opts.previews === "on" }),
        ...(opts.previewBranches !== undefined && { patterns: opts.previewBranches.split(",").map((p) => p.trim()).filter(Boolean) }),
      };
    }
    if (Object.keys(body).length === 0) {
      throw usageError("Nothing to change: no setting was given.", `Pass at least one, for example \`${nd} apps set ${appRef} --port 8080\`. \`${nd} apps set --help\` lists them all.`);
    }
    const { project, app } = await resolveApp(ctx, appRef);
    const res = await ctx.client().appsUpdate({ params: { project, app }, body, dryRun: ctx.dryRun, signal: ctx.signal });
    if ("dryRun" in res) return ctx.out.plan(res);
    // The API says whether (and why) the change waits for a deploy; the command to run is the CLI's.
    ctx.out.result(
      { ...res, changed: body, ...(res.appliesOnNextDeploy && { next: deployCommand }) },
      [`Updated app ${res.slug}.`, ...(res.note ? [res.note] : []), ...(res.appliesOnNextDeploy ? [`Next: \`${deployCommand}\`.`] : []), "", describe(res)].join("\n"),
    );
  });
  ctx.supportsDryRun(set);
  helpAfter(
    set,
    [`${nd} apps set web --port 8080`, `${nd} apps set web --memory 1024`, `${nd} apps set web --build-memory 2048 --build-timeout 45`, `${nd} apps set web --health-path /health --dry-run`, `${nd} apps set web --production-branch release`, `${nd} apps set web --preview-branches "*,!dependabot/*"`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation],
    `Only the settings you give are sent; the rest are kept. A change does not touch the running app: it applies on the next deploy. The production branch and the preview settings apply at once, and changing the production branch deploys nothing.\n${projectNote}`,
  );

  const imp = followFlags(
    apps
      .command("import")
      .description("Create an app from a GitHub repository the server's GitHub app can see, and deploy its production branch")
      .argument("<repository>", "owner/name, or GitHub's numeric repository id")
      .option("--app <name>", "the app's name (default: the repository's name); its slug comes from it")
      .option("--branch <branch>", "the production branch (default: main when the repository has it, else the repository's default branch)")
      .option("--root <dir>", "the folder of the repository to build: relative, with / between folders, no .. (default .)")
      .option("--port <n>", `the port the app listens on (${appLimits.port.min} to ${appLimits.port.max}, default 3000)`)
      .option("--install-command <cmd>", "install command (default: what the automatic build detects)")
      .option("--build-command <cmd>", "build command (default: what the automatic build detects)")
      .option("--start-command <cmd>", "start command (default: what the automatic build detects)")
      .option("--env-file <file>", "a .env file: its variables are set for production and preview before the first build, so the build uses them")
      .option("--secret", "with --env-file: mark every variable secret")
      .option("--detect", "read the repository first and create what it needs: its databases and buckets, generated secrets, the app's address and the framework's defaults; the variables you must give are listed")
      .option("--service <kind>", "create and attach a database or bucket: postgres, postgres+vector, redis or bucket, with =NAME for the variable (a bucket: the prefix). Repeat for more", parseService),
  ).action(async (repository: string, opts: FollowFlags & { app?: string; branch?: string; root?: string; port?: string; installCommand?: string; buildCommand?: string; startCommand?: string; envFile?: string; secret?: boolean; detect?: boolean; service?: ImportService[] }) => {
    if (opts.root !== undefined) {
      const problem = rootDirectoryProblem(opts.root);
      if (problem) throw usageError(`--root "${opts.root}" is not usable. ${problem}`, "For example --root apps/web, or leave it out for the repository's top folder.");
    }
    const settings: Record<string, string | null> = {};
    for (const [flag, value, key] of [["--install-command", opts.installCommand, "installCommand"], ["--build-command", opts.buildCommand, "buildCommand"], ["--start-command", opts.startCommand, "startCommand"]] as const) {
      if (value === undefined) continue;
      if (value.length > appLimits.commandMaxLength) throw usageError(`${flag} is ${value.length} characters long; the limit is ${appLimits.commandMaxLength}.`, "Put the steps in a script in the app and run that.");
      settings[key] = value || null;
    }
    if (opts.secret && opts.envFile === undefined) throw usageError("--secret needs --env-file: it marks the file's variables secret.", "Add --env-file <file>.");
    const env: { key: string; value?: string; generate?: "secret" | "appUrl"; secret: boolean; target: Array<"production" | "preview"> }[] = opts.envFile === undefined ? [] : readEnvFile(ctx, opts.envFile, opts.secret === true);
    const services = [...(opts.service ?? [])];
    const project = await resolveProject(ctx);
    if (opts.detect) {
      const found = await ctx.client().githubInspect({ query: { repository, ...(opts.branch !== undefined && { ref: opts.branch }), ...(opts.root !== undefined && { rootDirectory: opts.root }) } as never, signal: ctx.signal });
      const given = new Set(env.map((v) => v.key));
      for (const x of found.services) {
        // A variable the env file gives is the person's own database: no service for it.
        if (x.kind !== "bucket" && given.has(x.variable)) { ctx.out.info(`${x.variable} is in ${opts.envFile}, so no ${x.kind} is created for it.`); continue; }
        if (!services.some((s) => s.kind === x.kind)) services.push({ kind: x.kind, variable: x.variable, ...(x.extensions.length && { extensions: x.extensions }) });
      }
      const missing: string[] = [];
      for (const v of found.variables) {
        if (given.has(v.key)) continue;
        if (v.source === "generate") env.push({ key: v.key, generate: "secret", secret: true, target: ["production", "preview"] });
        else if (v.source === "appUrl") env.push({ key: v.key, generate: "appUrl", secret: false, target: ["production"] });
        else if (v.source === "default" && v.value !== null) env.push({ key: v.key, value: v.value, secret: false, target: ["production", "preview"] });
        else missing.push(v.key);
      }
      if (services.length) ctx.out.info(`Creating: ${services.map((s) => `${s.kind}${s.extensions?.length ? " with pgvector" : ""}${s.variable ? ` as ${s.variable}` : ""}`).join(", ")}.`);
      for (const n of found.notes) ctx.out.info(n);
      if (missing.length) ctx.out.warn(`Set these yourself (\`${nd} env set <KEY>\`), then deploy again: ${missing.join(", ")}.`);
    }
    const body = {
      repository,
      ...(opts.app !== undefined && { name: opts.app }), ...(opts.branch !== undefined && { branch: opts.branch }), ...(opts.root !== undefined && { rootDirectory: opts.root }),
      ...(opts.port !== undefined && { port: whole("--port", opts.port, appLimits.port.min, appLimits.port.max) }),
      ...(Object.keys(settings).length && { buildSettings: settings }),
      ...(env.length && { env }),
      ...(services.length && { services }),
    };
    const res = await ctx.client().appsImport({ params: { project }, body, dryRun: ctx.dryRun, signal: ctx.signal });
    if ("dryRun" in res) return ctx.out.plan(res);
    ctx.out.info(`Created app ${res.app.name} (slug ${res.app.slug}) from ${res.app.source.type === "github" ? `${res.app.source.repo}, branch ${res.app.source.branch}` : repository}.`);
    await followNew(ctx, { project, app: res.app, deployment: res.deployment, flags: opts, extra: { imported: true } });
  });
  ctx.supportsDryRun(imp);
  helpAfter(
    imp,
    [`${nd} apps import acme/web`, `${nd} apps import acme/monorepo --app admin --root apps/admin --branch release --no-wait --json`, `${nd} apps import acme/web --env-file .env.production --secret --dry-run`, `${nd} apps import acme/web --build-command "npm run build:prod"`, `${nd} apps import acme/web --detect --dry-run`, `${nd} apps import acme/web --service postgres+vector --service bucket`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.operationFailed, exitCodes.timedOut, exitCodes.conflict],
    [
      `Needs a project admin (or the owner) and the \`deploy\` scope. The repository must be one the server's GitHub app can see (\`${nd} github repos\` lists them); one it cannot see is exit 5 (not found), with the reason in --json. \`${nd} github status\` says whether GitHub is connected.`,
      "It creates the app and deploys the latest commit of the production branch to production, then follows the build as `deploy` does. The deployment records the commit (see `deployments get`). Later, `apps sync` deploys the branch's newest commit.",
      "--env-file sets the file's variables (production and preview) in the same step, before the first build is queued, so the first build uses them; values are read from the file and never printed. Without --secret they are plain.",
      projectNote,
    ].join("\n"),
  );

  const sync = followFlags(
    apps
      .command("sync")
      .description("Deploy the latest commit of an app's production branch from GitHub")
      .option("--app <app>", "app slug or id (default: the app linked to this folder)")
      .option("--force", "deploy even when that commit is already live"),
  ).action(async (opts: FollowFlags & { app?: string; force?: boolean }) => {
    const { project, app } = await resolveAppOrOnly(ctx, opts.app, { guess: canPrompt(ctx) });
    const client = ctx.client();
    const params = { project, app };
    const res = await client.appsSync({ params, body: opts.force ? { force: true } : {}, dryRun: ctx.dryRun, signal: ctx.signal });
    if ("dryRun" in res) return ctx.out.plan(res);
    await followNew(ctx, { project, app: await client.appsGet({ params, signal: ctx.signal }), deployment: res, flags: opts });
  });
  ctx.supportsDryRun(sync);
  helpAfter(
    sync,
    [`${nd} apps sync`, `${nd} apps sync --app web --force`, `${nd} apps sync --app web --dry-run --json`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.operationFailed, exitCodes.timedOut, exitCodes.conflict],
    [
      "For an app made with `apps import`. Needs the `deploy` scope. Asks GitHub for the newest commit of the production branch and deploys it. When that commit is already live it exits 11 (conflict, reason already_live) and changes nothing; --force deploys it again.",
      "An app of uploaded folders is exit 11 too (reason not_github_source): use `deploy`. Which app: --app, else the one linked to this folder; at a terminal, else the project's only app.",
      projectNote,
    ].join("\n"),
  );

  const del = apps
    .command("delete")
    .description("Delete an app: stop it and remove its deployments and logs. Cannot be undone")
    .argument("<app>", "app slug or id")
    .option("--yes", "do not ask; required when there is no terminal (an agent, CI)")
    .action(async (appRef: string, opts: { yes?: boolean }) => {
      // Decided before any request: with no terminal and no --yes, nothing is called at all.
      const ask = !ctx.dryRun && needsPrompt(ctx, { yes: opts.yes, what: `app ${appRef}`, command: `apps delete ${appRef}` });
      const { project, app } = await resolveApp(ctx, appRef);
      const client = ctx.client();
      if (ctx.dryRun) return ctx.out.plan(await client.appsDelete({ params: { project, app }, dryRun: true, signal: ctx.signal }));
      if (ask) {
        const a = await client.appsGet({ params: { project, app }, signal: ctx.signal });
        await confirmByName(ctx, {
          prompt: `This deletes the app ${a.name}, stops it and removes all its deployments and logs. It cannot be undone. Type its slug (${a.slug}) to confirm:`,
          accept: [a.slug],
        });
      }
      const res = await client.appsDelete({ params: { project, app }, signal: ctx.signal });
      ctx.out.result(res, `Deleted app ${appRef} (${res.id}).`);
    });
  ctx.supportsDryRun(del);
  helpAfter(
    del,
    [`${nd} apps delete web --dry-run`, `${nd} apps delete web --yes`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound],
    `Needs the \`delete\` scope. Without a terminal it refuses unless --yes is given (exit 2); --dry-run lists what would be removed and never asks.\n${projectNote}`,
  );
}
