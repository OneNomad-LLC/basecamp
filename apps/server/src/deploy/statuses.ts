import type { DeploymentStatus } from "@nomad-deploy/schema/entities/deployment";

// The sets of deployment statuses the server reasons about, in one place. Who owns a row in each state is in deploy.job.ts.

/** The deploy job owns the row (`starting`, `checking`): only it moves it on. */
export const ACTIVE = ["starting", "checking"] as const satisfies readonly DeploymentStatus[];

/** Waiting for a build, or being built. */
export const BUILDING = ["queued", "building"] as const satisfies readonly DeploymentStatus[];

/** Not finished: a cancel applies, a deploy of it is under way, and retention leaves its image and log alone. */
export const IN_PROGRESS = ["queued", "building", "starting", "checking"] as const satisfies readonly DeploymentStatus[];

/** Ended without serving now: nothing routes to it and its container is not wanted. */
export const RETIRED = ["superseded", "failed", "cancelled"] as const satisfies readonly DeploymentStatus[];

/** Ended, or serving: nothing more will be written to its log. */
export const FINAL = ["live", ...RETIRED] as const satisfies readonly DeploymentStatus[];

/** How many earlier deployments that went live keep their image (and source), on top of the one live now: what a rollback can reach. The API reports it as `app.rollbackVersionsKept`. */
export const KEEP_PREVIOUS_LIVE_DEPLOYMENTS = 10;

export const isFinal = (status: string): boolean => (FINAL as readonly string[]).includes(status);
export const isInProgress = (status: string): boolean => (IN_PROGRESS as readonly string[]).includes(status);
