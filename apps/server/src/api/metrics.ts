import { and, eq } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { routes } from "@onenomad/schema/routes/registry";
import { filterVisibleProjectIds, loadMemberProjectIds } from "../auth/authorize.ts";
import type { Db } from "../db/client.ts";
import { environment, project } from "../db/schema.ts";
import type { Registrar } from "../http/handle.ts";
import { appMetrics, overviewMetrics, type EnvSelect } from "../metrics/store.ts";
import { findProjectAndApp } from "../projects/lookup.ts";

// Request metrics (task 9.1): what the metrics follower in src/metrics/ wrote. Members read their projects' apps.

/** `production` (the default), `preview`, `all`, or one environment of the app. */
async function selectEnvironment(db: Db, appId: string | null, which: string | undefined): Promise<EnvSelect> {
  if (which === undefined || which === "production" || which === "preview" || which === "all") return which ?? "production";
  const [row] = await db.select({ id: environment.id }).from(environment).where(and(eq(environment.id, which), appId ? eq(environment.appId, appId) : undefined));
  if (!row) throw new ApiException(apiError("not_found"));
  return { environmentId: row.id };
}

export default (handle: Registrar) => {
  handle(routes.metricsApp, async (ctx) => {
    const { db, clock } = ctx.deps;
    const { project: proj, app: theApp } = await findProjectAndApp(db, ctx.principal!.organisationId, ctx.params.project, ctx.params.app);
    await ctx.authorize({ organisationId: theApp.organisationId, projectId: proj.id });
    return appMetrics(db, theApp.id, await selectEnvironment(db, theApp.id, ctx.query.environment), ctx.query.range, clock());
  });

  // No path parameter, so the shell has nothing to authorise by: the projects are narrowed to the ones the caller can see, like the project list.
  handle(routes.metricsOverview, async (ctx) => {
    const { db, clock } = ctx.deps;
    const principal = ctx.principal!;
    const all = await db.select({ id: project.id, slug: project.slug, name: project.name }).from(project).where(eq(project.organisationId, principal.organisationId));
    const visible = new Set(filterVisibleProjectIds(principal, all.map((p) => p.id), await loadMemberProjectIds(db, principal)));
    return overviewMetrics(db, all.filter((p) => visible.has(p.id)), await selectEnvironment(db, null, ctx.query.environment), ctx.query.range, clock());
  });
};
