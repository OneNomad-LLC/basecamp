import { and, eq } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { routes } from "@onenomad/schema/routes/registry";
import type { Db } from "../db/client.ts";
import { app, environment, project } from "../db/schema.ts";
import { filterVisibleProjectIds, loadMemberProjectIds } from "../auth/authorize.ts";
import { recordAudit, routeAuditAction } from "../audit.ts";
import type { Registrar } from "../http/handle.ts";
import { syncInsightsRoutes } from "../insights/routes.ts";
import { appInsights, overviewInsights, scriptTag } from "../insights/store.ts";
import type { EnvSelect } from "../metrics/store.ts";
import { findProjectAndApp } from "../projects/lookup.ts";
import { serverDial } from "../proxy/caddy.ts";

// Speed Insights (task 9.3): the switch, and the figures the intake (src/insights/intake.ts) collected. Members read their projects' apps; a developer turns it on.

async function selectEnvironment(db: Db, appId: string | null, which: string | undefined): Promise<EnvSelect> {
  if (which === undefined || which === "production" || which === "preview" || which === "all") return which ?? "production";
  const [row] = await db.select({ id: environment.id }).from(environment).where(and(eq(environment.id, which), appId ? eq(environment.appId, appId) : undefined));
  if (!row) throw new ApiException(apiError("not_found"));
  return { environmentId: row.id };
}

export default (handle: Registrar) => {
  handle(routes.insightsApp, async (ctx) => {
    const { db, clock } = ctx.deps;
    const { project: proj, app: theApp } = await findProjectAndApp(db, ctx.principal!.organisationId, ctx.params.project, ctx.params.app);
    await ctx.authorize({ organisationId: theApp.organisationId, projectId: proj.id });
    return appInsights(db, { id: theApp.id, enabled: theApp.insightsEnabled }, await selectEnvironment(db, theApp.id, ctx.query.environment), ctx.query.range, ctx.query.device, clock());
  });

  // No path parameter: the projects are narrowed to the ones the caller can see, as metricsOverview does.
  handle(routes.insightsOverview, async (ctx) => {
    const { db, clock } = ctx.deps;
    const principal = ctx.principal!;
    const all = await db.select({ id: project.id, slug: project.slug, name: project.name }).from(project).where(eq(project.organisationId, principal.organisationId));
    const visible = new Set(filterVisibleProjectIds(principal, all.map((p) => p.id), await loadMemberProjectIds(db, principal)));
    return overviewInsights(db, all.filter((p) => visible.has(p.id)), await selectEnvironment(db, null, ctx.query.environment), ctx.query.range, ctx.query.device, clock());
  });

  handle(routes.insightsSet, async (ctx) => {
    const { db, config } = ctx.deps;
    const { project: proj, app: theApp } = await findProjectAndApp(db, ctx.principal!.organisationId, ctx.params.project, ctx.params.app);
    const principal = await ctx.authorize({ organisationId: theApp.organisationId, projectId: proj.id });
    const { enabled } = ctx.body;
    if (enabled && !serverDial()) {
      throw new ApiException(apiError("conflict", { reason: "insights_unavailable" }, {
        message: "This server does not know its own address for the proxy, so Speed Insights cannot be routed.",
        hint: "The server was installed before Speed Insights existed. Run the upgrade (`camp-admin upgrade --version <version>`, or the installer again) so that the server is given CAMP_SERVER_DIAL, then turn it on.",
      }));
    }
    const target = `${proj.slug}/${theApp.slug}`;
    if (ctx.dryRun) {
      return ctx.plan({
        summary: enabled === theApp.insightsEnabled ? `Speed Insights is already ${enabled ? "on" : "off"} for ${target}; the proxy routes would be checked.` : `Would turn Speed Insights ${enabled ? "on" : "off"} for ${target}.`,
        wouldDo: [{ action: enabled ? "route /_basecamp/insights/* on every address of the app to the server" : "remove the insights route from every address of the app", target }],
        warnings: enabled ? ["The app's pages must carry the script tag (or the @onenomad/insights component) for any report to be sent."] : [],
      });
    }
    const row = await db.transaction(async (tx) => {
      const [updated] = await tx.update(app).set({ insightsEnabled: enabled }).where(eq(app.id, theApp.id)).returning();
      if (enabled !== theApp.insightsEnabled) {
        await recordAudit(tx, { by: principal, action: routeAuditAction.insightsSet!, target: { type: "app", id: theApp.id }, organisationId: theApp.organisationId, projectId: proj.id, detail: { changes: { insightsEnabled: { from: theApp.insightsEnabled, to: enabled } } }, ip: ctx.ip });
      }
      return updated!;
    });
    // After the row: the intake refuses reports while the switch is off, so a failure here leaves the app safe, and running this again repairs the routes.
    await syncInsightsRoutes(db, { adminUrl: config.caddyAdminUrl }, row);
    return { enabled: row.insightsEnabled, scriptTag: scriptTag() };
  });
};
