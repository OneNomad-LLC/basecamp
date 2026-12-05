import { hostname as machineName } from "node:os";
import { and, desc, eq, gte, inArray, or, sql } from "drizzle-orm";
import { isActiveRollout, type Rollout } from "@onenomad/schema/entities/rollout";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { takeLease } from "../cron/scheduler.ts";
import type { Db, DbOrTx } from "../db/client.ts";
import { app, deployment, environment, rollout } from "../db/schema.ts";
import { containerName } from "../deploy/names.ts";
import { settingsOf } from "../deploy/facts.ts";
import { inspectContainer } from "../docker/containers.ts";
import { logError, type Logger } from "../logger.ts";
import { sleep } from "../sleep.ts";
import { advanceAt, decide, errorRateOf, percentAt, type MachineState } from "./machine.ts";
import { activeRolloutOf, ACTIVE_STATUSES, type RolloutRow } from "./split.ts";

// Rolling releases (task 10.5). A production deploy of an app with rolling releases on leaves its old version running and starts a release (a row, made in the deploy's
// own switch: see `planRollout`). From then on this manager moves the release: every few seconds it adds up what the new version answered (`observe`, fed by the access
// log), and `decide` (machine.ts) says whether to wait, go to the next stage, finish, or roll back. A person can hold, resume, promote or abort at any time.
// Everything that matters is in the `rollout` table, so a restart carries on where it stopped: `start` sets the proxy's routes right from it.

export const ROLLOUT_TICK_MS = 5_000;
export const RETIRE_GRACE_MS = 10_000;
const LEASE = "rollout";

/** What the manager does to the outside, so the stage logic is tested without Docker and a proxy. */
export interface RolloutOps {
  /** Makes the proxy's routes for the app (its address and its custom domains) say what the database says. */
  syncRoutes(appId: string): Promise<void>;
  /** Stops the containers nothing wants any more (the old version once a release is over). */
  retire(appId: string): Promise<void>;
}

export interface RolloutManagerOptions {
  db: Db;
  clock: () => Date;
  ops: RolloutOps;
  log?: Logger;
  tickMs?: number;
  /** How long the old version keeps running after the proxy stopped sending it traffic. Default 10 seconds. */
  retireGraceMs?: number;
  holder?: string;
  /** No timer: the caller runs `tick()` (tests). */
  manual?: boolean;
}

const conflict = (reason: "rollout_over" | "rollout_held" | "rollout_not_held", message: string, hint: string) => new ApiException(apiError("conflict", { reason }, { message, hint }));
const notFound = () => new ApiException(apiError("not_found"));

export const stateOf = (r: RolloutRow): MachineState => ({ held: r.status === "held", autoAdvance: r.autoAdvance, stages: r.stages, stageIndex: r.stageIndex, stageStartedAt: r.stageStartedAt, requests: r.requests, errors: r.errors });

export function toRollout(r: RolloutRow): Rollout {
  const active = isActiveRollout(r.status);
  const s = stateOf(r);
  return {
    id: r.id as Rollout["id"], status: r.status, deploymentId: r.deploymentId as Rollout["deploymentId"], previousDeploymentId: r.previousDeploymentId as Rollout["previousDeploymentId"],
    stages: r.stages, autoAdvance: r.autoAdvance, stageIndex: r.stageIndex, percent: r.status === "completed" ? 100 : active ? percentAt(r.stages, r.stageIndex) : 0,
    stageStartedAt: r.stageStartedAt.toISOString(), nextAdvanceAt: active ? advanceAt(s)?.toISOString() ?? null : null,
    requests: r.requests, errors: r.errors, errorRate: errorRateOf(s), reason: r.reason, createdAt: r.createdAt.toISOString(), finishedAt: r.finishedAt?.toISOString() ?? null,
  };
}

// ---- starting one, inside the deploy's switch ------------------------------------------------------------------

type DeploymentRow = typeof deployment.$inferSelect;

/**
 * Decides, inside the switch's transaction (the environment is locked), whether the deployment going live starts a release, and closes the release that was running (a
 * newer deploy or a rollback replaces it). A release starts when the app has them on, this is a production deploy that is not a rollback, and the version to keep (the
 * live one, or the old side of the release being replaced) is still running. Returns that version, or null for a plain switch.
 */
export async function planRollout(tx: DbOrTx, dep: DeploymentRow, outgoing: DeploymentRow | undefined, theApp: typeof app.$inferSelect): Promise<DeploymentRow | null> {
  const active = await activeRolloutOf(tx, dep.environmentId);
  const [env] = await tx.select({ kind: environment.kind }).from(environment).where(eq(environment.id, dep.environmentId));
  const rollback = dep.configSnapshot?.["rollback"] !== undefined;
  const keepId = active ? active.previousDeploymentId : outgoing?.id;
  let keep: DeploymentRow | undefined;
  if (theApp.rolloutEnabled && env?.kind === "production" && !rollback && keepId && keepId !== dep.id) {
    [keep] = await tx.select().from(deployment).where(eq(deployment.id, keepId));
    if (keep && !(await inspectContainer(containerName(keep.id)))?.running) keep = undefined;
  }
  if (active) {
    // Its new version is the one this switch replaces, so the statuses move with the switch; only the release ends here.
    await tx.update(rollout).set({ status: "aborted", reason: rollback ? "A rollback replaced it." : "A newer deployment replaced it.", finishedAt: sql`now()` }).where(eq(rollout.id, active.id));
  }
  return keep ?? null;
}

/** Writes the release for `dep` (live in this transaction) against `keep`, which is still running. */
export async function openRollout(tx: DbOrTx, dep: DeploymentRow, keep: DeploymentRow, theApp: typeof app.$inferSelect): Promise<RolloutRow> {
  const [row] = await tx.insert(rollout).values({
    id: newId(idPrefixes.rollout), organisationId: dep.organisationId, appId: dep.appId, environmentId: dep.environmentId, deploymentId: dep.id, previousDeploymentId: keep.id,
    status: "progressing", stages: theApp.rolloutStages, autoAdvance: theApp.rolloutAutoAdvance,
  }).onConflictDoUpdate({ target: rollout.deploymentId, set: { status: "progressing", previousDeploymentId: keep.id } }).returning();
  return row!;
}

/** The route's split for a release that is about to start: the version kept, and the first stage's share. */
export const firstSplit = (keep: DeploymentRow, theApp: typeof app.$inferSelect) => ({ upstream: `${containerName(keep.id)}:${settingsOf(keep, theApp).port}`, deploymentId: keep.id, percent: percentAt(theApp.rolloutStages, 0) });

// ---- the manager -----------------------------------------------------------------------------------------------

export class RolloutManager {
  private readonly o: RolloutManagerOptions;
  private pending = new Map<string, { requests: number; errors: number }>();
  /** Apps whose routes did not follow a change (the proxy was down): tried again on the next tick. */
  private dirty = new Set<string>();
  private running: Promise<void> | null = null;
  private readonly stopped = new AbortController();
  private loop: Promise<void> = Promise.resolve();

  constructor(o: RolloutManagerOptions) { this.o = o; }

  /** Sets the proxy's routes right for every release that is running or ended lately (a restart, or a proxy that was reset), then starts the timer. */
  async start(): Promise<void> {
    const since = new Date(this.o.clock().getTime() - 24 * 3_600_000);
    const rows = await this.o.db.selectDistinct({ appId: rollout.appId }).from(rollout).where(or(inArray(rollout.status, ACTIVE_STATUSES), gte(rollout.finishedAt, since)));
    for (const { appId } of rows) await this.sync(appId).catch((e: unknown) => { if (this.o.log) logError(this.o.log, e, "The routes of a rolling release could not be set right; they are tried again every few seconds.", { appId }); });
    if (this.o.manual) return;
    const holder = this.o.holder ?? `${machineName()}-${process.pid}`;
    this.loop = (async () => {
      while (!this.stopped.signal.aborted) {
        await sleep(this.o.tickMs ?? ROLLOUT_TICK_MS, this.stopped.signal);
        if (this.stopped.signal.aborted) break;
        const lease = await takeLease(this.o.db, holder, this.o.clock(), LEASE).catch(() => "no" as const);
        if (lease !== "no") await this.tick();
      }
    })();
  }

  async stop(): Promise<void> {
    this.stopped.abort();
    await this.loop;
    await this.running;
  }

  /** One request the new version of a release answered (the access log's `version`): counted for the 5xx rule. Synchronous and cheap. */
  observe(version: string | undefined, status: number): void {
    if (!version) return;
    const c = this.pending.get(version) ?? { requests: 0, errors: 0 };
    c.requests++;
    if (status >= 500 && status < 600) c.errors++;
    this.pending.set(version, c);
  }

  /** Adds the counted requests to their releases (only the new version of a release that is running counts), then moves each release that is due. */
  tick(): Promise<void> {
    if (this.running) return this.running;
    this.running = this.round().catch((e: unknown) => { if (this.o.log) logError(this.o.log, e, "The rolling releases could not run their round; they try again in a few seconds.", {}); }).finally(() => { this.running = null; });
    return this.running;
  }

  private async round(): Promise<void> {
    const { db } = this.o;
    const counted = this.pending;
    this.pending = new Map();
    for (const [version, c] of counted) {
      await db.update(rollout).set({ requests: sql`${rollout.requests} + ${c.requests}`, errors: sql`${rollout.errors} + ${c.errors}` })
        .where(and(eq(rollout.deploymentId, version), inArray(rollout.status, ACTIVE_STATUSES)));
    }
    for (const appId of [...this.dirty]) await this.sync(appId);
    const now = this.o.clock();
    for (const row of await db.select().from(rollout).where(inArray(rollout.status, ACTIVE_STATUSES))) {
      try {
        const d = decide(stateOf(row), now);
        if (d.do === "advance") await this.change(row.id, (tx, r) => this.next(tx, r, false), row.stageIndex);
        else if (d.do === "complete") await this.change(row.id, (tx, r) => this.next(tx, r, true), row.stageIndex);
        else if (d.do === "rollback") await this.change(row.id, (tx, r) => this.revert(tx, r, "rolled_back", d.reason));
      } catch (e) {
        if (this.o.log) logError(this.o.log, e, "A rolling release could not be moved; it is tried again in a few seconds.", { rolloutId: row.id });
      }
    }
  }

  // ---- what a person does

  async list(appId: string, limit = 20): Promise<RolloutRow[]> {
    return this.o.db.select().from(rollout).where(eq(rollout.appId, appId)).orderBy(desc(rollout.createdAt)).limit(limit);
  }

  async get(appId: string, id: string): Promise<RolloutRow> {
    const [row] = await this.o.db.select().from(rollout).where(and(eq(rollout.id, id), eq(rollout.appId, appId)));
    if (!row) throw notFound();
    return row;
  }

  hold(appId: string, id: string): Promise<RolloutRow> {
    return this.change(id, async (tx, r) => {
      if (r.status === "held") throw conflict("rollout_held", "The release is already held.", "Resume it to let it go on.");
      return { row: await this.set(tx, r, { status: "held" }), sync: false };
    }, undefined, appId);
  }

  resume(appId: string, id: string): Promise<RolloutRow> {
    return this.change(id, async (tx, r) => {
      if (r.status !== "held") throw conflict("rollout_not_held", "The release is not held.", "Only a held release can be resumed.");
      return { row: await this.set(tx, r, { status: "progressing", stageStartedAt: this.o.clock() }), sync: false };
    }, undefined, appId);
  }

  promote(appId: string, id: string, complete: boolean): Promise<RolloutRow> {
    return this.change(id, (tx, r) => this.next(tx, r, complete), undefined, appId);
  }

  abort(appId: string, id: string): Promise<RolloutRow> {
    return this.change(id, (tx, r) => this.revert(tx, r, "aborted", "Someone sent everyone back to the old version."), undefined, appId);
  }

  // ---- the moves

  /** To the next stage, or (past the last, or `complete`) to everyone on the new version. */
  private async next(tx: DbOrTx, r: RolloutRow, complete: boolean): Promise<{ row: RolloutRow; sync: boolean; retire?: boolean }> {
    if (complete || r.stageIndex + 1 >= r.stages.length) return { row: await this.set(tx, r, { status: "completed", finishedAt: this.o.clock() }), sync: true, retire: true };
    return { row: await this.set(tx, r, { stageIndex: r.stageIndex + 1, stageStartedAt: this.o.clock(), requests: 0, errors: 0 }), sync: true };
  }

  /** Everyone back to the old version: it is live again, the new one is superseded and stops. */
  private async revert(tx: DbOrTx, r: RolloutRow, status: "aborted" | "rolled_back", reason: string): Promise<{ row: RolloutRow; sync: boolean; retire?: boolean }> {
    const flipped = await tx.update(deployment).set({ status: "superseded", keptUntil: null }).where(and(eq(deployment.id, r.deploymentId), eq(deployment.status, "live"))).returning({ id: deployment.id });
    if (flipped.length > 0) await tx.update(deployment).set({ status: "live" }).where(and(eq(deployment.id, r.previousDeploymentId), eq(deployment.status, "superseded")));
    return { row: await this.set(tx, r, { status, reason, finishedAt: this.o.clock() }), sync: true, retire: true };
  }

  private async set(tx: DbOrTx, r: RolloutRow, changes: Partial<Record<keyof typeof rollout.$inferInsert, unknown>>): Promise<RolloutRow> {
    const [row] = await tx.update(rollout).set(changes as Partial<typeof rollout.$inferInsert>).where(eq(rollout.id, r.id)).returning();
    return row!;
  }

  /**
   * One move under the environment's lock (the deploy's switch takes the same one): the row is read again, so a move that lost a race to another (a tick and a person, a
   * newer deploy) is refused or skipped instead of applied twice. `onlyAtStage`: the tick's move is dropped if the release has left that stage meanwhile.
   */
  private async change(id: string, move: (tx: DbOrTx, r: RolloutRow) => Promise<{ row: RolloutRow; sync: boolean; retire?: boolean }>, onlyAtStage?: number, appId?: string): Promise<RolloutRow> {
    const result = await this.o.db.transaction(async (tx) => {
      const [at] = await tx.select({ environmentId: rollout.environmentId, appId: rollout.appId }).from(rollout).where(eq(rollout.id, id));
      if (!at || (appId && at.appId !== appId)) throw notFound();
      await tx.select({ id: environment.id }).from(environment).where(eq(environment.id, at.environmentId)).for("update");
      const [row] = await tx.select().from(rollout).where(eq(rollout.id, id)).for("update");
      if (!row) throw notFound();
      if (!isActiveRollout(row.status)) {
        if (onlyAtStage !== undefined) return { row, sync: false, retire: false };
        throw conflict("rollout_over", `The release is already over (${row.status.replace("_", " ")}).`, "Nothing to change: it only applies to a release that is progressing or held.");
      }
      if (onlyAtStage !== undefined && row.stageIndex !== onlyAtStage) return { row, sync: false, retire: false };
      return await move(tx, row);
    });
    if (result.sync) await this.sync(result.row.appId);
    if (result.retire) this.retireLater(result.row.appId);
    return result.row;
  }

  /** The proxy follows the database. A proxy that does not answer is remembered, and tried again every tick. */
  private async sync(appId: string): Promise<void> {
    try {
      await this.o.ops.syncRoutes(appId);
      this.dirty.delete(appId);
    } catch (e) {
      this.dirty.add(appId);
      throw e;
    }
  }

  private retireLater(appId: string): void {
    const timer = setTimeout(() => { this.o.ops.retire(appId).catch((e: unknown) => { if (this.o.log) logError(this.o.log, e, "The old version of a finished release could not be stopped; it is stopped after the next deploy or server start.", { appId }); }); }, this.o.retireGraceMs ?? RETIRE_GRACE_MS);
    timer.unref();
  }
}
