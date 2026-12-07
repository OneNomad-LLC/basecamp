import type { EnvironmentView } from "@onenomad/schema/entities/environment";
import type { Command } from "commander";
import { canPrompt, confirmByName, needsPrompt } from "../confirm.ts";
import { CliError, exitCodes } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import type { Context } from "../main.ts";
import { renderTable } from "../output.ts";
import { resolveAppOrOnly } from "../target-app.ts";

// The previews of an app: one environment per branch, made by `deploy --preview <branch>` (or by a push, once GitHub is wired up).

interface Flags {
  app?: string;
  yes?: boolean;
}

const targetHelp = [
  "Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal it never guesses for a change. The project comes from --project, then CAMP_PROJECT.",
  "A developer may list and remove previews; a token needs the `deploy` scope to remove one.",
].join("\n");

export default function register(program: Command, ctx: Context): void {
  const previews = program.command("previews").description("Previews of an app: one environment per branch, each with its own address");
  const target = (cmd: Command): Command => cmd.option("--app <app>", "app slug or id (default: the app linked to this folder)");

  const list = target(previews.command("list").description("List the app's previews with their address and live deployment"))
    .action(async (opts: Flags) => {
      const { project, app } = await resolveAppOrOnly(ctx, opts.app);
      const res = await ctx.client().environmentsList({ params: { project, app }, signal: ctx.signal });
      const items = res.items.filter((e) => e.kind === "preview");
      if (items.length === 0) return ctx.out.result({ items }, `No previews. Make one: \`${nd} deploy --preview <branch>\``);
      ctx.out.result({ items }, renderTable(["BRANCH", "URL", "LIVE", "UPDATED"], items.map((e) => [e.branch ?? "", e.url ?? "(not live)", e.liveDeploymentId ?? "-", e.updatedAt]), ctx.out.style));
    });
  helpAfter(list, [`${nd} previews list`, `${nd} previews list --app web --json`], [exitCodes.forbidden, exitCodes.notFound], [
    "One row per branch that was deployed: its address while a deployment is live, that deployment, and when the environment last changed. Production is not listed (see `apps get`). --json: {items:[{id,kind,branch,url,liveDeploymentId,updatedAt,createdAt,...}]}.",
    targetHelp,
  ].join("\n"));

  const rm = target(previews.command("rm").description("Remove a preview: it stops answering at once"))
    .argument("<branch>", "the branch, as it was given to `deploy --preview`")
    .option("--yes", "do not ask first (a terminal asks you to type the branch; with no terminal it never asks)")
    .action(async (branch: string, opts: Flags) => {
      const { project, app } = await resolveAppOrOnly(ctx, opts.app, { guess: canPrompt(ctx) });
      const client = ctx.client();
      const found = (await client.environmentsList({ params: { project, app }, signal: ctx.signal })).items.find((e: EnvironmentView) => e.kind === "preview" && e.branch === branch);
      if (!found) {
        throw new CliError({
          code: "not_found", message: `This app has no preview for branch "${branch}".`, exitCode: exitCodes.notFound,
          hint: `\`${nd} previews list\` shows the branches that have one. Nothing was removed.`, detail: { branch },
        });
      }
      const params = { project, app, environment: found.id };
      if (ctx.dryRun) return ctx.out.plan(await client.environmentsRemove({ params, dryRun: true, signal: ctx.signal }));
      if (needsPrompt(ctx, { yes: opts.yes, what: `the preview of ${branch}`, command: `previews rm ${branch}` })) {
        await confirmByName(ctx, { prompt: `Remove the preview of ${branch}? Its containers, images and logs go, and ${found.url ?? "its address"} stops answering. Type the branch to confirm:`, accept: [branch] });
      }
      const res = await client.environmentsRemove({ params, signal: ctx.signal });
      ctx.out.result({ ...res, branch }, `Removed the preview of ${branch}. Production is not affected.`);
    });
  ctx.supportsDryRun(rm);
  helpAfter(rm, [`${nd} previews rm feature/login`, `${nd} previews rm feature/login --yes`, `${nd} previews rm feature/login --dry-run`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound], [
    "Stops the preview's containers and removes its route, images, logs, sources and deployments. Its variables are shared by every preview and stay. A terminal asks you to type the branch; with no terminal, or with --json, it never asks and needs --yes (without it: usage error, exit 2). Removing is the same as never having deployed that branch: deploy it again and it comes back at the same address.",
    targetHelp,
  ].join("\n"));
}
