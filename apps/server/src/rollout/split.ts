import { and, eq, inArray } from "drizzle-orm";
import type { RolloutStatus } from "@onenomad/schema/entities/rollout";
import type { DbOrTx } from "../db/client.ts";
import { app, deployment, rollout } from "../db/schema.ts";
import { settingsOf } from "../deploy/facts.ts";
import { containerName } from "../deploy/names.ts";
import type { RolloutSplit } from "../proxy/caddy.ts";
import { percentAt } from "./machine.ts";

// What the rest of the server needs to know about a running release (task 10.5): which release is active, the route's split, and which containers must not be stopped.

export const ACTIVE_STATUSES = ["progressing", "held"] as const satisfies readonly RolloutStatus[];
export type RolloutRow = typeof rollout.$inferSelect;

/** The environment's release that is running (progressing or held), if any. */
export async function activeRolloutOf(db: DbOrTx, environmentId: string): Promise<RolloutRow | undefined> {
  const [row] = await db.select().from(rollout).where(and(eq(rollout.environmentId, environmentId), inArray(rollout.status, ACTIVE_STATUSES)));
  return row;
}

/** The deployments a running release still needs (its old version): `retireContainers` leaves them alone. */
export async function baselinesInUse(db: DbOrTx): Promise<Set<string>> {
  const rows = await db.select({ id: rollout.previousDeploymentId }).from(rollout).where(inArray(rollout.status, ACTIVE_STATUSES));
  return new Set(rows.map((r) => r.id));
}

/** The split the route of `current` has while a release of it runs; undefined when none does (the route then serves `current` alone). */
export async function rolloutSplitFor(db: DbOrTx, current: Pick<typeof deployment.$inferSelect, "id" | "environmentId">, theApp: typeof app.$inferSelect): Promise<RolloutSplit | undefined> {
  const active = await activeRolloutOf(db, current.environmentId);
  if (!active || active.deploymentId !== current.id) return undefined;
  const [base] = await db.select().from(deployment).where(eq(deployment.id, active.previousDeploymentId));
  if (!base) return undefined;
  return { upstream: `${containerName(base.id)}:${settingsOf(base, theApp).port}`, deploymentId: base.id, percent: percentAt(active.stages, active.stageIndex) };
}
