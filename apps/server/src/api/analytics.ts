import { eq } from "drizzle-orm";
import { analyticsFilterKeys } from "@onenomad/schema/entities/analytics";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { routes } from "@onenomad/schema/routes/registry";
import { app } from "../db/schema.ts";
import { visibleProjects } from "../auth/authorize.ts";
import { recordAudit, routeAuditAction } from "../audit.ts";
import { appAnalytics, overviewAnalytics, scriptTag } from "../analytics/store.ts";
import type { Registrar } from "../http/handle.ts";
import { selectEnvironment } from "../metrics/select.ts";
import { findProjectAndApp } from "../projects/lookup.ts";
import { serverDial } from "../proxy/caddy.ts";

// Web Analytics (task 10.6): the switch, and the figures the intake (src/analytics/intake.ts) collected. Members read their projects' apps; a developer turns it on.

export default (handle: Registrar) => {
  handle(routes.analyticsApp, async (ctx) => {
    const { db, clock } = ctx.deps;
    const { project: proj, app: theApp } = await findProjectAndApp(db, ctx.principal!.organisationId, ctx.params.project, ctx.params.app);
    await ctx.authorize({ organisationId: theApp.organisationId, projectId: proj.id });
    const filters = Object.fromEntries(analyticsFilterKeys.filter((k) => ctx.query[k] !== undefined).map((k) => [k, ctx.query[k]!]));
    return appAnalytics(db, { id: theApp.id, enabled: theApp.analyticsEnabled }, await selectEnvironment(db, theApp.id, ctx.query.environment), ctx.query.range, filters, ctx.query.limit, clock());
  });

  // No path parameter: the projects are narrowed to the ones the caller can see, as insightsOverview does.
  handle(routes.analyticsOverview, async (ctx) => {
    const { db, clock } = ctx.deps;
    return overviewAnalytics(db, await visibleProjects(db, ctx.principal!), await selectEnvironment(db, null, ctx.query.environment), ctx.query.range, clock());
  });

  handle(routes.analyticsSet, async (ctx) => {
    const { db } = ctx.deps;
    const { project: proj, app: theApp } = await findProjectAndApp(db, ctx.principal!.organisationId, ctx.params.project, ctx.params.app);
    const principal = await ctx.authorize({ organisationId: theApp.organisationId, projectId: proj.id });
    const { enabled } = ctx.body;
    if (enabled && !serverDial()) {
      throw new ApiException(apiError("conflict", { reason: "analytics_unavailable" }, {
        message: "This server does not know its own address for the proxy, so Web Analytics cannot be routed.",
        hint: "The server was installed before Web Analytics existed. Run the upgrade (`camp-admin upgrade --version <version>`, or the installer again) so that the server is given CAMP_SERVER_DIAL, then turn it on.",
      }));
    }
    const target = `${proj.slug}/${theApp.slug}`;
    if (ctx.dryRun) {
      return ctx.plan({
        summary: enabled === theApp.analyticsEnabled ? `Web Analytics is already ${enabled ? "on" : "off"} for ${target}.` : `Would turn Web Analytics ${enabled ? "on" : "off"} for ${target}.`,
        wouldDo: enabled === theApp.analyticsEnabled ? [] : [{ action: enabled ? "let the server take page views for the app (/_basecamp/* on every address already goes to the server)" : "refuse page views for the app", target }],
        warnings: enabled ? ["The app's pages must carry the script tag (or the @onenomad/insights component) for any page view to be sent."] : [],
      });
    }
    const row = await db.transaction(async (tx) => {
      const [updated] = await tx.update(app).set({ analyticsEnabled: enabled }).where(eq(app.id, theApp.id)).returning();
      if (enabled !== theApp.analyticsEnabled) {
        await recordAudit(tx, { by: principal, action: routeAuditAction.analyticsSet!, target: { type: "app", id: theApp.id }, organisationId: theApp.organisationId, projectId: proj.id, detail: { changes: { analyticsEnabled: { from: theApp.analyticsEnabled, to: enabled } } }, ip: ctx.ip });
      }
      return updated!;
    });
    return { enabled: row.analyticsEnabled, scriptTag: scriptTag() };
  });
};
