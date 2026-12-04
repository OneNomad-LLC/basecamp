import { and, eq, inArray } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { routes } from "@onenomad/schema/routes/registry";
import { app, environment } from "../db/schema.ts";
import type { Registrar } from "../http/handle.ts";
import { findProject, findProjectAndApp } from "../projects/lookup.ts";
import { appSeries, hostSeries, latestOfApps, type EnvFilter } from "../usage/store.ts";

// Usage (F25): what the sampler in src/usage/ wrote. Members read their projects' apps; the host's own figures are the owner's.

export default (handle: Registrar) => {
  handle(routes.usageApp, async (ctx) => {
    const { db, clock } = ctx.deps;
    const { project: proj, app: theApp } = await findProjectAndApp(db, ctx.principal!.organisationId, ctx.params.project, ctx.params.app);
    await ctx.authorize({ organisationId: theApp.organisationId, projectId: proj.id });
    const which = ctx.query.environment ?? "production";
    let env: EnvFilter;
    if (which === "all") env = "all";
    else {
      const [row] = await db.select({ id: environment.id }).from(environment)
        .where(and(eq(environment.appId, theApp.id), which === "production" ? eq(environment.kind, "production") : eq(environment.id, which)));
      // An app that never deployed has no production yet: an empty series, not an error.
      if (!row && which !== "production") throw new ApiException(apiError("not_found"));
      env = { environmentId: row?.id ?? "" };
    }
    return appSeries(db, theApp.id, env, ctx.query.range, clock());
  });

  handle(routes.usageProject, async (ctx) => {
    const { db, clock } = ctx.deps;
    const proj = await findProject(db, ctx.principal!.organisationId, ctx.params.project);
    await ctx.authorize({ organisationId: proj.organisationId, projectId: proj.id });
    const apps = await db.select({ id: app.id, slug: app.slug }).from(app).where(eq(app.projectId, proj.id)).orderBy(app.slug);
    const prod = apps.length === 0 ? [] : await db.select({ id: environment.id, appId: environment.appId }).from(environment)
      .where(and(eq(environment.kind, "production"), inArray(environment.appId, apps.map((a) => a.id))));
    const prodOf = new Map(prod.map((e) => [e.appId, e.id]));
    const latest = await latestOfApps(db, apps.map((a) => ({ id: a.id, productionId: prodOf.get(a.id) ?? null })), clock());
    return { items: apps.map((a) => ({ appId: a.id as never, appSlug: a.slug, latest: latest.get(a.id) ?? null })) };
  });

  // The shell has already authorised this one: no path parameter, so no project, and `routeRoles` says owner.
  handle(routes.usageHost, async (ctx) => hostSeries(ctx.deps.db, ctx.query.range, ctx.deps.clock()));
};
