import { stat } from "node:fs/promises";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Deployment, StoredFailure, StoredStep } from "@onenomad/schema/entities/deployment";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { idPrefixes, newId, type Id } from "@onenomad/schema/ids";
import { brand, redeployCommand } from "@onenomad/schema/brand";
import { routes } from "@onenomad/schema/routes/registry";
import { routeAuditAction, recordAudit } from "../audit.ts";
import type { DbOrTx } from "../db/client.ts";
import { app, deployment, environment, job, sourceUpload, user } from "../db/schema.ts";
import { uploadPath } from "../build/upload.ts";
import { enqueueBuild, BUILD_JOB_TYPE, DEPLOY_JOB_TYPE } from "../build/build.job.ts";
import { FETCH_JOB_TYPE } from "../github/source.ts";
import { loadActorLabels, toActor, type ActorLabels } from "../auth/actors.ts";
import { canReadLogs } from "../auth/authorize.ts";
import { diagnose } from "../deploy/diagnose.ts";
import { failureView } from "../deploy/failure-view.ts";
import { routeHostname } from "../proxy/address.ts";
import { deploymentUrl, urlFor } from "../projects/address.ts";
import { loadBaseFacts } from "../deploy/facts.ts";
import { BUILDING, IN_PROGRESS, isInProgress } from "../deploy/statuses.ts";
import type { Registrar } from "../http/handle.ts";
import { cancelJob } from "../jobs/queue.ts";
import { appendLog, closeLog } from "../logs/store.ts";
import { afterCursor, pageOfRows } from "../db/paging.ts";
import { findProjectAndApp, type AppRow } from "../projects/lookup.ts";
import { ensurePreviewEnvironment, previewUrl } from "../projects/previews.ts";
import { tryReport } from "../github/report.ts";

export type DeploymentRow = typeof deployment.$inferSelect;

const stepNames = ["build", "start_container", "health_check", "switch_traffic"] as const;
/** The states a cancel can still stop. */
const STEP_OF: Record<string, (typeof stepNames)[number]> = { queued: "build", building: "build", starting: "start_container", checking: "health_check" };

/** A stored failure as the API sends it: the fields that depend on who asks come from `failureView`; the rest are as stored, with defaults for fields older rows lack. */
function toFailure(f: StoredFailure, logs: boolean): Deployment["failure"] & object {
  return {
    step: f.step, kind: f.kind ?? "unrecognised", nextAction: f.nextAction, command: f.command ?? null,
    servingDeploymentId: f.servingDeploymentId ?? null, ...failureView(f, logs),
  };
}

const notFound = () => new ApiException(apiError("not_found"));

/** A rollback's row keeps the deployment whose image it reuses in its configuration snapshot (`rollback.toDeploymentId`, written by `createRollbackRow`); no column. */
function rolledBackFromOf(r: DeploymentRow): Deployment["rolledBackFrom"] {
  const id = (r.configSnapshot?.rollback as { toDeploymentId?: unknown } | undefined)?.toDeploymentId;
  return typeof id === "string" ? (id as Id<typeof idPrefixes.deployment>) : null;
}

/**
 * The deployment row in the API's shape. A `failure` stored before `kind`, `command` and `servingDeploymentId` existed gets their defaults (the
 * schema defaults them the same way). `logs` is whether the caller may read this deployment's logs: without it the failure's log tail is empty and its
 * reason does not quote the log (see failure-view.ts). The caller decides with `canReadLogs`; there is no default, so no route can forget.
 * `environmentKind` is the kind of the row's environment (`environmentKindOf`). `actors` holds the labels of `createdBy` (`loadActorLabels`).
 */
export function toDeployment(r: DeploymentRow, how: { url: string | null; logs: boolean; environmentKind: string; actors: ActorLabels }): Deployment {
  const { url, logs, environmentKind } = how;
  // The ids are null once the user or token was deleted (the database sets them null); the row is still returned.
  const createdBy = toActor(r, how.actors);
  return {
    id: r.id as Deployment["id"], organisationId: r.organisationId as Deployment["organisationId"],
    appId: r.appId as Deployment["appId"], environmentId: r.environmentId as Deployment["environmentId"], environmentKind,
    ref: r.ref, commit: commitOf(r), image: r.image, status: r.status, url, rolledBackFrom: rolledBackFromOf(r), steps: r.steps, failure: r.failure && toFailure(r.failure, logs), envHash: r.envHash, createdBy,
    createdAt: r.createdAt.toISOString(), startedAt: r.startedAt?.toISOString() ?? null, finishedAt: r.finishedAt?.toISOString() ?? null,
  };
}

/** The commit a git deployment was built from; null for an upload. */
const commitOf = (r: DeploymentRow): Deployment["commit"] =>
  r.commitSha ? { sha: r.commitSha, message: r.commitMessage ?? "", author: r.commitAuthor, repository: r.repository ?? "" } : null;

/** The kind of an environment (production, in this version). One query per request, not per row: a list passes the map of its app. */
export async function environmentKinds(db: DbOrTx, appId: string): Promise<Map<string, string>> {
  return new Map((await db.select({ id: environment.id, kind: environment.kind }).from(environment).where(eq(environment.appId, appId))).map((e) => [e.id, e.kind]));
}

/** A deployment in the caller's organisation, with its app. A miss, and another organisation's row, are both not_found. */
export async function findDeployment(db: DbOrTx, organisationId: string, id: string): Promise<{ dep: DeploymentRow; app: AppRow }> {
  const [row] = await db.select({ dep: deployment, app }).from(deployment)
    .innerJoin(app, eq(app.id, deployment.appId))
    .where(and(eq(deployment.id, id), eq(deployment.organisationId, organisationId)));
  if (!row) throw notFound();
  return row;
}

const sourceGone = (deploymentId: string, why: string, hint: string) =>
  new ApiException(apiError("conflict", { reason: "source_removed", deploymentId }, { message: `Deployment ${deploymentId} cannot be redeployed: ${why}`, hint }));

/**
 * The upload a new deployment is built from: the one named, or the source an earlier deployment of this app still has. Retention keeps the
 * source of the live deployment, of the ones that can be rolled back to and of recent failures (`planArtifacts`); of the rest the file and the
 * row are gone, and so is the link from the deployment.
 */
async function resolveSource(db: DbOrTx, dataDir: string, theApp: AppRow, from: { uploadId: string | undefined; fromDeploymentId: string | undefined }) {
  if (from.uploadId !== undefined) {
    const [upload] = await db.select().from(sourceUpload)
      .where(and(eq(sourceUpload.id, from.uploadId), eq(sourceUpload.appId, theApp.id), eq(sourceUpload.organisationId, theApp.organisationId)));
    if (upload) return upload;
    throw new ApiException(apiError("not_found", { reason: "upload_not_found", uploadId: from.uploadId }, {
      message: "That upload does not exist for this app.",
      hint: `Upload the source again (\`${brand.cliCommand} deploy\` does it for you) and use the id it returns. An upload belongs to one app.`,
    }));
  }
  const id = from.fromDeploymentId!;
  const [earlier] = await db.select().from(deployment).where(and(eq(deployment.id, id), eq(deployment.appId, theApp.id), eq(deployment.organisationId, theApp.organisationId)));
  if (!earlier) {
    throw new ApiException(apiError("not_found", undefined, { message: "That deployment does not exist for this app.", hint: "Use the id of one of this app's deployments." }));
  }
  const [upload] = earlier.sourceUploadId ? await db.select().from(sourceUpload).where(eq(sourceUpload.id, earlier.sourceUploadId)) : [];
  const onDisk = upload ? await stat(uploadPath(dataDir, upload.id)).then(() => true, () => false) : false;
  if (upload && onDisk) return upload;
  const rolledBackFrom = rolledBackFromOf(earlier);
  throw sourceGone(
    id,
    rolledBackFrom ? "it is a rollback, which reuses an image and has no source of its own." : "its source was removed to save disk space.",
    rolledBackFrom
      ? `Redeploy from the deployment it rolled back to (${rolledBackFrom}) if its source is still kept, or deploy the folder again with \`${redeployCommand}\`.`
      : `Only the sources of the live version, the ones that can be rolled back to and recent failures are kept. Deploy the folder again with \`${redeployCommand}\`.`,
  );
}

const notCancellable = (status: string) =>
  new ApiException(apiError("conflict", { reason: "deployment_ended", status }, {
    message: `This deployment has already ended (${status}), so it cannot be cancelled.`,
    hint: status === "live"
      ? "It is serving traffic. Deploy a new version, or roll back to an earlier one, instead."
      : "Nothing is running for it. Deploy again if you want a new version.",
  }));

export default (handle: Registrar) => {
  handle(routes.deploymentsCreate, async (ctx) => {
    const { db, clock } = ctx.deps;
    const { project: proj, app: theApp } = await findProjectAndApp(db, ctx.principal!.organisationId, ctx.params.project, ctx.params.app);
    const principal = await ctx.authorize({ organisationId: theApp.organisationId, projectId: proj.id });
    const { uploadId, fromDeploymentId, preview } = ctx.body;
    const kind = preview ? "preview" : "production";
    const upload = await resolveSource(db, ctx.deps.config.dataDir, theApp, { uploadId, fromDeploymentId });
    const [found] = await db.select().from(environment).where(and(
      eq(environment.appId, theApp.id), eq(environment.kind, kind), preview ? eq(environment.branch, preview.branch) : undefined,
    ));
    if (!found && !preview) {
      throw new ApiException(apiError("conflict", { reason: "no_environment", environment: kind }, {
        message: "This app has no production environment.",
        hint: "This should not happen. Create the app again, or contact the server owner.",
      }));
    }

    if (ctx.dryRun) {
      // A preview that does not exist yet is made by the real deploy, not by the plan: its address is worked out from the branch.
      const address = found ? urlFor(ctx.deps.config, await routeHostname(db, { appId: theApp.id, environmentId: found.id })) : await previewUrl(ctx.deps, theApp, preview!.branch);
      const [busy] = await db.select({ id: deployment.id }).from(deployment)
        .where(and(eq(deployment.appId, theApp.id), inArray(deployment.status, BUILDING))).limit(1);
      return ctx.plan({
        summary: `Would build ${proj.slug}/${theApp.slug} from ${fromDeploymentId ? `the source of deployment ${fromDeploymentId} (upload ${upload.id})` : `upload ${upload.id}`} and, if it is healthy, serve it at ${address}.`,
        wouldDo: [
          { action: "create deployment", target: `${proj.slug}/${theApp.slug}`, detail: { uploadId: upload.id, ...(fromDeploymentId ? { fromDeploymentId } : {}), sizeBytes: upload.sizeBytes, environment: kind } },
          { action: "build image, start it, check its health, then switch traffic", target: address },
        ],
        warnings: busy ? ["Another deployment of this app is still building. This one waits for it, then builds."] : [],
      });
    }

    const env = found ?? await ensurePreviewEnvironment(ctx.deps, theApp, preview!.branch);
    const id = newId(idPrefixes.deployment);
    // Row, audit and build job commit together: a failure in any leaves nothing behind.
    const row = await db.transaction(async (tx) => {
      const [created] = await tx.insert(deployment).values({
        id, organisationId: theApp.organisationId, appId: theApp.id, environmentId: env.id, ref: upload.id, sourceUploadId: upload.id,
        status: "queued",
        steps: stepNames.map((name): StoredStep => ({ name, status: "pending", startedAt: null, finishedAt: null })),
        actorType: principal.kind === "token" ? "token" : "user", actorUserId: principal.userId,
        actorTokenId: principal.kind === "token" ? principal.tokenId : null, createdAt: clock(),
      }).returning();
      await recordAudit(tx, {
        by: principal, action: routeAuditAction.deploymentsCreate, target: { type: "deployment", id }, organisationId: theApp.organisationId,
        projectId: proj.id, detail: { app: theApp.slug, project: proj.slug, uploadId: upload.id, ...(fromDeploymentId ? { fromDeploymentId } : {}), environment: kind, ...(preview ? { branch: preview.branch } : {}) }, ip: ctx.ip,
      });
      await enqueueBuild(tx, { id, organisationId: theApp.organisationId });
      return created!;
    });
    return toDeployment(row, { url: null, logs: false, environmentKind: kind, actors: await loadActorLabels(db, [row]) }); // just queued: no failure yet, so nothing of the log to show
  });

  handle(routes.deploymentsList, async (ctx) => {
    const { db } = ctx.deps;
    const { project: proj, app: theApp } = await findProjectAndApp(db, ctx.principal!.organisationId, ctx.params.project, ctx.params.app);
    const principal = await ctx.authorize({ organisationId: theApp.organisationId, projectId: proj.id });
    const logs = await canReadLogs(db, principal, { organisationId: theApp.organisationId, projectId: proj.id });
    const { status, environment: kind, cursor, limit } = ctx.query;
    const kinds = await environmentKinds(db, theApp.id);
    const envIds = kind ? [...kinds].filter(([, k]) => k === kind).map(([id]) => id) : null;
    if (envIds && envIds.length === 0) return { items: [], nextCursor: null };
    const rows = await db.select().from(deployment)
      .where(and(eq(deployment.appId, theApp.id), status ? eq(deployment.status, status) : undefined, envIds ? inArray(deployment.environmentId, envIds) : undefined, afterCursor(deployment.createdAt, deployment.id, cursor)))
      .orderBy(desc(deployment.createdAt), desc(deployment.id)).limit(limit + 1);
    const urls = new Map(await Promise.all(rows.filter((r) => r.status === "live").map(async (r) => [r.id, await deploymentUrl(db, ctx.deps.config, r)] as const)));
    const actors = await loadActorLabels(db, rows);
    return pageOfRows(rows, limit, (r) => toDeployment(r, { url: urls.get(r.id) ?? null, logs, environmentKind: kinds.get(r.environmentId) ?? "production", actors }));
  });

  handle(routes.deploymentsGet, async (ctx) => {
    const { db } = ctx.deps;
    const { dep, app: theApp } = await findDeployment(db, ctx.principal!.organisationId, ctx.params.deployment);
    const principal = await ctx.authorize({ organisationId: dep.organisationId, projectId: theApp.projectId });
    const logs = await canReadLogs(db, principal, { organisationId: dep.organisationId, projectId: theApp.projectId });
    const kind = (await environmentKinds(db, theApp.id)).get(dep.environmentId) ?? "production";
    return toDeployment(dep, { url: await deploymentUrl(db, ctx.deps.config, dep), logs, environmentKind: kind, actors: await loadActorLabels(db, [dep]) });
  });

  handle(routes.deploymentsCancel, async (ctx) => {
    const { db } = ctx.deps;
    const { dep, app: theApp } = await findDeployment(db, ctx.principal!.organisationId, ctx.params.deployment);
    const principal = await ctx.authorize({ organisationId: dep.organisationId, projectId: theApp.projectId });
    if (!isInProgress(dep.status)) throw notCancellable(dep.status);

    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would cancel deployment ${dep.id} (${dep.status}).`,
        wouldDo: [{ action: "cancel deployment", target: dep.id, detail: { status: dep.status } }],
        warnings: ["The version that is serving traffic now, if any, keeps serving it."],
      });
    }

    // The job first, so nothing new starts; then the guarded status change. The jobs also stop on their own if the status moves first.
    const jobs = await db.select({ id: job.id }).from(job).where(and(
      inArray(job.type, [FETCH_JOB_TYPE, BUILD_JOB_TYPE, DEPLOY_JOB_TYPE]), inArray(job.status, ["queued", "running"]), sql`${job.payload}->>'deploymentId' = ${dep.id}`,
    ));
    for (const j of jobs) await cancelJob(db, j.id);

    const [who] = await db.select({ name: user.email }).from(user).where(eq(user.id, principal.userId));
    const step = STEP_OF[dep.status]!;
    const failure = diagnose({ ...(await loadBaseFacts(db, dep, theApp)), step, cancelled: true, cancelledBy: who?.name ?? null, lastLines: [] });
    const at = new Date().toISOString();
    const moved = await db.transaction(async (tx) => {
      const rows = await tx.update(deployment).set({
        status: "cancelled", failure, finishedAt: sql`now()`,
        steps: dep.steps.map((s) => (s.status === "pending" || s.status === "running" ? { ...s, status: "skipped" as const, finishedAt: at } : s)),
      }).where(and(eq(deployment.id, dep.id), inArray(deployment.status, IN_PROGRESS))).returning({ id: deployment.id });
      if (rows.length === 0) return false;
      await recordAudit(tx, {
        by: principal, action: routeAuditAction.deploymentsCancel, target: { type: "deployment", id: dep.id }, organisationId: dep.organisationId,
        projectId: theApp.projectId, detail: { app: theApp.slug, from: dep.status }, ip: ctx.ip,
      });
      return true;
    });

    const [now] = await db.select().from(deployment).where(eq(deployment.id, dep.id));
    // A job that saw the abort first already recorded the cancel: that is the answer we wanted. Anything else ended in between.
    if (!moved && now?.status !== "cancelled") throw notCancellable(now?.status ?? "gone");
    if (moved) {
      await tryReport(db, dep);
      // Nothing else is certain to close the log of a deployment that never reached the deploy job.
      const target = { dataDir: ctx.deps.config.dataDir, deploymentId: dep.id };
      await appendLog(target, { stream: "system", step, text: "Deployment cancelled. The version that was serving, if any, still is." });
      await closeLog(target);
    }
    const logs = await canReadLogs(db, principal, { organisationId: dep.organisationId, projectId: theApp.projectId });
    const kind = (await environmentKinds(db, theApp.id)).get(now!.environmentId) ?? "production";
    return toDeployment(now!, { url: await deploymentUrl(db, ctx.deps.config, now!), logs, environmentKind: kind, actors: await loadActorLabels(db, [now!]) });
  });
};
