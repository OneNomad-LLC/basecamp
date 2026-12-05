import { and, eq, gt, sql } from "drizzle-orm";
import type { DbOrTx } from "../db/client.ts";
import { app, deployment } from "../db/schema.ts";
import { inspectContainer } from "../docker/containers.ts";
import { gateAvailable, serverDial, type PreviousVersion, type Route } from "../proxy/caddy.ts";
import { isGatedApp } from "../gate/index.ts";
import { frameworkOf, settingsOf } from "./facts.ts";
import { containerName } from "./names.ts";

// Skew protection for Next.js apps (task 5.3, F14). The build stamps the deployment's id on its assets (`?dpl=`) and on RSC and
// server-action requests (`x-deployment-id`); after a switch the previous version keeps running for a window, and the app's route
// sends requests that carry its id to it (proxy/caddy.ts). Only the immediately previous version is kept, to bound memory.

type DeploymentRow = typeof deployment.$inferSelect;
type AppRow = typeof app.$inferSelect;

/** The platform sets this on the build and the container of a Next.js app; a variable of the same name does not win (a different id would break the routing). */
export const NEXT_DEPLOYMENT_ID_ENV = "NEXT_DEPLOYMENT_ID";

/**
 * The id the deployment's build stamped on its assets: recorded in the snapshot at build time (a rollback row copies it, so it keeps the id
 * of the build it runs). Null for a deployment built before skew protection existed, or an app that is not Next.js: nothing is kept for it.
 */
export function skewIdOf(dep: Pick<DeploymentRow, "configSnapshot">): string | null {
  const id = dep.configSnapshot?.["skewId"];
  return frameworkOf(dep) === "nextjs" && typeof id === "string" && /^[A-Za-z0-9_-]+$/.test(id) ? id : null;
}

/** How long the previous version of this app is kept: the setting's minutes, or a test's own length. Zero turns it off. */
export const skewWindowMs = (theApp: Pick<AppRow, "skewProtectionMinutes">, override?: number): number => override ?? theApp.skewProtectionMinutes * 60_000;

/** Whether replacing `old` by `next` keeps `old` running: both are Next.js builds with ids, and the app has a window. */
export const keepsPrevious = (old: DeploymentRow, next: DeploymentRow, theApp: Pick<AppRow, "skewProtectionMinutes">, overrideMs?: number): boolean =>
  skewWindowMs(theApp, overrideMs) > 0 && skewIdOf(old) !== null && skewIdOf(next) !== null && skewIdOf(old) !== skewIdOf(next);

/** The route's `previous` for `current` when `kept` runs, else undefined. */
export async function previousOf(current: DeploymentRow, kept: DeploymentRow | undefined, theApp: AppRow): Promise<PreviousVersion | undefined> {
  const keptId = kept ? skewIdOf(kept) : null;
  if (!kept || !keptId || !skewIdOf(current) || keptId === skewIdOf(current)) return undefined;
  if (!(await inspectContainer(containerName(kept.id)))?.running) return undefined; // a dead upstream would answer labelled requests with an error
  return { upstream: `${containerName(kept.id)}:${settingsOf(kept, theApp).port}`, deploymentId: kept.id, skewId: keptId };
}

/** The deployment of this environment that is superseded but kept running for now (at most one), or undefined. */
export async function keptDeployment(db: DbOrTx, environmentId: string): Promise<DeploymentRow | undefined> {
  const [kept] = await db.select().from(deployment)
    .where(and(eq(deployment.environmentId, environmentId), eq(deployment.status, "superseded"), gt(deployment.keptUntil, sql`now()`)));
  return kept;
}

/** The route `current` is served on, with its kept previous version when there is one, the server's reserved paths when the server knows its own address, and the gate when the app has an edge policy (task 10.1). */
export async function routeFor(db: DbOrTx, hostname: string, current: DeploymentRow, theApp: AppRow): Promise<Route> {
  const previous = await previousOf(current, await keptDeployment(db, current.environmentId), theApp);
  return { hostname, upstream: `${containerName(current.id)}:${settingsOf(current, theApp).port}`, deploymentId: current.id, ...(previous ? { previous } : {}), ...(serverDial() ? { server: true } : {}), ...(gateAvailable() && isGatedApp(theApp.id) ? { gate: true } : {}) };
}

/** Two routes for the same address that differ in nothing a request can see. */
export const sameRoute = (a: Route | null, b: Route): boolean =>
  !!a && a.upstream === b.upstream && a.deploymentId === b.deploymentId && JSON.stringify(a.previous ?? null) === JSON.stringify(b.previous ?? null) && !!a.server === !!b.server && !!a.gate === !!b.gate;
