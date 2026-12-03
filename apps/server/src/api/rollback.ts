import { eq } from "drizzle-orm";
import { routes } from "@nomad-deploy/schema/routes/registry";
import { loadActorLabels } from "../auth/actors.ts";
import { canReadLogs } from "../auth/authorize.ts";
import { app } from "../db/schema.ts";
import { deployContextFor } from "../deploy/deploy.job.ts";
import { planRollback, rollBack, savedSettingsNote } from "../deploy/rollback.ts";
import type { Registrar } from "../http/handle.ts";
import { deploymentUrl } from "../projects/address.ts";
import { findProjectAndApp } from "../projects/lookup.ts";
import { environmentKinds, toDeployment } from "./deployments.ts";

export default (handle: Registrar) => {
  handle(routes.appsRollback, async (ctx) => {
    const { db, config, clock } = ctx.deps;
    const found = await findProjectAndApp(db, ctx.principal!.organisationId, ctx.params.project, ctx.params.app);
    const principal = await ctx.authorize({ organisationId: found.app.organisationId, projectId: found.project.id });
    const logs = await canReadLogs(db, principal, { organisationId: found.app.organisationId, projectId: found.project.id });
    const where = `${found.project.slug}/${found.app.slug}`;

    if (ctx.dryRun) {
      const { choice, age, summary } = await planRollback(db, found.app, ctx.body.deploymentId, clock());
      const { target, current } = choice;
      const warnings = [
        ...(choice.inProgress.length ? [`${choice.inProgress.length} deployment(s) of this app are still being built or started (${choice.inProgress.join(", ")}). They are older than this rollback, so they will not replace it: they end as superseded.`] : []),
        ...(current ? [] : ["Nothing is live now, so this puts the old version live where nothing was serving."]),
      ];
      return ctx.plan({
        summary: `${summary}`,
        wouldDo: [
          { action: "start the old image as a new deployment, without building", target: where, detail: { deploymentId: target.id, ref: target.ref, image: target.image, wentLiveAgo: age } },
          { action: "switch traffic to it once its health check passes", target: where },
          ...(current ? [{ action: "retire the current version after a short grace period", target: where, detail: { deploymentId: current.id, ref: current.ref } }] : []),
        ],
        warnings,
      });
    }

    const row = await rollBack(deployContextFor(ctx.deps), { principal, project: found.project, app: found.app, deploymentId: ctx.body.deploymentId, ip: ctx.ip, now: clock(), showLogs: logs });
    // The saved settings are read again: they may have changed while the rollback was running.
    const [saved] = await db.select().from(app).where(eq(app.id, found.app.id));
    const kind = (await environmentKinds(db, found.app.id)).get(row.environmentId) ?? "production";
    return { ...toDeployment(row, { url: await deploymentUrl(db, config, row), logs, environmentKind: kind, actors: await loadActorLabels(db, [row]) }), note: saved ? savedSettingsNote(row.configSnapshot, saved) : null };
  });
};
