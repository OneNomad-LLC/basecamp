import { isDeepStrictEqual } from "node:util";
import { and, desc, eq } from "drizzle-orm";
import { brand } from "@onenomad/schema/brand";
import { buildSettingsSchema } from "@onenomad/schema/entities/app";
import { deploymentStepNames } from "@onenomad/schema/entities/deployment";
import type { ErrorDetailInput, RollbackReason } from "@onenomad/schema/error-details";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { routeAuditAction, recordAudit } from "../audit.ts";
import type { Principal } from "../auth/authorize.ts";
import type { Db, DbOrTx } from "../db/client.ts";
import { deployment, environment } from "../db/schema.ts";
import { DockerError } from "../docker/errors.ts";
import { inspectImage } from "../docker/images.ts";
import { appendLog, type LogTarget } from "../logs/store.ts";
import type { AppRow, ProjectRow } from "../projects/lookup.ts";
import { runDeploy, type DeployContext } from "./deploy.job.ts";
import { failureView } from "./failure-view.ts";
import { byWentLive, wasLive } from "./retention.ts";
import { isInProgress } from "./statuses.ts";

// Rollback (F10). A rollback makes an earlier deployment's version live again WITHOUT rebuilding, as a NEW
// deployment row that reuses the target's image, ref and configuration snapshot. The target row is never touched,
// so a rollback that fails cannot damage the history or mark a good old deployment as failed.
//
// How it runs: the row is created `starting` (with its audit event, under the environment's lock) and `runDeploy`
// takes it from there: the same start, health check and switch the deploy job uses. The request starts that run
// in the server process and waits for the row to reach an end state, at most `ROLLBACK_WAIT_MS`. It does not go
// through the job queue: a queued job waits for the worker's next poll (up to a second) and for a free slot (a
// deploy's grace period holds one for 30 seconds), and a rollback is the thing you run when something is on fire.
// Restart safety is the deploy job's own: a rollback row is an ordinary `starting` or `checking` deployment with an
// image, so `recoverInterruptedWork` re-queues it as a deploy job. No separate `rollback` job exists.
//
// Ordering, not refusal, resolves overlap: the switch step never lets a deployment replace one created after it.
// The rollback row is newer than everything that exists when it is created, so it wins over a deploy or rollback
// still in progress (they end as superseded, never live). A deploy or rollback started later wins over this one.
// Refusing instead would block the one action wanted when a new deploy is hung or bad.
//
// What the caller waits for ends in one of:
//   live        answer the new deployment (traffic is on the old version before the row says live)
//   failed      409 rollback_target_unusable with the diagnosis in `detail`; traffic never moved
//   superseded  409 conflict: a newer deployment went live first
//   cancelled   409 conflict
//   no end in time  409 conflict naming the deployment; it keeps running and ends as above

/** The longest a rollback request waits. Start-up plus the 60 second health allowance fits inside it. */
export const ROLLBACK_WAIT_MS = 90_000;
const POLL_MS = 50;
const nd = brand.cliCommand;

type DeploymentRow = typeof deployment.$inferSelect;

export interface RollbackContext extends DeployContext {
  /** Longest wait for the outcome. Default `ROLLBACK_WAIT_MS`. */
  waitMs?: number;
}

/** Runs that were started and have not finished (the grace period and clean-up are part of the run). Tests await it. */
export const rollbacksInFlight = new Set<Promise<void>>();

// ---- choosing the target -----------------------------------------------------------------------------------------

const unusable = (reason: RollbackReason, message: string, hint: string, extra: Omit<ErrorDetailInput<"rollback_target_unusable">, "reason"> = {}) =>
  new ApiException(apiError("rollback_target_unusable", { reason, ...extra }, { message, hint }));
const SEE_LIST = `Pick one from \`${nd} deployments list\`: only a deployment that went live and still has its image can be rolled back to. Traffic stays on the current version.`;

const ago = (from: Date, now: Date): string => {
  const s = Math.max(0, Math.round((now.getTime() - from.getTime()) / 1000));
  if (s < 90) return `${s} seconds`;
  if (s < 5400) return `${Math.round(s / 60)} minutes`;
  if (s < 129_600) return `${Math.round(s / 3600)} hours`;
  return `${Math.round(s / 86_400)} days`;
};

async function imageOnServer(image: string): Promise<boolean> {
  try {
    return !!(await inspectImage(image));
  } catch (e) {
    if (e instanceof DockerError) {
      throw new ApiException(apiError("internal", { cause: e.code }, { message: `Docker could not be reached to check the image: ${e.message}`, hint: "Check that Docker is running on the server, then try again. Traffic is unchanged." }));
    }
    throw e;
  }
}

export interface RollbackChoice {
  /** The production environment's id. */
  environmentId: string;
  /** The deployment live now, or null when nothing is. */
  current: DeploymentRow | null;
  target: DeploymentRow;
  /** Deployments of this environment still being built or started: older than the rollback, so they will not replace it. */
  inProgress: string[];
}

/**
 * The rules. Throws `rollback_target_unusable` (with `detail.reason`) or `conflict`.
 *  explicit id: must be a deployment of this app's production environment, must have been live (it is `superseded`
 *               and its switch step succeeded), must still have its image (the row's `image` and Docker's copy).
 *               The live deployment, or any deployment running the image that is live, is a `conflict`.
 *  default:     the deployment that was live most recently before the current one, among those whose image still exists
 *               and differs from the live one's.
 */
export async function chooseTarget(db: DbOrTx, theApp: AppRow, deploymentId: string | undefined): Promise<RollbackChoice> {
  const [env] = await db.select({ id: environment.id }).from(environment).where(and(eq(environment.appId, theApp.id), eq(environment.kind, "production")));
  if (!env) throw unusable("no_environment", "This app has no production environment to roll back.", `Deploy the app first with \`${nd} deploy --prod\`.`);
  const rows = await db.select().from(deployment).where(eq(deployment.environmentId, env.id)).orderBy(desc(deployment.createdAt));
  const current = rows.find((r) => r.status === "live") ?? null;
  const inProgress = rows.filter((r) => isInProgress(r.status)).map((r) => r.id);
  const already = (r: DeploymentRow) => new ApiException(apiError("conflict", { reason: r.id === current?.id ? "already_live" : "same_image", deploymentId: r.id, liveDeploymentId: current?.id ?? null }, {
    message: r.id === current?.id ? `Deployment ${r.id} is the one live now.` : `The version live now (deployment ${current?.id}) already runs deployment ${r.id}'s image.`,
    hint: `There is nothing to roll back to. To go to an earlier version, pick another deployment from \`${nd} deployments list\`, or leave the deployment out to use the one that was live before this.`,
  }));

  if (deploymentId !== undefined) {
    const t = rows.find((r) => r.id === deploymentId);
    if (!t) {
      const [other] = await db.select({ kind: environment.kind }).from(deployment).innerJoin(environment, eq(environment.id, deployment.environmentId))
        .where(and(eq(deployment.id, deploymentId), eq(deployment.appId, theApp.id)));
      if (other?.kind === "preview") throw unusable("preview", `Deployment ${deploymentId} belongs to a preview. Previews are not rolled back: deploy the branch again.`, `Deploy the folder again with \`${nd} deploy --preview <branch>\`. Rollback is for production.`, { deploymentId });
    }
    if (!t) throw unusable("not_in_this_app", `Deployment ${deploymentId} is not a deployment of this app's production environment.`, SEE_LIST, { deploymentId });
    if (t.id === current?.id) throw already(t);
    if (!wasLive(t) || t.status !== "superseded") {
      throw unusable("never_live", `Deployment ${t.id} never served traffic (it is ${t.status}), so there is no working version to go back to.`, SEE_LIST, { deploymentId, status: t.status });
    }
    if (!t.image) {
      throw unusable("image_removed", `The image of deployment ${t.id} was removed to save disk space: only the last 10 deployments that went live are kept.`, `${SEE_LIST} To get that code back, deploy it again.`, { deploymentId });
    }
    if (current?.image && current.image === t.image) throw already(t);
    if (!(await imageOnServer(t.image))) {
      throw unusable("image_missing", `The image of deployment ${t.id} is no longer on this server.`, `${SEE_LIST} To get that code back, deploy it again.`, { deploymentId });
    }
    return { environmentId: env.id, current, target: t, inProgress };
  }

  const candidates = rows.filter((r) => r.status === "superseded" && wasLive(r) && r.image && r.image !== current?.image).sort(byWentLive);
  for (const c of candidates) if (await imageOnServer(c.image!)) return { environmentId: env.id, current, target: c, inProgress };
  throw unusable("no_previous", "There is no earlier deployment with a kept image to roll back to.",
    `Only deployments that went live and still have their image qualify (the last 10 are kept). See \`${nd} deployments list\`, or deploy again. Traffic stays on the current version.`);
}

export function describeTarget(c: RollbackChoice, now: Date): { summary: string; age: string } {
  const age = ago(c.target.finishedAt ?? c.target.createdAt, now);
  return { age, summary: `Roll back to deployment ${c.target.id} (${c.target.ref}), which went live ${age} ago${c.current ? `, replacing ${c.current.id}` : ""}.` };
}

// ---- creating the row --------------------------------------------------------------------------------------------

export interface RollbackRequest {
  principal: Principal;
  project: ProjectRow;
  app: AppRow;
  deploymentId?: string;
  ip: string;
  now: Date;
  /** Whether the caller may read logs: if not, the failure that is reported has no log tail and no quoted log line (failure-view.ts). */
  showLogs: boolean;
}

/** Creates the rollback row (`starting`, image and snapshot of the target, build skipped) and its audit event. Does not start it. */
export async function createRollbackRow(db: Db, req: Omit<RollbackRequest, "showLogs">): Promise<{ row: DeploymentRow; choice: RollbackChoice }> {
  const { principal, app: theApp, project: proj } = req;
  return await db.transaction(async (tx) => {
    // The same lock the traffic switch and image retention take: what is checked here is still true when the row exists.
    const [env] = await tx.select({ id: environment.id }).from(environment).where(and(eq(environment.appId, theApp.id), eq(environment.kind, "production")));
    if (env) await tx.select({ id: environment.id }).from(environment).where(eq(environment.id, env.id)).for("update");
    const choice = await chooseTarget(tx, theApp, req.deploymentId);
    const { target, current } = choice;
    const at = req.now.toISOString();
    const snapshot = {
      ...(target.configSnapshot ?? { port: theApp.port, healthCheckPath: theApp.healthCheckPath, cpuLimit: theApp.cpuLimit, memoryLimitMb: theApp.memoryLimitMb, buildSettings: theApp.buildSettings }),
      // Not in the API entity or a column: kept here so the origin survives in the database (see the report on the contract gap).
      rollback: { toDeploymentId: target.id, fromDeploymentId: current?.id ?? null },
    };
    const [row] = await tx.insert(deployment).values({
      id: newId(idPrefixes.deployment), organisationId: theApp.organisationId, appId: theApp.id, environmentId: choice.environmentId,
      ref: target.ref, image: target.image, status: "starting",
      // No build happened: the step is recorded as skipped, which reads as what it is.
      steps: deploymentStepNames.map((name) => ({ name, status: name === "build" ? ("skipped" as const) : ("pending" as const), startedAt: null, finishedAt: null })),
      configSnapshot: snapshot,
      // The old image starts with the variables it had (the same encrypted set), not the current ones: a rollback restores a version as it ran.
      envHash: target.envHash, envSnapshot: target.envSnapshot,
      actorType: principal.kind === "token" ? "token" : "user", actorUserId: principal.userId, actorTokenId: principal.kind === "token" ? principal.tokenId : null,
      createdAt: req.now, startedAt: req.now,
    }).returning();
    await recordAudit(tx, {
      by: principal, action: routeAuditAction.appsRollback, target: { type: "deployment", id: row!.id },
      organisationId: theApp.organisationId, projectId: proj.id, ip: req.ip,
      detail: { fromDeploymentId: current?.id ?? null, toDeploymentId: target.id, ref: target.ref, startedAt: at },
    });
    return { row: row!, choice };
  });
}

// ---- running it and waiting --------------------------------------------------------------------------------------

const ENDED = (s: string) => !isInProgress(s);

/** Polls the row until it ends or `waitMs` passes. Returns the last row read and whether it ended. */
export async function waitForEnd(db: DbOrTx, id: string, waitMs: number): Promise<{ row: DeploymentRow; ended: boolean }> {
  const until = Date.now() + waitMs;
  for (;;) {
    const [row] = await db.select().from(deployment).where(eq(deployment.id, id));
    if (!row) throw new Error("The rollback row disappeared.");
    if (ENDED(row.status)) return { row, ended: true };
    if (Date.now() >= until) return { row, ended: false };
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

/** The whole operation: create the row, run it, wait, and return the row now live or throw the right error. */
export async function rollBack(ctx: RollbackContext, req: RollbackRequest): Promise<DeploymentRow> {
  const { row, choice } = await createRollbackRow(ctx.db, req);
  const target: LogTarget = { dataDir: ctx.dataDir, deploymentId: row.id };
  const line = (step: "build" | "start_container", text: string) => appendLog(target, { stream: "system", step, text }).catch(() => undefined);
  await line("build", `Rolled back to deployment ${choice.target.id} (${row.ref})${choice.current ? ` from deployment ${choice.current.id}` : ""}, by ${req.principal.kind === "token" ? `token ${req.principal.tokenId}` : `user ${req.principal.userId}`}. Nothing is built: this reuses the image ${row.image}.`);

  const run = runDeploy(ctx, { payload: { deploymentId: row.id } }, new AbortController().signal)
    .catch(() => undefined) // a failure is recorded on the row, which is what the wait below reads
    .finally(() => rollbacksInFlight.delete(run));
  rollbacksInFlight.add(run);

  const { row: end, ended } = await waitForEnd(ctx.db, row.id, ctx.waitMs ?? ROLLBACK_WAIT_MS);
  const serving = choice.current?.id ?? null;
  if (end.status === "live") return end;
  if (end.status === "failed" && end.failure) {
    const f = end.failure; // written by this version's diagnose, so kind and command are present
    const view = failureView(f, req.showLogs);
    throw new ApiException(apiError("rollback_target_unusable", {
      reason: "did_not_start", deploymentId: end.id, targetDeploymentId: choice.target.id, servingDeploymentId: serving,
      step: f.step, failureReason: view.reason, nextAction: f.nextAction, kind: f.kind, command: f.command, lastLines: view.lastLines, logsHidden: view.logsHidden,
    }, {
      message: `Deployment ${choice.target.id} did not start healthy, so traffic stays where it was${serving ? ` (deployment ${serving})` : ""}. ${view.reason}`,
      // The next action refers to the command instead of repeating it, and a hint stands alone: so the command follows it.
      hint: f.command ? `${f.nextAction} Command: ${f.command}` : f.nextAction,
    }));
  }
  if (!ended) {
    throw new ApiException(apiError("conflict", { reason: "rollback_running", deploymentId: end.id, status: end.status, targetDeploymentId: choice.target.id }, {
      message: `The rollback is still running (deployment ${end.id} is ${end.status}) after ${Math.round((ctx.waitMs ?? ROLLBACK_WAIT_MS) / 1000)} seconds.`,
      hint: `It carries on by itself and ends live or failed. Check it with \`${nd} deployments get ${end.id}\`; traffic stays on the current version until it is live. Do not start another rollback meanwhile.`,
    }));
  }
  throw new ApiException(apiError("conflict", { reason: "rollback_not_switched", deploymentId: end.id, status: end.status, targetDeploymentId: choice.target.id }, {
    message: end.status === "superseded"
      ? `A newer deployment went live while this rollback was starting, so it was not switched in.`
      : `The rollback was ${end.status} before it went live.`,
    hint: `Look at \`${nd} deployments list\` to see what is live now. Traffic is not on the rolled-back version.`,
  }));
}

function normalised(settings: unknown): unknown {
  const parsed = buildSettingsSchema.safeParse(settings);
  return parsed.success ? parsed.data : settings;
}

const SCALAR_SETTINGS =["port", "healthCheckPath", "cpuLimit", "memoryLimitMb"] as const;

/**
 * A rollback restores a version, not its settings: the old version runs with the settings in its snapshot, while the
 * app keeps the newer saved ones and the next deploy uses them. That surprises, so the answer says so, and only when
 * the two differ. Names every differing setting. A setting the snapshot does not hold (an old row) is not compared.
 */
export function savedSettingsNote(snapshot: Record<string, unknown> | null, theApp: Pick<AppRow, typeof SCALAR_SETTINGS[number] | "buildSettings">): string | null {
  const differing: string[] = [];
  for (const key of SCALAR_SETTINGS) {
    const was = snapshot?.[key];
    if (was !== undefined && was !== theApp[key]) differing.push(`${key} ${String(was)} (saved: ${String(theApp[key])})`);
  }
  // Build settings are a nested object: named, not printed. Both sides go through the schema first, so a snapshot made
  // before a setting existed (the key is absent) equals a saved value that is that setting's default (null).
  const build = snapshot?.["buildSettings"];
  if (build !== undefined && !isDeepStrictEqual(normalised(build), normalised(theApp.buildSettings))) differing.push("buildSettings (the saved ones differ)");
  if (differing.length === 0) return null;
  return `This version runs with the settings it was deployed with: ${differing.join(", ")}. A rollback restores a version, not its settings, so the next deploy uses the saved ones. If the old settings are the right ones, change them with \`${nd} apps set\` before you deploy again.`;
}

/** What the route does for `?dryRun=true`: the same rules, nothing written. */
export async function planRollback(db: DbOrTx, theApp: AppRow, deploymentId: string | undefined, now: Date) {
  const choice = await chooseTarget(db, theApp, deploymentId);
  const { age, summary } = describeTarget(choice, now);
  return { choice, age, summary };
}

