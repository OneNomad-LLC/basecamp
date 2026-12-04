import { deploymentStatuses, type Deployment } from "@onenomad/schema/entities/deployment";
import type { Command } from "commander";
import { brief, cancelIt, followToOutcome, showState } from "../deploy-outcome.ts";
import { actorLabel, ago, deploymentIdArg, describeDeployment, kindLabel, refLabel } from "../deployment-view.ts";
import { exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import { addPageFlags, loadPages, showPage, type PageFlags } from "../listing.ts";
import type { Context } from "../main.ts";
import { resolveProject } from "../resolve.ts";
import { resolveAppOrOnly } from "../target-app.ts";
import { parseDuration } from "./deploy.ts";

const projectNote = "The project comes from --project, then CAMP_PROJECT; with neither, the only project you can see is used. With no app named, the only app in the project is used.";

export default function register(program: Command, ctx: Context): void {
  const deployments = program.command("deployments").description("List deployments, show one (with why it failed), build one again, or cancel one that is still running");

  const list = addPageFlags(
    deployments
      .command("list")
      .description("List an app's deployments, newest first: status, age, who made it, ref and the address of the live one")
      .argument("[app]", "app slug or id (or give --app)")
      .option("--app <app>", "app slug or id")
      .option("--status <status>", `only deployments in this state: ${deploymentStatuses.join(", ")}`),
  ).action(async (appArg: string | undefined, opts: PageFlags & { app?: string; status?: string }) => {
    if (appArg !== undefined && opts.app !== undefined && appArg !== opts.app) {
      throw usageError(`Two different apps were named (${appArg} and ${opts.app}).`, `Name the app once: \`${nd} deployments list ${opts.app}\`.`);
    }
    const status = opts.status === undefined ? undefined : deploymentStatuses.find((s) => s === opts.status);
    if (opts.status !== undefined && !status) {
      throw usageError(`--status must be one of ${deploymentStatuses.join(", ")}, not "${opts.status}".`, `For example \`${nd} deployments list --status failed\`.`);
    }
    const { project, app } = await resolveAppOrOnly(ctx, appArg ?? opts.app);
    const client = ctx.client();
    const page = await loadPages(opts, (query) => client.deploymentsList({ params: { project, app }, query: { ...query, ...(status && { status }) }, signal: ctx.signal }));
    const now = ctx.now();
    showPage(
      ctx,
      page,
      [
        { header: "ID", value: (d: Deployment) => d.id },
        { header: "STATUS", value: (d: Deployment) => (d.status === "live" ? "live (serving)" : d.status) },
        { header: "KIND", value: (d: Deployment) => kindLabel(d) },
        { header: "AGE", value: (d: Deployment) => ago(d.createdAt, now) },
        { header: "BY", value: (d: Deployment) => actorLabel(d.createdBy) },
        { header: "REF", value: (d: Deployment) => refLabel(d) },
        { header: "URL", value: (d: Deployment) => d.url ?? "-" },
      ],
      { empty: status ? `No ${status} deployments.` : `No deployments yet. Deploy the app: ${nd} deploy --prod`, command: `deployments list${appArg ?? opts.app ? ` ${appArg ?? opts.app}` : ""}${status ? ` --status ${status}` : ""}` },
    );
  });
  helpAfter(
    list,
    [`${nd} deployments list`, `${nd} deployments list web --status failed`, `${nd} deployments list --app web --all --json`],
    [exitCodes.usage, exitCodes.notFound],
    `KIND is "rollback" for a deployment made by \`${nd} rollback\` (its build was skipped) and "build" otherwise. The one marked "live (serving)" is what visitors get now.\n--json prints the API's page: { "items": [...], "nextCursor": ... }.\n${projectNote}`,
  );

  helpAfter(
    deployments
      .command("get")
      .description("Show one deployment: status, the four steps and how long each took, its address, who made it and, if it failed, why and what to do")
      .argument("<id>", "deployment id (dep_...)")
      .action(async (id: string) => {
        const d = await ctx.client().deploymentsGet({ params: { deployment: deploymentIdArg(id) }, signal: ctx.signal });
        ctx.out.result(d, describeDeployment(d, ctx.now()));
      }),
    [`${nd} deployments get dep_...`, `${nd} deployments get dep_... --json`],
    [exitCodes.usage, exitCodes.notFound, exitCodes.validation],
    `A failed deployment carries its diagnosis: the failing step, a stable \`kind\`, the reason, the last lines of output, the next action, one command that fixes it when there is one, and which deployment is still serving. In --json it is the API's \`failure\` object.`,
  );

  const redeploy = deployments
    .command("redeploy")
    .description("Build an earlier deployment's source again with the app's current settings, without uploading anything")
    .argument("<id>", "the earlier deployment (dep_...), whose source the server still keeps")
    .option("--no-wait", "return as soon as the deployment is created; print its id and how to check on it")
    .option("--timeout <duration>", "stop waiting for the deployment after this long: 90s, 15m, 2h; the deployment itself carries on", "15m")
    .action(async (id: string, flags: { wait: boolean; timeout: string }) => {
      const timeoutMs = parseDuration(flags.timeout);
      const client = ctx.client();
      const from = await client.deploymentsGet({ params: { deployment: deploymentIdArg(id) }, signal: ctx.signal });
      const project = await resolveProject(ctx);
      const app = await client.appsGet({ params: { project, app: from.appId }, signal: ctx.signal });
      const res = await client.deploymentsCreate({ params: { project, app: app.id }, body: { fromDeploymentId: from.id }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.info(`Deploying the source of ${from.id} to app ${app.slug} in production, with the app's settings as they are now.`);
      const created = { deployment: brief(res), app: { id: app.id, slug: app.slug }, project, redeployedFrom: from.id, next: { state: showState(res.id), cancel: cancelIt(res.id) } };
      if (!flags.wait) {
        return ctx.out.result(created, [`Deployment ${res.id} created (${res.status}) for app ${app.slug}. It is building on the server; this command did not wait.`, `  see where it is: ${created.next.state}`, `  cancel it:       ${created.next.cancel}`].join("\n"));
      }
      const stream = ctx.out.stream();
      stream.event("created", created);
      ctx.out.info(`Deployment ${res.id} created: following the build. Ctrl-C stops watching; it does NOT cancel the deployment.`);
      await followToOutcome(ctx, { client, project, app, deployment: res, timeoutMs, created, stream });
    });
  ctx.supportsDryRun(redeploy);
  helpAfter(
    redeploy,
    [`${nd} deployments redeploy dep_...`, `${nd} deployments redeploy dep_... --no-wait --json`, `${nd} deployments redeploy dep_... --dry-run`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.operationFailed, exitCodes.timedOut, exitCodes.conflict],
    `Needs the \`deploy\` scope. It builds the source the server kept for that deployment (the live version, the ones that can be rolled back to and recent failures) again, so a changed setting or a fixed environment takes effect without sending the folder. The old image is not reused: for that, \`${nd} rollback\`. When the source has been removed the server answers 409 and the command exits 11: deploy the folder again with \`${nd} deploy --prod\`. Follows the build as \`${nd} deploy\` does and prints the same events with --json.
${projectNote}`,
  );

  const cancel = deployments
    .command("cancel")
    .description("Cancel a deployment that is still queued, building or starting. Traffic stays on the current version")
    .argument("<id>", "deployment id (dep_...)")
    .action(async (id: string) => {
      const res = await ctx.client().deploymentsCancel({ params: { deployment: deploymentIdArg(id) }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      const serving = res.failure?.servingDeploymentId;
      ctx.out.result(
        res,
        [`Cancelled deployment ${res.id} (${res.status}).`, ...(serving ? [`Traffic stays on deployment ${serving}.`] : []), `Check it with \`${nd} deployments get ${res.id}\`.`].join("\n"),
      );
    });
  ctx.supportsDryRun(cancel);
  helpAfter(
    cancel,
    [`${nd} deployments cancel dep_...`, `${nd} deployments cancel dep_... --dry-run`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.conflict],
    `Needs the \`deploy\` scope. A deployment that already ended (live, failed, superseded or cancelled) cannot be cancelled: the server answers with its state and the command exits 11.`,
  );
}
