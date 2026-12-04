import { and, eq, inArray, sql } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { deleteAppUploads } from "../build/upload.ts";
import type { Db } from "../db/client.ts";
import { deployment, domain, environment, job } from "../db/schema.ts";
import { listContainers, removeContainer } from "../docker/containers.ts";
import { DockerError } from "../docker/errors.ts";
import { listImages, removeImage } from "../docker/images.ts";
import { buildCacheVolume, nextCacheVolume, removeVolume } from "../docker/volumes.ts";
import { IN_PROGRESS } from "../deploy/statuses.ts";
import { cancelJob } from "../jobs/queue.ts";
import { sleep } from "../sleep.ts";
import { deleteLogs } from "../logs/store.ts";
import { listRoutes, removeDomainRoute, removeRoute } from "../proxy/caddy.ts";

// Removes everything an app has outside the database. The caller deletes the rows afterwards, in a transaction.
//
// Step 0 comes first: a build or deploy of the app may be in flight. Its deployment is marked cancelled under the
// environment's row lock (the route switch takes the same lock and re-reads the status, so a switch either finished
// before this or sees the cancel), its jobs are cancelled, and teardown waits for them to end. Their own clean-up
// removes the container and image they made, so nothing is created after the steps below have looked.
//
// Order, and why: the rows go LAST, so a failure at any step leaves the app in the database and the delete can
// simply be called again. Every step treats "already gone" as success, so a retry skips what was done.
//   0. in-flight work  cancel the app's builds and deploys and wait until they have stopped
//   1. proxy routes   stop sending visitors to containers we are about to remove
//   2. containers     force-removed, found by our owner label
//   3. images         by owner label (nothing left uses them once the containers are gone)
//   4. build cache    the volume nomad-buildcache-<appId>, and a Next.js app's cache volume nomad-nextcache-<appId>
//   5. uploads        archives on disk and their rows
//   6. deployment logs  the files on disk, needing the deployment ids that the rows still hold
//   7. job rows        the build and deploy jobs of those deployments
// What fails the delete: Caddy or Docker unreachable (the error says so and the app is untouched).
// Phase 1 has no databases or buckets attached to a project. When they arrive, remove them in the project
// delete, after every app (an app may use them), and before the rows, with the same idempotent shape.

export interface TeardownOps {
  listRoutes: typeof listRoutes;
  removeRoute: typeof removeRoute;
  listContainers: typeof listContainers;
  removeContainer: typeof removeContainer;
  listImages: typeof listImages;
  removeImage: typeof removeImage;
  removeVolume: typeof removeVolume;
  deleteAppUploads: typeof deleteAppUploads;
  deleteLogs: typeof deleteLogs;
}

export const realOps: TeardownOps = {
  listRoutes, removeRoute, listContainers, removeContainer, listImages, removeImage, removeVolume, deleteAppUploads, deleteLogs,
};

export interface TeardownEnv {
  dataDir: string;
  caddyAdminUrl: string;
  /** How long to wait for in-flight jobs to stop. Default 60 s. */
  stopWaitMs?: number;
}

const JOB_TYPES = ["fetch_source", "build", "deploy"];
const payloadIn = (ids: string[]) => sql`${job.payload}->>'deploymentId' in (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`;

/** With `environmentId`, only that environment's work is stopped (a preview's removal); without, the whole app's. */
export async function stopInFlightWork(db: Db, appId: string, deploymentIds: string[], waitMs: number, environmentId?: string): Promise<void> {
  if (deploymentIds.length === 0) return;
  await db.transaction(async (tx) => {
    await tx.select({ id: environment.id }).from(environment).where(environmentId ? eq(environment.id, environmentId) : eq(environment.appId, appId)).orderBy(environment.id).for("update");
    await tx.update(deployment).set({ status: "cancelled", finishedAt: sql`now()` })
      .where(and(eq(deployment.appId, appId), environmentId ? eq(deployment.environmentId, environmentId) : undefined, inArray(deployment.status, IN_PROGRESS)));
  });
  const mine = and(inArray(job.type, JOB_TYPES), payloadIn(deploymentIds));
  for (const j of await db.select({ id: job.id }).from(job).where(and(mine, inArray(job.status, ["queued", "running"])))) await cancelJob(db, j.id);
  const end = Date.now() + waitMs;
  while ((await db.select({ id: job.id }).from(job).where(and(mine, eq(job.status, "running"))).limit(1)).length > 0) {
    if (Date.now() > end) {
      throw new ApiException(apiError("internal", {}, {
        message: "A build or deploy of this app is still stopping.",
        hint: "Wait a minute, then delete it again: the delete can be repeated safely.",
      }));
    }
    await sleep(100);
  }
}

export async function removeAppOutsideDatabase(db: Db, env: TeardownEnv, appId: string, ops: TeardownOps = realOps): Promise<void> {
  try {
    const deployments = (await db.select({ id: deployment.id }).from(deployment).where(eq(deployment.appId, appId))).map((d) => d.id);
    await stopInFlightWork(db, appId, deployments, env.stopWaitMs ?? 60_000);

    // An app that never had a deployment has no route, so Caddy is not needed (and not asked).
    if (deployments.length) {
      const ids = new Set(deployments);
      for (const r of await ops.listRoutes({ adminUrl: env.caddyAdminUrl })) {
        if (ids.has(r.deploymentId)) await ops.removeRoute(r.hostname, { adminUrl: env.caddyAdminUrl });
      }
    }
    // The app's custom domains: their rows go with the app, their routes must go here (only asked when there are any).
    for (const d of await db.select({ hostname: domain.hostname }).from(domain).where(and(eq(domain.appId, appId), eq(domain.status, "verified")))) {
      await removeDomainRoute(d.hostname, { adminUrl: env.caddyAdminUrl });
    }
    for (const c of await ops.listContainers({ appId })) await ops.removeContainer(c.id, { force: true });
    for (const i of await ops.listImages({ appId })) await ops.removeImage(i.id, { force: true });
    await ops.removeVolume(buildCacheVolume(appId));
    await ops.removeVolume(nextCacheVolume(appId)); // none for an app that is not Next.js: already gone counts as removed
    await ops.deleteAppUploads(db, env.dataDir, appId);
    for (const id of deployments) await ops.deleteLogs({ dataDir: env.dataDir, deploymentId: id });
    if (deployments.length) await db.delete(job).where(and(inArray(job.type, JOB_TYPES), payloadIn(deployments)));
  } catch (e) {
    if (!(e instanceof DockerError)) throw e;
    throw new ApiException(apiError("internal", { cause: e.code }, {
      message: `The app's containers or images could not be removed: ${e.message}`,
      hint: "The app is still listed, and some of what belongs to it may already be gone. Check that Docker is running, then delete it again: the delete can be repeated safely.",
    }));
  }
}
