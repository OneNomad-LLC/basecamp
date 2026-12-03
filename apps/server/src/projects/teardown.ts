import { eq } from "drizzle-orm";
import { ApiException, apiError } from "@nomad-deploy/schema/errors";
import { deleteAppUploads } from "../build/upload.ts";
import type { Db } from "../db/client.ts";
import { deployment } from "../db/schema.ts";
import { docker } from "../docker/client.ts";
import { listContainers, removeContainer } from "../docker/containers.ts";
import { DockerError, isNotFound, mapDockerError } from "../docker/errors.ts";
import { listImages, removeImage } from "../docker/images.ts";
import { deleteLogs } from "../logs/store.ts";
import { listRoutes, removeRoute } from "../proxy/caddy.ts";

// Removes everything an app has outside the database. The caller deletes the rows afterwards, in a transaction.
//
// Order, and why: the rows go LAST, so a failure at any step leaves the app in the database and the delete can
// simply be called again. Every step treats "already gone" as success, so a retry skips what was done.
//   1. proxy routes   stop sending visitors to containers we are about to remove
//   2. containers     force-removed, found by our owner label
//   3. images         by owner label (nothing left uses them once the containers are gone)
//   4. build cache    the volume nomad-buildcache-<appId>
//   5. uploads        archives on disk and their rows
//   6. deployment logs  the files on disk, needing the deployment ids that the rows still hold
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
  removeVolume(name: string): Promise<void>;
  deleteAppUploads: typeof deleteAppUploads;
  deleteLogs: typeof deleteLogs;
}

// shortcut: the docker module has no volume helper, so this calls the Docker client directly, and the name
// repeats the default in build/railpack.ts (`nomad-buildcache-<appId>`). Upgrade by adding removeVolume to
// docker/ and a shared name function, then drop both here.
export const buildCacheVolume = (appId: string): string => `nomad-buildcache-${appId.replace(/[^a-zA-Z0-9_.-]/g, "_")}`;
async function removeVolume(name: string): Promise<void> {
  try {
    await docker().getVolume(name).remove();
  } catch (err) {
    if (!isNotFound(err)) throw mapDockerError(err, `volume "${name}"`);
  }
}

export const realOps: TeardownOps = {
  listRoutes, removeRoute, listContainers, removeContainer, listImages, removeImage, removeVolume, deleteAppUploads, deleteLogs,
};

export interface TeardownEnv {
  dataDir: string;
  caddyAdminUrl: string;
}

export async function removeAppOutsideDatabase(db: Db, env: TeardownEnv, appId: string, ops: TeardownOps = realOps): Promise<void> {
  try {
    const deployments = (await db.select({ id: deployment.id }).from(deployment).where(eq(deployment.appId, appId))).map((d) => d.id);

    // An app that never had a deployment has no route, so Caddy is not needed (and not asked).
    if (deployments.length) {
      const ids = new Set(deployments);
      for (const r of await ops.listRoutes({ adminUrl: env.caddyAdminUrl })) {
        if (ids.has(r.deploymentId)) await ops.removeRoute(r.hostname, { adminUrl: env.caddyAdminUrl });
      }
    }
    for (const c of await ops.listContainers({ appId })) await ops.removeContainer(c.id, { force: true });
    for (const i of await ops.listImages({ appId })) await ops.removeImage(i.id, { force: true });
    await ops.removeVolume(buildCacheVolume(appId));
    await ops.deleteAppUploads(db, env.dataDir, appId);
    for (const id of deployments) await ops.deleteLogs({ dataDir: env.dataDir, deploymentId: id });
  } catch (e) {
    if (!(e instanceof DockerError)) throw e;
    throw new ApiException(apiError("internal", { cause: e.code }, {
      message: `The app's containers or images could not be removed: ${e.message}`,
      hint: "The app is still listed, and some of what belongs to it may already be gone. Check that Docker is running, then delete it again: the delete can be repeated safely.",
    }));
  }
}
