import { inArray, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { deployment } from "../db/schema.ts";
import { pruneDanglingLayers } from "../docker/images.ts";
import { buildCacheVolume, listBuildCacheVolumes, removeVolume } from "../docker/volumes.ts";
import { reasonOf, type Logger } from "../logger.ts";
import { BUILDING } from "./statuses.ts";

/** Untagged image layers and idle build caches are cleared this often at most (the worker's upkeep tick is once a minute). */
export const DISK_UPKEEP_MS = 3_600_000;
/** A build cache whose app has not built for this long is removed; the next build of that app starts cold. */
export const IDLE_CACHE_MS = 14 * 86_400_000;

export interface CacheVolume { name: string; createdAt: Date | undefined }

/** The build caches to remove: no build of the app is waiting or running, and the last build (or, for a cache no app owns, its creation) is older than `idleMs`. */
export function idleCacheVolumes(o: { volumes: CacheVolume[]; appIds: string[]; lastBuildEnd: Map<string, Date>; building: Set<string>; now: Date; idleMs?: number }): string[] {
  const byName = new Map(o.appIds.map((id) => [buildCacheVolume(id), id]));
  const idle = o.idleMs ?? IDLE_CACHE_MS;
  return o.volumes.filter((v) => {
    const appId = byName.get(v.name);
    if (appId && o.building.has(appId)) return false;
    const last = (appId ? o.lastBuildEnd.get(appId) : undefined) ?? v.createdAt;
    return !!last && o.now.getTime() - last.getTime() > idle;
  }).map((v) => v.name);
}

export interface UpkeepInput {
  /** Apps with a build queued or running. Layers are only pruned, and caches only removed, while there is none (see removeImage on the race). */
  building: Set<string>;
  pruneLayers: boolean;
  volumes: CacheVolume[];
  appIds: string[];
  lastBuildEnd: Map<string, Date>;
  now: Date;
}

export async function diskUpkeep(i: UpkeepInput, ops: { pruneLayers: () => Promise<void>; removeVolume: (name: string) => Promise<void> }): Promise<{ pruned: boolean; removed: string[] }> {
  if (i.building.size > 0) return { pruned: false, removed: [] };
  if (i.pruneLayers) await ops.pruneLayers();
  const removed = idleCacheVolumes(i);
  for (const name of removed) await ops.removeVolume(name);
  return { pruned: i.pruneLayers, removed };
}

/** `diskUpkeep` on the server's data, at most once per `everyMs`. A failure is logged and tried again at the next interval. */
export function throttledDiskUpkeep(db: Db, o: { log?: Logger; pruneLayers: boolean; everyMs?: number; now?: () => number }): () => Promise<void> {
  let last = -Infinity;
  const now = o.now ?? Date.now;
  return async () => {
    if (now() - last < (o.everyMs ?? DISK_UPKEEP_MS)) return;
    last = now();
    try {
      const building = new Set((await db.select({ appId: deployment.appId }).from(deployment).where(inArray(deployment.status, [...BUILDING]))).map((r) => r.appId));
      const ended = await db.select({ appId: deployment.appId, at: sql<Date>`max(coalesce(${deployment.finishedAt}, ${deployment.startedAt}, ${deployment.createdAt}))` }).from(deployment).groupBy(deployment.appId);
      const appIds = ended.map((r) => r.appId);
      const r = await diskUpkeep(
        { building, pruneLayers: o.pruneLayers, volumes: await listBuildCacheVolumes(), appIds, lastBuildEnd: new Map(ended.map((e) => [e.appId, new Date(e.at)])), now: new Date(now()) },
        { pruneLayers: pruneDanglingLayers, removeVolume },
      );
      if (r.removed.length) o.log?.warn({ volumes: r.removed }, "Removed the build caches of apps that have not built for two weeks.");
    } catch (e) {
      o.log?.warn({ reason: reasonOf(e) }, "The disk upkeep failed; the next one tries again.");
    }
  };
}
