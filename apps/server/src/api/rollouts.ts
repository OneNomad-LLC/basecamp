import { eq } from "drizzle-orm";
import { isActiveRollout, type RolloutSettings } from "@onenomad/schema/entities/rollout";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { routes } from "@onenomad/schema/routes/registry";
import { recordAudit, routeAuditAction } from "../audit.ts";
import { app as appTable } from "../db/schema.ts";
import type { Ctx, Registrar } from "../http/handle.ts";
import { findProjectAndApp } from "../projects/lookup.ts";
import { toRollout } from "../rollout/manager.ts";

// Rolling releases (task 10.5): the app's settings, its releases, and hold, resume, promote and abort. The rules are in rollout/machine.ts and rollout/manager.ts.

type Action = typeof routes.rolloutsHold | typeof routes.rolloutsResume | typeof routes.rolloutsPromote | typeof routes.rolloutsAbort;

const settingsOf = (a: typeof appTable.$inferSelect): RolloutSettings => ({ enabled: a.rolloutEnabled, autoAdvance: a.rolloutAutoAdvance, stages: a.rolloutStages });
const completeOf = (ctx: Ctx<Action>): boolean => (ctx.body as unknown as { complete?: boolean } | undefined)?.complete === true;
const stagesText = (s: RolloutSettings["stages"]) => s.map((x) => `${x.percent}% for ${x.waitMinutes} min`).join(", ");

export default (handle: Registrar) => {
  const manager = (ctx: Ctx<Action | typeof routes.rolloutsList>) => {
    if (!ctx.deps.rollouts) throw new ApiException(apiError("internal", {}, { message: "Rolling releases are not running on this server.", hint: "Check the server's log, then restart it." }));
    return ctx.deps.rollouts;
  };

  handle(routes.rolloutsList, async (ctx) => {
    const { project: proj, app } = await findProjectAndApp(ctx.deps.db, ctx.principal!.organisationId, ctx.params.project, ctx.params.app);
    await ctx.authorize({ organisationId: app.organisationId, projectId: proj.id });
    return { items: (await manager(ctx).list(app.id)).map(toRollout) };
  });

  handle(routes.rolloutsSettingsGet, async (ctx) => {
    const { project: proj, app } = await findProjectAndApp(ctx.deps.db, ctx.principal!.organisationId, ctx.params.project, ctx.params.app);
    await ctx.authorize({ organisationId: app.organisationId, projectId: proj.id });
    return settingsOf(app);
  });

  handle(routes.rolloutsSettingsUpdate, async (ctx) => {
    const { db } = ctx.deps;
    const { project: proj, app } = await findProjectAndApp(db, ctx.principal!.organisationId, ctx.params.project, ctx.params.app);
    const principal = await ctx.authorize({ organisationId: app.organisationId, projectId: proj.id });
    const { enabled = app.rolloutEnabled, autoAdvance = app.rolloutAutoAdvance, stages = app.rolloutStages } = ctx.body;
    const next: RolloutSettings = { enabled, autoAdvance, stages };
    const target = `${proj.slug}/${app.slug}`;
    if (ctx.dryRun) {
      const before = settingsOf(app);
      const same = JSON.stringify(before) === JSON.stringify(next);
      return ctx.plan({
        summary: same ? `The rolling release settings of ${target} stay as they are.` : `Would ${enabled ? "turn rolling releases on" : "turn rolling releases off"} for ${target}: ${enabled ? `${autoAdvance ? "each stage advances by itself" : "a release waits for someone to promote it"}; ${stagesText(stages)}, then everyone` : "a deploy switches all traffic at once"}.`,
        wouldDo: same ? [] : [{ action: "save the rolling release settings", target, detail: { enabled, autoAdvance, stages } }],
        warnings: enabled ? ["It applies to the next production deploy. The 5xx rule needs the access log (request metrics) to be on."] : [],
      });
    }
    const [row] = await db.transaction(async (tx) => {
      const updated = await tx.update(appTable).set({ rolloutEnabled: enabled, rolloutAutoAdvance: autoAdvance, rolloutStages: stages }).where(eq(appTable.id, app.id)).returning();
      await recordAudit(tx, { by: principal, action: routeAuditAction.rolloutsSettingsUpdate!, target: { type: "app", id: app.id }, organisationId: app.organisationId, projectId: proj.id, detail: { from: settingsOf(app), to: next }, ip: ctx.ip });
      return updated;
    });
    return settingsOf(row!);
  });

  const act = (route: Action, verb: string, run: (ctx: Ctx<Action>, appId: string) => ReturnType<ReturnType<typeof manager>["hold"]>, over: (ctx: Ctx<Action>) => string) => {
    handle(route, async (ctx: Ctx<Action>) => {
      const { db } = ctx.deps;
      const { project: proj, app } = await findProjectAndApp(db, ctx.principal!.organisationId, ctx.params.project, ctx.params.app);
      const principal = await ctx.authorize({ organisationId: app.organisationId, projectId: proj.id });
      const m = manager(ctx);
      const row = await m.get(app.id, ctx.params.rollout);
      const target = `${proj.slug}/${app.slug}`;
      if (ctx.dryRun) {
        if (!isActiveRollout(row.status)) throw new ApiException(apiError("conflict", { reason: "rollout_over" }, { message: `The release is already over (${row.status.replace("_", " ")}).`, hint: "Nothing to change: it only applies to a release that is progressing or held." }));
        return ctx.plan({ summary: `Would ${verb} the release ${row.id} of ${target}: ${over(ctx)}`, wouldDo: [{ action: `${verb} the release`, target, detail: { rolloutId: row.id, status: row.status } }], warnings: [] });
      }
      const done = await run(ctx, app.id);
      await recordAudit(db, { by: principal, action: routeAuditAction[route.operationId]!, target: { type: "app", id: app.id }, organisationId: app.organisationId, projectId: proj.id, detail: { rolloutId: done.id, status: done.status }, ip: ctx.ip });
      return toRollout(done);
    });
  };
  act(routes.rolloutsHold, "hold", (ctx, appId) => manager(ctx).hold(appId, ctx.params.rollout), () => "both versions keep their share and the stage stops advancing.");
  act(routes.rolloutsResume, "resume", (ctx, appId) => manager(ctx).resume(appId, ctx.params.rollout), () => "the current stage's wait starts again.");
  act(routes.rolloutsPromote, "promote", (ctx, appId) => manager(ctx).promote(appId, ctx.params.rollout, completeOf(ctx)), (ctx) => completeOf(ctx) ? "everyone goes to the new version and the old one stops." : "it moves to its next stage (the last one ends the release).");
  act(routes.rolloutsAbort, "abort", (ctx, appId) => manager(ctx).abort(appId, ctx.params.rollout), () => "everyone goes back to the old version and the new one stops.");
};
