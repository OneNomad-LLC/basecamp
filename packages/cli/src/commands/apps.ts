import { redeployCommand } from "@nomad-deploy/schema/brand";
import {
  appLimits, buildMemoryLimitBounds, buildTimeoutBounds, defaultBuildMemoryLimitMb, defaultBuildTimeoutMinutes, healthCheckPathProblem, rootDirectoryProblem,
  type App, type UpdateAppInput,
} from "@nomad-deploy/schema/entities/app";
import type { Command } from "commander";
import { confirmByName, needsPrompt } from "../confirm.ts";
import { exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import { addPageFlags, loadPages, showPage, type PageFlags } from "../listing.ts";
import type { Context } from "../main.ts";
import { resolveApp, resolveProject } from "../resolve.ts";

const deployCommand = redeployCommand; // the one string the server's diagnosis prints too

const columns = [
  { header: "NAME", value: (a: App) => a.name },
  { header: "SLUG", value: (a: App) => a.slug },
  { header: "ID", value: (a: App) => a.id },
  { header: "PORT", value: (a: App) => String(a.port) },
  { header: "URL", value: (a: App) => a.url ?? "-" },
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
  ].join("\n");

const projectNote = "The project comes from --project, then ND_PROJECT; with neither, the only project you can see is used.";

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
      .description("Change an app's settings: port, health check path, CPU, memory and build settings. Takes effect on the next deploy")
      .argument("<app>", "app slug or id")
      .option("--name <name>", "rename the app (its slug does not change)"),
  ).action(async (appRef: string, opts: SettingFlags & { name?: string }) => {
    const body = settingsBody(opts);
    if (opts.name !== undefined) body.name = opts.name;
    if (Object.keys(body).length === 0) {
      throw usageError("Nothing to change: no setting was given.", `Pass at least one, for example \`${nd} apps set ${appRef} --port 8080\`. \`${nd} apps set --help\` lists them all.`);
    }
    const { project, app } = await resolveApp(ctx, appRef);
    const res = await ctx.client().appsUpdate({ params: { project, app }, body, dryRun: ctx.dryRun, signal: ctx.signal });
    if ("dryRun" in res) return ctx.out.plan(res);
    // The API says whether (and why) the change waits for a deploy; the command to run is the CLI's.
    ctx.out.result(
      { ...res, changed: body, ...(res.appliesOnNextDeploy && { next: deployCommand }) },
      [`Updated app ${res.slug}.`, ...(res.note ? [res.note, `Next: \`${deployCommand}\`.`] : []), "", describe(res)].join("\n"),
    );
  });
  ctx.supportsDryRun(set);
  helpAfter(
    set,
    [`${nd} apps set web --port 8080`, `${nd} apps set web --memory 1024`, `${nd} apps set web --build-memory 2048 --build-timeout 45`, `${nd} apps set web --health-path /health --dry-run`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation],
    `Only the settings you give are sent; the rest are kept. A change does not touch the running app: it applies on the next deploy.\n${projectNote}`,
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
