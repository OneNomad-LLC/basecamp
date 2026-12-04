import { cronLimits, type CronJob, type CronRun } from "@onenomad/schema/entities/cron";
import { idPrefixes, isId } from "@onenomad/schema/ids";
import type { Command } from "commander";
import { canPrompt, confirmByName, needsPrompt } from "../confirm.ts";
import { ago } from "../deployment-view.ts";
import { exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import { addPageFlags, loadPages, showPage, type PageFlags } from "../listing.ts";
import type { Context } from "../main.ts";
import { renderTable } from "../output.ts";
import { resolveAppOrOnly } from "../target-app.ts";

// Cron jobs of an app: the server calls a path of the live production version on a schedule.

interface Flags extends PageFlags {
  app?: string;
  yes?: boolean;
  tz?: string;
  timeout?: string;
  disabled?: boolean;
  enable?: boolean;
  disable?: boolean;
  schedule?: string;
  path?: string;
  reveal?: boolean;
  rotate?: boolean;
}

const targetHelp = [
  "Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal it never guesses for a change. The project comes from --project, then CAMP_PROJECT.",
  "Changing jobs needs the developer role and, for a token, the `deploy` scope.",
].join("\n");

function jobId(raw: string): string {
  if (isId(raw, idPrefixes.cronJob)) return raw;
  throw usageError(`"${raw}" is not a cron job id, which starts with crn_, so nothing was sent.`, `\`${nd} cron list\` shows the ids.`);
}

function timeout(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > cronLimits.timeoutMaxSeconds) {
    throw usageError(`--timeout must be a whole number of seconds from 1 to ${cronLimits.timeoutMaxSeconds}, not "${raw}".`, "Default: 60.");
  }
  return n;
}

const runLine = (r: CronRun | null, now: Date) => (r ? `${r.outcome}${r.statusCode ? ` ${r.statusCode}` : ""}, ${ago(r.startedAt, now)} ago` : "never run");
const changed = (verb: string, j: CronJob & { note: string | null }) =>
  [`${verb} ${j.id}: ${j.schedule} (${j.timeZone}) calls ${j.path}. ${j.enabled ? `Next run ${j.nextRunAt}.` : "It is turned off."}`, ...(j.note ? [j.note] : [])].join("\n");

export default function register(program: Command, ctx: Context): void {
  const cron = program.command("cron").description("Cron jobs of an app: the server calls a path of the live app on a schedule");
  const target = (cmd: Command): Command => cmd.option("--app <app>", "app slug or id (default: the app linked to this folder)");

  const list = target(cron.command("list").description("List the app's cron jobs with the next run and the latest outcome"))
    .action(async (opts: Flags) => {
      const { project, app } = await resolveAppOrOnly(ctx, opts.app);
      const res = await ctx.client().cronList({ params: { project, app }, signal: ctx.signal });
      if (res.items.length === 0) return ctx.out.result(res, `No cron jobs. Add one: \`${nd} cron add "*/15 * * * *" /api/cron/cleanup\``);
      const now = ctx.io.now();
      ctx.out.result(res, [
        renderTable(["ID", "SCHEDULE", "ZONE", "PATH", "NEXT RUN", "LAST RUN", "SOURCE"], res.items.map((j) => [
          j.id, j.enabled ? j.schedule : `${j.schedule} (off)`, j.timeZone, j.path, j.nextRunAt ?? "-", runLine(j.lastRun, now), j.source,
        ]), ctx.out.style),
        `${res.items.length} of ${res.limit} jobs.`,
      ].join("\n"));
    });
  helpAfter(list, [`${nd} cron list`, `${nd} cron list --app web --json`], [exitCodes.forbidden, exitCodes.notFound], targetHelp);

  const add = target(cron.command("add").description("Add a cron job: the schedule, then the path to call"))
    .argument("<schedule>", "five fields: minute hour day-of-month month day-of-week, for example \"*/15 * * * *\"")
    .argument("<path>", "the path to call with GET, for example /api/cron/cleanup")
    .option("--tz <zone>", "IANA time zone the schedule is read in (default UTC)")
    .option("--timeout <seconds>", "how long a call may take, 1 to 300 (default 60)")
    .option("--disabled", "create it turned off")
    .action(async (schedule: string, path: string, opts: Flags) => {
      const timeoutSeconds = timeout(opts.timeout);
      const { project, app } = await resolveAppOrOnly(ctx, opts.app, { guess: canPrompt(ctx) });
      const body = { schedule, path, ...(opts.tz && { timeZone: opts.tz }), ...(opts.disabled && { enabled: false }), ...(timeoutSeconds !== undefined && { timeoutSeconds }) };
      const res = await ctx.client().cronCreate({ params: { project, app }, body, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, changed("Added", res));
    });
  ctx.supportsDryRun(add);
  helpAfter(
    add,
    [`${nd} cron add "*/15 * * * *" /api/cron/cleanup`, `${nd} cron add "0 9 * * 1-5" /api/report --tz Europe/London --timeout 120`, `${nd} cron add "@daily" /api/daily --dry-run`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.conflict],
    [
      "On the schedule the server calls the path with GET on the app's live production version, with `Authorization: Bearer <CRON_SECRET>`. The app's first job makes its secret; it reaches the app with the next deploy. At most 20 jobs per app (exit 11 past that); a schedule or zone that cannot work is exit 6.",
      targetHelp,
    ].join("\n"),
  );

  const update = target(cron.command("update").description("Change a cron job's schedule, time zone, path or timeout, or turn it on or off"))
    .argument("<id>", "the job id, crn_...")
    .option("--schedule <schedule>", "new schedule")
    .option("--path <path>", "new path")
    .option("--tz <zone>", "new time zone")
    .option("--timeout <seconds>", "new timeout, 1 to 300")
    .option("--enable", "turn it on")
    .option("--disable", "turn it off")
    .action(async (raw: string, opts: Flags) => {
      if (opts.enable && opts.disable) throw usageError("--enable and --disable together say nothing, so nothing was sent.", "Pass one of them.");
      const timeoutSeconds = timeout(opts.timeout);
      const body = {
        ...(opts.schedule !== undefined && { schedule: opts.schedule }), ...(opts.path !== undefined && { path: opts.path }), ...(opts.tz !== undefined && { timeZone: opts.tz }),
        ...(timeoutSeconds !== undefined && { timeoutSeconds }), ...(opts.enable && { enabled: true }), ...(opts.disable && { enabled: false }),
      };
      if (Object.keys(body).length === 0) throw usageError("Nothing to change, so nothing was sent.", "Pass --schedule, --path, --tz, --timeout, --enable or --disable.");
      const id = jobId(raw);
      const { project, app } = await resolveAppOrOnly(ctx, opts.app, { guess: canPrompt(ctx) });
      const res = await ctx.client().cronUpdate({ params: { project, app, job: id }, body, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, changed("Updated", res));
    });
  ctx.supportsDryRun(update);
  helpAfter(
    update,
    [`${nd} cron update crn_... --schedule "0 * * * *"`, `${nd} cron update crn_... --disable`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation],
    ["Fields not given are kept. Changing the timing works out the next run from now. A job that comes from `vercel.json` is put back in step with the file by the next production deploy.", targetHelp].join("\n"),
  );

  const rm = target(cron.command("rm").description("Delete a cron job and its run history"))
    .argument("<id>", "the job id, crn_...")
    .option("--yes", "do not ask first (a terminal asks you to type the id; with no terminal it never asks)")
    .action(async (raw: string, opts: Flags) => {
      const id = jobId(raw);
      const { project, app } = await resolveAppOrOnly(ctx, opts.app, { guess: canPrompt(ctx) });
      const params = { project, app, job: id };
      const client = ctx.client();
      if (ctx.dryRun) return ctx.out.plan(await client.cronDelete({ params, dryRun: true, signal: ctx.signal }));
      if (needsPrompt(ctx, { yes: opts.yes, what: `the cron job ${id} and its run history`, command: `cron rm ${id}` })) {
        await confirmByName(ctx, { prompt: `Delete the cron job ${id} and its run history? Type its id to confirm:`, accept: [id] });
      }
      const res = await client.cronDelete({ params, signal: ctx.signal });
      ctx.out.result(res, `Deleted ${id}. A call already in progress is not stopped.`);
    });
  ctx.supportsDryRun(rm);
  helpAfter(
    rm,
    [`${nd} cron rm crn_...`, `${nd} cron rm crn_... --yes`, `${nd} cron rm crn_... --dry-run`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound],
    ["A terminal asks you to type the id; with no terminal, or with --json, it never asks and needs --yes (without it: usage error, exit 2).", targetHelp].join("\n"),
  );

  const run = target(cron.command("run").description("Call the job's path now, once, whether or not it is on"))
    .argument("<id>", "the job id, crn_...")
    .action(async (raw: string, opts: Flags) => {
      const id = jobId(raw);
      const { project, app } = await resolveAppOrOnly(ctx, opts.app, { guess: canPrompt(ctx) });
      const res = await ctx.client().cronRun({ params: { project, app, job: id }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, [`Run ${res.id}: ${res.outcome}.${res.error ? ` ${res.error}` : ""}`, `See how it ended: \`${nd} cron runs ${id}\``].join("\n"));
    });
  ctx.supportsDryRun(run);
  helpAfter(
    run,
    [`${nd} cron run crn_...`, `${nd} cron run crn_... --dry-run`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound],
    ["Answers at once with the run, `running` until the app answers. If the previous run is still going or the app has no live version, the run is recorded as `skipped` and says why.", targetHelp].join("\n"),
  );

  const runs = addPageFlags(target(cron.command("runs").description("A job's runs, newest first: time, outcome, status, duration")))
    .argument("<id>", "the job id, crn_...")
    .action(async (raw: string, opts: Flags) => {
      const id = jobId(raw);
      const { project, app } = await resolveAppOrOnly(ctx, opts.app);
      const client = ctx.client();
      const page = await loadPages(opts, (query) => client.cronRuns({ params: { project, app, job: id }, query, signal: ctx.signal }));
      showPage(ctx, page, [
        { header: "STARTED", value: (r: CronRun) => r.startedAt },
        { header: "OUTCOME", value: (r) => r.outcome },
        { header: "STATUS", value: (r) => (r.statusCode === null ? "-" : String(r.statusCode)) },
        { header: "DURATION", value: (r) => (r.durationMs === null ? "-" : `${r.durationMs} ms`) },
        { header: "TRIGGER", value: (r) => r.trigger },
        { header: "NOTE", value: (r) => r.error ?? "" },
      ], { empty: "No runs yet.", command: `cron runs ${id}` });
    });
  helpAfter(
    runs,
    [`${nd} cron runs crn_...`, `${nd} cron runs crn_... --all --json`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound],
    ["Runs are kept 30 days. `missed` means the server was not running when it was due; nothing is made up afterwards.", targetHelp].join("\n"),
  );

  const secret = target(cron.command("secret").description("The app's CRON_SECRET: how it is used, and its value with --reveal"))
    .option("--reveal", "print the value (needs a project admin, the owner, or a token with `secrets:read`; the view is recorded in the audit log)")
    .option("--rotate", "make a new secret; it reaches the app with the next deploy")
    .action(async (opts: Flags) => {
      const { project, app } = await resolveAppOrOnly(ctx, opts.app, { guess: canPrompt(ctx) });
      const client = ctx.client();
      if (opts.rotate) {
        const res = await client.cronSecretRotate({ params: { project, app }, dryRun: ctx.dryRun, signal: ctx.signal });
        if ("dryRun" in res) return ctx.out.plan(res);
        const { secret: value, ...rest } = res;
        ctx.out.result(opts.reveal ? res : rest, [`Made a new secret.${opts.reveal ? ` ${value}` : ""}`, res.note, ...(opts.reveal ? [] : [`Show it with \`${nd} cron secret --reveal\`.`])].join("\n"));
        return;
      }
      if (!opts.reveal) {
        ctx.out.result({ revealed: false }, [
          "CRON_SECRET is the app's cron secret: the server sends it as `Authorization: Bearer <value>` on every cron call, and the app should check it.",
          `Print the value: \`${nd} cron secret --reveal\` (it is recorded in the audit log). Make a new one: \`${nd} cron secret --rotate\`.`,
        ].join("\n"));
        return;
      }
      const res = await client.cronSecretGet({ params: { project, app }, signal: ctx.signal });
      ctx.out.result(res, [res.secret, res.note].join("\n"));
    });
  ctx.supportsDryRun(secret);
  helpAfter(
    secret,
    [`${nd} cron secret`, `${nd} cron secret --reveal`, `${nd} cron secret --rotate --dry-run`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound],
    ["Without --reveal the value is not printed. It is the same value the app reads from `CRON_SECRET`; a new one reaches the app with its next deploy, and until then the platform keeps sending the old one. Not found until the app has had a cron job. Needs a project admin, the owner, or `secrets:read`.", targetHelp].join("\n"),
  );
}
