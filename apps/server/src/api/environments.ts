import { and, eq } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { routes } from "@onenomad/schema/routes/registry";
import { deployment, environment } from "../db/schema.ts";
import type { Registrar } from "../http/handle.ts";
import { findProjectAndApp } from "../projects/lookup.ts";
import { listEnvironments, removePreviewEnvironment } from "../projects/previews.ts";

// An app's environments (task 2.9): the list, and the removal of a preview. A preview is made by deploying to its branch
// (`deploymentsCreate` with `preview`), and by the GitHub webhooks.

export default (handle: Registrar) => {
  handle(routes.environmentsList, async (ctx) => {
    const { project: proj, app: theApp } = await findProjectAndApp(ctx.deps.db, ctx.principal!.organisationId, ctx.params.project, ctx.params.app);
    await ctx.authorize({ organisationId: theApp.organisationId, projectId: proj.id });
    return { items: await listEnvironments(ctx.deps, theApp) };
  });

  handle(routes.environmentsRemove, async (ctx) => {
    const { db } = ctx.deps;
    const { project: proj, app: theApp } = await findProjectAndApp(db, ctx.principal!.organisationId, ctx.params.project, ctx.params.app);
    const principal = await ctx.authorize({ organisationId: theApp.organisationId, projectId: proj.id });
    const [env] = await db.select().from(environment).where(and(eq(environment.id, ctx.params.environment), eq(environment.appId, theApp.id)));
    if (!env) throw new ApiException(apiError("not_found"));
    if (env.kind !== "preview") {
      throw new ApiException(apiError("conflict", { reason: "not_a_preview", environment: env.kind }, {
        message: "Production cannot be removed on its own.",
        hint: "Only a preview can be removed. To remove the app with its production, delete the app.",
      }));
    }
    const where = `${proj.slug}/${theApp.slug}`;
    if (ctx.dryRun) {
      const n = (await db.select({ id: deployment.id }).from(deployment).where(eq(deployment.environmentId, env.id))).length;
      return ctx.plan({
        summary: `Would remove the preview of branch ${env.branch} of ${where}.`,
        wouldDo: [
          { action: "stop work in progress and remove the preview's route and containers", target: where, detail: { branch: env.branch } },
          { action: "remove its images, logs and sources, its deployments and the environment", target: where, detail: { deployments: n } },
        ],
        warnings: ["Production and the app's other previews are not touched. The preview's address stops answering."],
      });
    }
    await removePreviewEnvironment({ db, config: ctx.deps.config, log: ctx.deps.log }, theApp, env, { by: principal, projectId: proj.id, ip: ctx.ip });
    return { id: env.id as `env_${string}`, deleted: true as const };
  });
};
