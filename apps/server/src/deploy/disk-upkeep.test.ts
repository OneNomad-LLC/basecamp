import { describe, expect, it, vi } from "vitest";
import { diskUpkeep, idleCacheVolumes } from "./disk-upkeep.ts";
import { buildCacheVolume } from "../docker/volumes.ts";

const DAY = 86_400_000;
const now = new Date("2026-12-08T12:00:00Z");
const ago = (days: number) => new Date(now.getTime() - days * DAY);
const base = {
  volumes: [{ name: buildCacheVolume("app_old"), createdAt: ago(60) }, { name: buildCacheVolume("app_new"), createdAt: ago(60) }, { name: buildCacheVolume("app_gone"), createdAt: ago(20) }],
  appIds: ["app_old", "app_new"],
  lastBuildEnd: new Map([["app_old", ago(15)], ["app_new", ago(2)]]),
  now,
};

describe("idle build caches", () => {
  it("picks apps idle over 14 days and caches no app owns, not recent ones or ones building", () => {
    expect(idleCacheVolumes({ ...base, building: new Set() })).toEqual([buildCacheVolume("app_old"), buildCacheVolume("app_gone")]);
    expect(idleCacheVolumes({ ...base, building: new Set(["app_old"]) })).toEqual([buildCacheVolume("app_gone")]);
  });
});

describe("disk upkeep", () => {
  const ops = () => ({ pruneLayers: vi.fn(async () => {}), removeVolume: vi.fn(async () => {}) });
  it("does nothing while a build is queued or running", async () => {
    const o = ops();
    await diskUpkeep({ ...base, building: new Set(["app_new"]), pruneLayers: true }, o);
    expect(o.pruneLayers).not.toHaveBeenCalled();
    expect(o.removeVolume).not.toHaveBeenCalled();
  });
  it("prunes and removes idle caches when no build is active, and skips the prune when it is turned off", async () => {
    const o = ops();
    expect(await diskUpkeep({ ...base, building: new Set(), pruneLayers: true }, o)).toEqual({ pruned: true, removed: [buildCacheVolume("app_old"), buildCacheVolume("app_gone")] });
    expect(o.removeVolume).toHaveBeenCalledTimes(2);
    const off = ops();
    await diskUpkeep({ ...base, building: new Set(), pruneLayers: false }, off);
    expect(off.pruneLayers).not.toHaveBeenCalled();
  });
});
