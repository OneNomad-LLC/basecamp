import { createReadStream, mkdirSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { App } from "@nomad-deploy/schema/entities/app";
import type { Deployment, DeploymentFailure } from "@nomad-deploy/schema/entities/deployment";
import type { DryRunPlan } from "@nomad-deploy/schema/routes/define";
import { isNomadApiError } from "@nomad-deploy/sdk/errors";
import type { Command } from "commander";
import { envNames, normalizeServerUrl } from "../config.ts";
import { CliError, exitCodes, operationFailed, usageError } from "../errors.ts";
import { followDeployment } from "../follow.ts";
import { formatLogLine, printLog } from "../log-stream.ts";
import { linkApplies as linkAppliesTo, linkPath, readLink, usableLink, type Link } from "../folder-link.ts";
import { helpAfter, nd } from "../help.ts";
import { describeError, type Context } from "../main.ts";
import { assertFits, ignoreFileNames, planPack, secretsFlag, size, toolFolder, writeArchive, type PackPlan } from "../pack.ts";
import { resolveProject } from "../resolve.ts";

// `nd deploy`: from a folder to a live URL, for a person or an agent with nobody watching.
// resolve the app -> pack the folder -> upload -> create the deployment -> follow it to its end -> print the URL.

/** The command a failed deploy's diagnosis tells people to run (apps/server/src/deploy/diagnose.ts `redeploy`). Keep the three the same. */
const deployCommand = `${nd} deploy --prod`;
const showState = (id: string) => `${nd} deployments get ${id}`;
const cancelIt = (id: string) => `${nd} deployments cancel ${id}`;

const DEFAULT_TIMEOUT = "15m";
const LIST_FIRST = 20;

// --- small helpers -------------------------------------------------------------------------------------------------

/** `90`, `90s`, `15m`, `2h` as milliseconds. */
export function parseDuration(raw: string): number {
  const m = /^(\d+)\s*([smh]?)$/.exec(raw.trim());
  const n = m ? Number(m[1]) * ({ "": 1, s: 1, m: 60, h: 3600 }[m[2] as "" | "s" | "m" | "h"]) : 0;
  if (!m || n < 1 || n > 24 * 3600) {
    throw usageError(`--timeout must be a duration from 1s to 24h such as 90s, 15m or 2h, not "${raw}".`, `For example --timeout 30m. The default is ${DEFAULT_TIMEOUT}.`);
  }
  return n * 1000;
}
const minutes = (ms: number) => (ms % 3_600_000 === 0 ? `${ms / 3_600_000}h` : ms % 60_000 === 0 ? `${ms / 60_000}m` : `${Math.round(ms / 1000)}s`);

const brief = (d: Deployment) => ({ id: d.id, status: d.status, url: d.url });

const servingText = (id: string | null) =>
  id ? `Production is unaffected: deployment ${id} is still serving.` : "No earlier deployment is recorded as serving, so nothing in production changed.";

// --- which app -----------------------------------------------------------------------------------------------------

interface Flags {
  app?: string;
  create?: boolean;
  prod?: boolean;
  wait: boolean;
  timeout: string;
  includeSecrets?: boolean;
  verbose?: boolean;
}

type Target =
  | { project: string; app: App; how: string; created: boolean }
  /** Dry run only: the app does not exist and --create was given, so the plan stops at the app. */
  | { project: string; app: null; how: string; createPlan: DryRunPlan; name: string };

async function resolveTarget(ctx: Context, dir: string, flags: Flags, link: Link | null): Promise<Target> {
  const client = ctx.client();
  const explicit = ctx.config.project;
  const linkApplies = Boolean(link && linkAppliesTo(ctx, link));
  const project = explicit ?? (linkApplies && link ? link.project : await resolveProject(ctx));

  const ref = flags.app ?? (linkApplies && link ? link.app : undefined);
  let how = flags.app ? "--app" : `the link in ${join(toolFolder, "link.json")}`;
  if (!ref) {
    const page = await client.appsList({ params: { project }, query: { limit: 10 }, signal: ctx.signal });
    const [only] = page.items;
    if (only && page.items.length === 1 && !page.nextCursor) {
      ctx.out.info(`Using app ${only.slug}, the only one in this project. Choose another with --app <slug>.`);
      return { project, app: only, how: "the only app in the project", created: false };
    }
    if (!only) {
      throw usageError(
        "This project has no app to deploy to.",
        `Create it while deploying: \`${nd} deploy --app <name> --create\`, or first \`${nd} apps create <name>\`.`,
        { apps: [] },
      );
    }
    throw usageError(
      `Which app? This project has ${page.nextCursor ? "more than " : ""}${page.items.length}: ${page.items.map((a) => a.slug).join(", ")}.`,
      `Choose one with --app <slug>, for example \`${nd} deploy --app ${only.slug}\`. The choice is remembered for this folder after the first deploy.`,
      { apps: page.items.map((a) => a.slug) },
    );
  }

  try {
    return { project, app: await client.appsGet({ params: { project, app: ref }, signal: ctx.signal }), how, created: false };
  } catch (e) {
    if (!isNomadApiError(e) || e.code !== "not_found") throw e;
    if (!flags.app) {
      throw new CliError({
        code: "not_found",
        message: `This folder is linked to app ${ref}, which no longer exists (or you cannot see it).`,
        hint: `Delete ${join(dir, toolFolder, "link.json")} and run \`${deployCommand}\` again, or choose with --app <slug>. \`${nd} apps list\` shows the apps.`,
        exitCode: exitCodes.notFound,
        detail: { app: ref, link: linkPath(dir) },
      });
    }
    if (!flags.create) {
      throw new CliError({
        code: "not_found",
        message: `There is no app "${ref}" in this project (or the project was not found).`,
        hint: `To create it while deploying, run \`${nd} deploy --app ${ref} --create\`; or \`${nd} apps create ${ref}\` first. \`${nd} apps list\` shows the existing apps. Nothing was created.`,
        exitCode: exitCodes.notFound,
        detail: { app: ref },
      });
    }
    how = "--app --create";
    if (ctx.dryRun) {
      const createPlan = await client.appsCreate({ params: { project }, body: { name: ref }, dryRun: true, signal: ctx.signal });
      return { project, app: null, how, createPlan, name: ref };
    }
    const app = await client.appsCreate({ params: { project }, body: { name: ref }, signal: ctx.signal });
    ctx.out.info(`Created app ${app.slug} (--create was given and it did not exist).`);
    return { project, app, how, created: true };
  }
}

// --- the folder ----------------------------------------------------------------------------------------------------

/** Say, on stderr, what the packer left out that a person might not expect. */
function reportPlan(ctx: Context, plan: PackPlan): void {
  const secrets = plan.leftOut.filter((l) => l.secret);
  if (secrets.length) {
    const names = secrets.slice(0, 8).map((l) => l.path).join(", ");
    ctx.out.info(`Did not upload ${secrets.length} file${secrets.length === 1 ? "" : "s"} that may hold secrets (${names}${secrets.length > 8 ? ", ..." : ""}): an uploaded secret is a leaked secret. ${secretsFlag} sends them anyway; \`${nd} deploy --dry-run --verbose\` says why each was left out. A build that needs one (a private registry login in .npmrc) needs ${secretsFlag}.`);
  }
  const logins = plan.leftOut.filter((l) => !l.secret && l.rule.includes("saved login"));
  if (logins.length) {
    ctx.out.warn(`Did not upload ${logins.map((l) => l.path).join(", ")}: it holds a saved login of ${nd}, and that is never uploaded. Keep the config folder (${envNames.configDir}) outside the app folder.`);
  }
  if (plan.skipped.length) {
    const names = plan.skipped.slice(0, 5).map((s) => s.path).join(", ");
    ctx.out.warn(`Skipped ${plan.skipped.length} entr${plan.skipped.length === 1 ? "y" : "ies"} that cannot be uploaded (${names}${plan.skipped.length > 5 ? ", ..." : ""}). Symbolic links are never followed or sent; copy the file in if the app needs it. \`${nd} deploy --dry-run --verbose\` lists them all.`);
  }
}

const filesDocument = (plan: PackPlan, verbose: boolean) => ({
  count: plan.files.length,
  totalBytes: plan.totalBytes,
  list: plan.files.map((f) => f.path),
  leftOutCount: plan.leftOut.length,
  /** Left out because they may hold secrets, with the rule: always listed, `--include-secrets` sends them. */
  secrets: plan.leftOut.filter((l) => l.secret).map(({ path, rule }) => ({ path, rule })),
  ...(verbose && { leftOut: plan.leftOut }),
  skipped: plan.skipped,
  ignoreFilesRead: plan.ignoreFilesRead,
  problems: plan.problems,
});

// --- dry run -------------------------------------------------------------------------------------------------------

async function dryRun(ctx: Context, dir: string, flags: Flags, plan: PackPlan, link: Link | null): Promise<void> {
  const warnings: string[] = [];
  const wouldDo: DryRunPlan["wouldDo"] = [{ action: "pack folder", target: dir, detail: { files: plan.files.length, totalBytes: plan.totalBytes } }];
  const server: { checked: boolean; app?: unknown; plans: DryRunPlan[]; note: string; error?: unknown } = { checked: false, plans: [], note: "" };
  let failure: unknown;
  let summary = `Would send ${plan.files.length} file${plan.files.length === 1 ? "" : "s"} (${size(plan.totalBytes)}) from ${dir}.`;

  try {
    const target = await resolveTarget(ctx, dir, flags, link);
    const client = ctx.client();
    server.checked = true;
    if (target.app) {
      server.app = { id: target.app.id, slug: target.app.slug, project: target.project, chosenBy: target.how };
      const upload = await client.uploadsCreate({ params: { project: target.project, app: target.app.id }, body: { file: new Uint8Array(0), filename: "dry-run.tar.gz" }, dryRun: true, signal: ctx.signal });
      server.plans.push(upload);
      wouldDo.push({ action: "upload archive", target: target.app.slug }, { action: "create deployment (production)", target: target.app.slug }, { action: "build, start, check health, switch traffic", target: target.app.url ?? target.app.slug });
      summary += ` Then it would deploy to app ${target.app.slug} in production.`;
      server.note = "The server cannot plan the deployment itself without an uploaded archive (deploymentsCreate needs an upload id), so only the upload step is planned here. The build is described by the steps above.";
    } else {
      server.app = { slug: null, wouldCreate: target.name, project: target.project };
      server.plans.push(target.createPlan);
      wouldDo.push({ action: "create app", target: target.name }, { action: "upload archive", target: target.name }, { action: "create deployment (production)", target: target.name });
      summary += ` Then it would create app ${target.name} and deploy to it in production.`;
      server.note = "The app does not exist yet, so the server cannot plan the upload or the deployment until it does.";
    }
  } catch (e) {
    // The client-side part is still worth showing; the server part failed, and that is reported (and decides the exit code).
    server.note = "The server could not be asked, so only what the CLI decides on this machine is shown.";
    failure = e;
    server.error = describeError(e).report;
  }

  if (plan.skipped.length) warnings.push(`${plan.skipped.length} entries cannot be uploaded and would be skipped (symbolic links are never followed).`);
  warnings.push(...plan.problems.map((p) => `The server would refuse this folder: ${p}`));
  if (plan.files.length === 0) warnings.push("There is nothing to upload: every file is left out or skipped.");

  const doc = { dryRun: true as const, summary, wouldDo, warnings, files: filesDocument(plan, Boolean(flags.verbose)), server };
  const lines = [
    ctx.out.style.bold("Dry run: nothing was uploaded or created."),
    summary,
    "",
    `Files that would be sent (${plan.files.length}, ${size(plan.totalBytes)} before compression):`,
    ...plan.files.slice(0, LIST_FIRST).map((f) => `  ${f.path}  ${size(f.size)}`),
    ...(plan.files.length > LIST_FIRST ? [`  ... and ${plan.files.length - LIST_FIRST} more (--json lists them all)`] : []),
    "",
    `Left out: ${plan.leftOut.length} (.git, node_modules, ${toolFolder}, files that may hold secrets and what ${ignoreFileNames.join(" / ")} ignore). ${flags.verbose ? "" : "Add --verbose to see each one and its rule."}`.trimEnd(),
    ...(plan.leftOut.some((l) => l.secret)
      ? [`Left out as possible secrets (${plan.leftOut.filter((l) => l.secret).length}): ${plan.leftOut.filter((l) => l.secret).map((l) => l.path).join(", ")}. ${secretsFlag} sends them.`]
      : []),
    ...(flags.verbose ? plan.leftOut.map((l) => `  ${l.path}${l.kind === "directory" ? "/" : ""}  <- ${l.rule}`) : []),
    ...(plan.skipped.length ? ["", `Skipped: ${plan.skipped.length}`, ...plan.skipped.map((s) => `  ${s.path}  <- ${s.why}`)] : []),
    "",
    "On the server:",
    ...(server.checked ? server.plans.map((p) => `  ${p.summary}`) : ["  not checked (see the error below)"]),
    ...(server.note ? [`  ${server.note}`] : []),
    ...(warnings.length ? ["", ctx.out.style.yellow("Warnings:"), ...warnings.map((w) => `  ${w}`)] : []),
  ];
  ctx.out.result(doc, lines.join("\n"));
  if (failure) throw failure; // the shell prints it (on stderr here: the document is already out) and sets the exit code
}

// --- the command ---------------------------------------------------------------------------------------------------

export default function register(program: Command, ctx: Context): void {
  const command = program
    .command("deploy")
    .description("Deploy a folder: pack it, upload it, build it, and print the live URL")
    .argument("[dir]", "the folder to deploy (default: the current folder)")
    .option("--app <app>", "the app to deploy to, by slug or id (default: the folder's saved link, else the project's only app)")
    .option("--create", "with --app: create the app if it does not exist (never created otherwise)")
    .option("--prod", "deploy to production: the default, and the only environment today (accepted so the command printed after a failure works as written)")
    .option("--no-wait", "return as soon as the deployment is created; print its id and how to check on it")
    .option("--timeout <duration>", `stop waiting for the deployment after this long: 90s, 15m, 2h; the deployment itself carries on`, DEFAULT_TIMEOUT)
    .option("--include-secrets", "also upload the files that may hold secrets: .env files, .npmrc with a login, private keys and the like (left out by default; --dry-run lists them)")
    .option("--verbose", "with --dry-run: list every file that was left out and the rule that left it out");
  ctx.supportsDryRun(command);

  command.action(async (dirArg: string | undefined, flags: Flags) => {
    const dir = resolve(dirArg ?? ".");
    try {
      if (!statSync(dir).isDirectory()) throw new Error("not a folder");
    } catch {
      throw usageError(`"${dirArg ?? "."}" is not a folder.`, `Give the folder that holds the app, for example \`${nd} deploy ./my-app\`, or run it inside that folder.`);
    }
    if (flags.create && !flags.app) throw usageError("--create needs --app <name>: it says which app to create.", `For example \`${nd} deploy --app my-app --create\`.`);
    const timeoutMs = parseDuration(flags.timeout);

    const stored = readLink(dir);
    const link = usableLink(ctx, dir, stored);

    const plan = await planPack(dir, { includeSecrets: Boolean(flags.includeSecrets), configDir: dirname(ctx.store.path) });
    if (ctx.dryRun) return dryRun(ctx, dir, flags, plan, link);

    // Ask the server before the long part: a wrong token or app name should not cost a pack and an upload.
    const client = ctx.client();
    const target = await resolveTarget(ctx, dir, flags, link);
    if (!target.app) throw new Error("unreachable: only a dry run returns no app");
    const { app, project } = target;
    ctx.out.info(`Deploying ${dir} to app ${app.slug} (${target.how}) in production.`);

    reportPlan(ctx, plan);
    assertFits(plan);
    ctx.out.info(`Packing ${plan.files.length} file${plan.files.length === 1 ? "" : "s"} (${size(plan.totalBytes)}) ...`);

    const work = await mkdtemp(join(tmpdir(), `${nd}-deploy-`));
    let upload;
    let deployment: Deployment;
    let archiveBytes: number;
    try {
      ({ sizeBytes: archiveBytes } = await writeArchive(plan, join(work, "source.tar.gz")));
      ctx.out.info(`Uploading ${size(archiveBytes)} ...`);
      upload = await client.uploadsCreate({
        params: { project, app: app.id },
        body: { file: createReadStream(join(work, "source.tar.gz")), filename: "source.tar.gz" },
        signal: ctx.signal,
      });
      deployment = await client.deploymentsCreate({ params: { project, app: app.id }, body: { uploadId: upload.id, environment: "production" }, signal: ctx.signal });
    } finally {
      await rm(work, { recursive: true, force: true });
    }

    // Remember the app for this folder, once, so the next deploy needs no flags.
    let linked = false;
    if (stored.state === "none" && ctx.config.server) {
      try {
        mkdirSync(join(dir, toolFolder), { recursive: true });
        const { slug: projectSlug } = await client.projectsGet({ params: { project: app.projectId }, signal: ctx.signal });
        const body: Link = { version: 1, server: normalizeServerUrl(ctx.config.server), project: app.projectId, projectSlug, app: app.id, appSlug: app.slug };
        writeFileSync(linkPath(dir), `${JSON.stringify(body, null, 2)}\n`, { flag: "wx" });
        linked = true;
        ctx.out.info(`Saved ${join(toolFolder, "link.json")}: the next \`${deployCommand}\` from this folder goes to ${app.slug} with no flags. It holds ids only, no secrets. Add ${toolFolder}/ to your .gitignore if you do not want to commit it.`);
      } catch {
        ctx.out.warn(`Could not save ${join(toolFolder, "link.json")} (the deploy goes on). Pass --app ${app.slug} next time.`);
      }
    }

    const created = {
      deployment: brief(deployment),
      app: { id: app.id, slug: app.slug, createdByThisCommand: target.created },
      project,
      upload: { id: upload.id, fileCount: upload.fileCount, sizeBytes: upload.sizeBytes, uncompressedBytes: plan.totalBytes },
      link: { path: linkPath(dir), written: linked },
      next: { state: showState(deployment.id), cancel: cancelIt(deployment.id) },
    };

    if (!flags.wait) {
      return ctx.out.result(
        created,
        [
          `Deployment ${deployment.id} created (${deployment.status}) for app ${app.slug}. It is building on the server; this command did not wait.`,
          `  see where it is: ${showState(deployment.id)}`,
          `  cancel it:       ${cancelIt(deployment.id)}`,
        ].join("\n"),
      );
    }

    const stream = ctx.out.stream();
    stream.event("created", created);
    ctx.out.info(`Deployment ${deployment.id} created: following the build. Ctrl-C stops watching; it does NOT cancel the deployment.`);

    let result;
    try {
      result = await followDeployment({
        client, deploymentId: deployment.id, signal: ctx.signal, timeoutMs,
        // In text mode the build log is progress, not the result: stderr, so stdout holds only the result (the URL). --json keeps one event per line.
        onLine: (line) => (ctx.json ? printLog(stream, line, "build", true) : ctx.out.info(formatLogLine(line, "build", true))),
      });
    } catch (e) {
      // For example a token without `logs:read`: the deployment exists and carries on, so say how to reach it.
      if (!ctx.signal.aborted) ctx.out.warn(`Deployment ${deployment.id} was created and is NOT cancelled, but following it failed. Check it with \`${showState(deployment.id)}\`; cancel it with \`${cancelIt(deployment.id)}\`.`);
      throw e;
    }

    if (result.kind === "interrupted") {
      const now = result.deployment ?? deployment;
      stream.event("interrupted", { deployment: brief(now), cancelled: false, next: created.next });
      ctx.out.warn(`Stopped watching. Deployment ${deployment.id} was NOT cancelled: it keeps going on the server. Check it with \`${showState(deployment.id)}\`; cancel it with \`${cancelIt(deployment.id)}\`.`);
      throw ctx.signal.reason ?? new Error("interrupted");
    }

    if (result.kind === "gave_up") {
      const now = result.deployment ?? deployment;
      const why = result.why === "time" ? `It was still ${now.status} after ${minutes(timeoutMs)}.` : "The connection to the server's log kept dropping.";
      stream.event("timeout", { deployment: brief(now), why: result.why, cancelled: false, next: created.next });
      throw new CliError({
        code: "timed_out",
        message: `${why} Stopped waiting. Deployment ${deployment.id} was NOT cancelled and may still finish.`,
        hint: `Check it with \`${showState(deployment.id)}\`; cancel it with \`${cancelIt(deployment.id)}\`.${result.why === "time" ? ` To wait longer next time, pass --timeout (now ${minutes(timeoutMs)}).` : ""}`,
        exitCode: exitCodes.timedOut,
        detail: { deploymentId: deployment.id, status: now.status, why: result.why, next: created.next },
      });
    }

    // Judged by the deployment's status, never by how the stream ended.
    const final = result.deployment;
    const failure = final.failure;
    switch (final.status) {
      case "live": {
        const url = final.url;
        if (!url) ctx.out.warn(`Deployment ${final.id} is live but the server gave no address for it. \`${nd} apps get ${app.slug}\` shows it.`);
        stream.event("deployed", { deployment: final, url });
        if (!ctx.json) ctx.out.info(`Deployed ${final.id} to production (app ${app.slug}).`);
        return stream.end("finished", url ?? undefined);
      }
      case "cancelled": {
        const serving = failure?.servingDeploymentId ?? null;
        stream.event("cancelled", { deployment: final, failure, servingDeploymentId: serving });
        if (!ctx.json) ctx.out.info(`Deployment ${final.id} was cancelled${failure?.reason ? `: ${failure.reason}` : "."} It is not an error to fix. ${servingText(serving)}`);
        return stream.end("cancelled");
      }
      case "superseded": {
        const newer = (await client.deploymentsList({ params: { project, app: app.id }, query: { limit: 5 }, signal: ctx.signal }).catch(() => null))?.items.find((d) => d.id !== final.id) ?? null;
        const wasLive = final.steps.some((s) => s.name === "switch traffic" && s.status === "succeeded");
        stream.event("superseded", { deployment: final, wasLive, newer: newer && { id: newer.id, status: newer.status, url: newer.url } });
        throw operationFailed(
          `Deployment ${final.id} was replaced by a newer deployment${newer ? ` (${newer.id}, ${newer.status})` : ""} ${wasLive ? "after it went live" : "before it went live"}.`,
          newer?.url ? `Production now serves ${newer.id} at ${newer.url}. If you meant this version to win, run \`${deployCommand}\` again once the other deployment is done.` : `Look at \`${nd} deployments list\` to see what is serving, then run \`${deployCommand}\` again if needed.`,
          { deploymentId: final.id, status: final.status, wasLive, newer: newer && { id: newer.id, status: newer.status, url: newer.url } },
        );
      }
      default: {
        // failed (and, defensively, anything else that is not live)
        const f: DeploymentFailure | null = failure;
        const serving = f?.servingDeploymentId ?? null;
        stream.event("failed", { deployment: final, failure: f, servingDeploymentId: serving });
        const last = (f?.lastLines ?? []).slice(-10);
        throw operationFailed(
          [
            f ? `Deployment ${final.id} failed at the "${f.step}" step: ${f.reason}` : `Deployment ${final.id} ${final.status}, and the server recorded no reason.`,
            ...(last.length ? ["Last log lines:", ...last.map((l) => `  ${l}`)] : []),
            servingText(serving),
          ].join("\n"),
          f ? `${f.nextAction}${f.command && !f.nextAction.includes(f.command) ? ` Command: \`${f.command}\`` : ""}` : `Look at the log with \`${showState(final.id)}\`.`,
          { deploymentId: final.id, status: final.status, failure: f, servingDeploymentId: serving },
        );
      }
    }
  });

  helpAfter(
    command,
    [
      `${nd} deploy                        # deploy the current folder (the app is remembered after the first time)`,
      `${nd} deploy ./site --app web       # deploy another folder to the app "web"`,
      `${nd} deploy --app web --create     # create the app "web" if it is missing, then deploy`,
      `${nd} deploy --dry-run              # list what would be sent and what the server would do; send nothing`,
      `${nd} deploy --no-wait --json       # start it and return the deployment id at once`,
      `# An agent with no person present (token in ND_TOKEN, server in ND_SERVER):`,
      `${nd} deploy ./site --app web --create --json   # exit 0: the last line is {"event":"end","data":{"ok":true}}`,
    ],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.operationFailed, exitCodes.timedOut, exitCodes.conflict],
    [
      "WHAT IT DOES",
      "  Packs the folder into a .tar.gz, uploads it, creates a deployment, follows the build log to the end, and prints the URL.",
      "  Text mode: the RESULT is the URL, alone on stdout, so `url=$(nd deploy)` works. The build log (one line each, as it arrives), \"Deployed <id> ...\",",
      "  progress and hints all go to stderr. A deploy that fails, is cancelled or times out prints no URL: stdout stays empty.",
      "  (`nd logs` is the other way round: there the log IS the result and is on stdout.)",
      "  Needs a token with the `deploy` scope (and `logs:read` to follow the build; without it use --no-wait).",
      "",
      "WHICH APP",
      "  1. --app <slug or id>.  2. The link saved in <folder>/.nd/link.json by an earlier deploy.  3. The project's only app.",
      "  Otherwise exit 2 with the apps listed. The project comes from --project, ND_PROJECT, the link, or the only project you can see.",
      "  An app that does not exist is NEVER created unless you pass --create together with --app <name>; with --create an existing app is just used.",
      "  The link is written once, after the first deploy: {\"version\":1,\"server\",\"project\",\"projectSlug\",\"app\",\"appSlug\"} (ids and the server address, no secrets).",
      "  It is ignored when it is for another server. Add .nd/ to .gitignore if you do not want it in git.",
      "",
      "WHAT IS SENT",
      "  Every regular file in the folder except: .git, node_modules and .nd at any depth; files that may hold secrets unless --include-secrets (below);",
      "  this tool's own saved login, never (the config folder wherever it is, and any small .json file shaped like the config file); anything matched by .gitignore or .ndignore files in the folder and its",
      "  sub-folders (git's rules: deeper files override, .ndignore overrides .gitignore, `!pattern` re-includes; .git/info/exclude and the",
      "  global git ignore are not read). Symbolic links, sockets and devices are skipped with a warning (links are never followed out of the folder).",
      "  Inside a repository, the ignore files of the folders above (up to the repository root) apply too, as in git: deploying ./apps/web honours the root .gitignore.",
      "  Patterns are case-sensitive on Linux and not on Windows and macOS, as in git. An ignore file that cannot be read (a symbolic link, say) stops the deploy (exit 6).",
      "  Files sent from Windows have no executable bit (Windows has none): start the app with a command that does not rely on it, for example `sh ./start.sh`.",
      "  Possible secrets, left out by default because an uploaded secret is a leaked secret (the dry run and the deploy list which ones and why): .env and .env.* (but .env.example, .env.sample,",
      "  .env.template, .env.dist are sent), .envrc, .pypirc, .netrc, .pgpass, .git-credentials, .dockercfg, .htpasswd, *.key, *.p12, *.pfx, *.jks, *.keystore, *.ppk,",
      "  id_rsa*, id_dsa*, id_ecdsa*, id_ed25519* (not *.pub), credentials.json, secrets.json/.yml/.yaml, service-account*.json, client_secret*.json, terraform.tfstate,",
      "  the folders .aws, .ssh, .gnupg, .kube, .docker and .azure, a .npmrc that holds a registry login (one with only settings is sent), and a .pem unless it is a plain certificate.",
      "  --include-secrets sends all of them: a build that needs a private registry login in .npmrc needs it. Environment variables and secrets management arrive in a later version.",
      "  Limits the server enforces, checked here first (exit 6): 50,000 files, 256 MB per file, 2 GB unpacked. The upload size limit is a server",
      "  setting; if it is exceeded the server's own error is shown.",
      "",
      "ENVIRONMENTS",
      "  Only production exists today. --prod is accepted and changes nothing; leaving it out deploys to production too.",
      "  There are no preview deployments yet, and there is no --message: the deployment record has no place for one.",
      "",
      "WAITING",
      `  Follows until the deployment is live, failed, cancelled or replaced, for at most --timeout (default ${DEFAULT_TIMEOUT}: enough for an install and`,
      "  build of most apps, short enough that a stuck CI job ends). A dropped log connection is resumed. Ctrl-C stops watching only: the",
      `  deployment is NOT cancelled (\`${nd} deployments cancel <id>\` does that). After a timeout (exit 10) it is not cancelled either.`,
      "",
      "WHEN IT FAILS",
      "  Exit 7. Text: the reason, the last log lines, the next action and which deployment is still serving, on stderr. The old version keeps serving.",
      "  A cancelled deployment is reported as cancelled (exit 7, not an error to fix). A replaced one is reported as superseded (exit 7).",
      "",
      "--json: build lines and results are JSON lines on stdout, one object per line, the last one {\"event\":\"end\",\"data\":{\"reason\",\"ok\"}}:",
      "  {\"event\":\"created\",\"data\":{deployment:{id,status,url},app:{id,slug,createdByThisCommand},project,upload:{id,fileCount,sizeBytes,uncompressedBytes},link:{path,written},next:{state,cancel}}}",
      "  {\"event\":\"log\",\"data\":{timestamp,stream:\"stdout|stderr|system\",line}}   once per build line",
      "  then exactly one of:",
      "  {\"event\":\"deployed\",\"data\":{deployment:<the whole deployment>,url}}                  end: finished, ok true, exit 0",
      "  {\"event\":\"failed\",\"data\":{deployment,failure:<the whole failure>,servingDeploymentId}}  end: failed, with `error` whose detail repeats it, exit 7",
      "  {\"event\":\"cancelled\",\"data\":{deployment,failure,servingDeploymentId}}               end: cancelled, exit 7",
      "  {\"event\":\"superseded\",\"data\":{deployment,wasLive,newer}}                          end: failed, exit 7",
      "  {\"event\":\"timeout\",\"data\":{deployment,why:\"time|connection\",cancelled:false,next}}   end: failed, exit 10",
      "  {\"event\":\"interrupted\",...}  after Ctrl-C, no end line, exit 130",
      "  --no-wait prints ONE document (the `created` data). --dry-run prints ONE document: {dryRun,summary,wouldDo,warnings,files:{count,totalBytes,list,",
      "  leftOutCount,leftOut (with --verbose),skipped,ignoreFilesRead,problems},server:{checked,app,plans,note}}; if the server could not be asked,",
      "  the client-side part is still printed and the exit code is that of the server error.",
      "",
      `Exit codes here: 0 live; 2 bad folder, flag or app choice; 4 token lacks a scope; 5 app not found; 6 folder too big for the server or empty;`,
      "  7 failed, cancelled or superseded; 10 stopped waiting (not cancelled); 130 Ctrl-C.",
      `Environment: ${envNames.server}, ${envNames.token}, ${envNames.project}.`,
    ].join("\n"),
  );
}
