import { isActiveRollout, type Rollout, type RolloutSettings, type RolloutStage } from "@onenomad/schema/entities/rollout";
import { idPrefixes, isId } from "@onenomad/schema/ids";
import type { Command } from "commander";
import { canPrompt } from "../confirm.ts";
import { CliError, exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import type { Context } from "../main.ts";
import { renderTable } from "../output.ts";
import { resolveAppOrOnly } from "../target-app.ts";

// Rolling releases (task 10.5): a production deploy goes out in stages, both versions serve while it runs, and a rise of 5xx rolls it back.

interface Flags { app?: string; enable?: boolean; disable?: boolean; auto?: boolean; manual?: boolean; stages?: string; complete?: boolean }

const targetHelp = [
  "Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal a change never guesses. The project comes from --project, then CAMP_PROJECT.",
  "Reading needs any role. Changing settings and holding, resuming, promoting or aborting need the admin role and, for a token, the `deploy` scope.",
].join("\n");

function stagesOf(raw: string): RolloutStage[] {
  return raw.split(",").map((part) => {
    const [percent, wait, extra] = part.trim().split(":").map(Number);
    if (!Number.isInteger(percent) || !Number.isInteger(wait) || extra !== undefined) throw usageError(`"${part}" is not a stage: write it as <percent>:<minutes>, for example 10:5.`, `--stages "10:5,50:10" is 10% for 5 minutes, then 50% for 10.`);
    return { percent: percent!, waitMinutes: wait! };
  });
}

const stagesText = (s: RolloutStage[]): string => s.map((x) => `${x.percent}% for ${x.waitMinutes} min`).join(", ");
const settingsText = (s: RolloutSettings): string => s.enabled
  ? `Rolling releases are on: ${stagesText(s.stages)}, then everyone. ${s.autoAdvance ? "Each stage moves on by itself." : "A release waits at its first stage until you promote it."}`
  : "Rolling releases are off: a deploy switches all traffic at once.";
const releaseLine = (r: Rollout): string => {
  const rate = r.errorRate === null ? `${r.errors}/${r.requests} 5xx so far` : `${(r.errorRate * 100).toFixed(1)}% 5xx of ${r.requests}`;
  return `${r.id} ${r.status.replace("_", " ")}: ${r.percent}% on ${r.deploymentId} (stage ${r.stageIndex + 1} of ${r.stages.length}; ${rate})${r.nextAdvanceAt ? `, next stage ${r.nextAdvanceAt}` : ""}${r.reason ? `. ${r.reason}` : ""}`;
};

export default function register(program: Command, ctx: Context): void {
  const rollout = program.command("rollout").description("Rolling releases: send a production deploy out in stages, hold, promote or abort it");
  const target = (cmd: Command): Command => cmd.option("--app <app>", "app slug or id (default: the app linked to this folder)");

  const list = target(rollout.command("list").description("List the app's releases, newest first"))
    .action(async (opts: Flags) => {
      const { project, app } = await resolveAppOrOnly(ctx, opts.app);
      const res = await ctx.client().rolloutsList({ params: { project, app }, signal: ctx.signal });
      if (res.items.length === 0) return ctx.out.result(res, `No releases. Turn rolling releases on: \`${nd} rollout settings --enable\``);
      ctx.out.result(res, renderTable(["ID", "STATUS", "NEW VERSION", "SHARE", "STAGE", "5XX", "STARTED"], res.items.map((r) => [
        r.id, r.status.replace("_", " "), r.deploymentId, `${r.percent}%`, `${r.stageIndex + 1}/${r.stages.length}`, r.errorRate === null ? `${r.errors}/${r.requests}` : `${(r.errorRate * 100).toFixed(1)}%`, r.createdAt,
      ]), ctx.out.style));
    });
  helpAfter(list, [`${nd} rollout list`, `${nd} rollout list --app web --json`], [exitCodes.forbidden, exitCodes.notFound], targetHelp);

  const settings = target(rollout.command("settings").description("Show the app's rolling release settings, or change them"))
    .option("--enable", "release production deploys in stages").option("--disable", "switch all traffic at once, as before")
    .option("--auto", "each stage moves on by itself after its wait").option("--manual", "a release waits at its first stage until promoted")
    .option("--stages <stages>", "the stages as <percent>:<minutes>, comma separated, rising; the release completes after the last (for example 10:5,50:5)")
    .action(async (opts: Flags) => {
      if (opts.enable && opts.disable) throw usageError("--enable and --disable together say nothing, so nothing was sent.");
      if (opts.auto && opts.manual) throw usageError("--auto and --manual together say nothing, so nothing was sent.");
      const body = { ...((opts.enable || opts.disable) && { enabled: !!opts.enable }), ...((opts.auto || opts.manual) && { autoAdvance: !!opts.auto }), ...(opts.stages !== undefined && { stages: stagesOf(opts.stages) }) };
      const changing = Object.keys(body).length > 0;
      const { project, app } = await resolveAppOrOnly(ctx, opts.app, changing ? { guess: canPrompt(ctx) } : {});
      const client = ctx.client();
      if (!changing) { const res = await client.rolloutsSettingsGet({ params: { project, app }, signal: ctx.signal }); return ctx.out.result(res, settingsText(res)); }
      const res = await client.rolloutsSettingsUpdate({ params: { project, app }, body, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, settingsText(res));
    });
  ctx.supportsDryRun(settings);
  helpAfter(settings, [`${nd} rollout settings`, `${nd} rollout settings --enable --stages 10:5,50:10`, `${nd} rollout settings --manual --dry-run`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation],
    ["Applies to the next production deploy. While a release runs, both versions serve: each visitor stays on one (a cookie). If the new version's 5xx rate is over 5% with at least 20 requests in a stage, it rolls back by itself; that needs the access log (request metrics) on.", targetHelp].join("\n"));

  /** hold, resume, promote, abort: the release is the one named, else the app's running one. */
  const act = (verb: "hold" | "resume" | "promote" | "abort", description: string, extra?: (cmd: Command) => Command) => {
    const cmd = extra ?? ((c: Command) => c);
    const c = target(cmd(rollout.command(verb).description(description)).argument("[id]", "the release id, rol_... (default: the app's running release)"))
      .action(async (raw: string | undefined, opts: Flags) => {
        if (raw !== undefined && !isId(raw, idPrefixes.rollout)) throw usageError(`"${raw}" is not a release id, which starts with rol_, so nothing was sent.`, `\`${nd} rollout list\` shows the ids.`);
        const { project, app } = await resolveAppOrOnly(ctx, opts.app, { guess: canPrompt(ctx) });
        const client = ctx.client();
        const id = raw ?? (await client.rolloutsList({ params: { project, app }, signal: ctx.signal })).items.find((r) => isActiveRollout(r.status))?.id;
        if (!id) throw new CliError({ code: "not_found", message: "This app has no running release.", hint: `\`${nd} rollout list\` shows the past ones.`, exitCode: exitCodes.notFound });
        const params = { project, app, rollout: id };
        const call = { dryRun: ctx.dryRun, signal: ctx.signal };
        const res = verb === "hold" ? await client.rolloutsHold({ params, ...call })
          : verb === "resume" ? await client.rolloutsResume({ params, ...call })
          : verb === "abort" ? await client.rolloutsAbort({ params, ...call })
          : await client.rolloutsPromote({ params, body: opts.complete ? { complete: true } : {}, ...call });
        if ("dryRun" in res) return ctx.out.plan(res);
        ctx.out.result(res, releaseLine(res));
      });
    ctx.supportsDryRun(c);
    return c;
  };
  helpAfter(act("hold", "Hold the release where it is: both versions keep their share and the stage stops advancing (the 5xx rule still applies)"),
    [`${nd} rollout hold`, `${nd} rollout hold rol_... --dry-run`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.conflict], targetHelp);
  helpAfter(act("resume", "Resume a held release: the current stage's wait starts again"), [`${nd} rollout resume`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.conflict], targetHelp);
  helpAfter(act("promote", "Move the release to its next stage (the last one ends it), or send everyone to the new version now with --complete", (c) => c.option("--complete", "skip the stages left: everyone goes to the new version and the old one stops")),
    [`${nd} rollout promote`, `${nd} rollout promote --complete`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.conflict], targetHelp);
  helpAfter(act("abort", "Abort the release: everyone goes back to the old version and the new one stops"), [`${nd} rollout abort`, `${nd} rollout abort --dry-run`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.conflict], targetHelp);
}
