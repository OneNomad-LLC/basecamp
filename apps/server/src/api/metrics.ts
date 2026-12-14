import { routes } from "@onenomad/schema/routes/registry";
import { visibleProjects } from "../auth/authorize.ts";
import type { Registrar } from "../http/handle.ts";
import { selectEnvironment } from "../metrics/select.ts";
import { appMetrics, overviewMetrics } from "../metrics/store.ts";
import { uptime } from "../metrics/uptime.ts";
import { findProjectAndApp } from "../projects/lookup.ts";

// Request metrics (task 9.1): what the metrics follower in src/metrics/ wrote. Members read their projects' apps.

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
    return overviewMetrics(db, await visibleProjects(db, ctx.principal!), await selectEnvironment(db, null, ctx.query.environment), ctx.query.range, clock());
  });

  handle(routes.metricsUptime, async (ctx) => {
    const { db, clock } = ctx.deps;
    return uptime(db, await visibleProjects(db, ctx.principal!), ctx.query.range, clock());
  });
};
