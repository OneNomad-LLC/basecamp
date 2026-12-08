import { statfs } from "node:fs/promises";
import type { Db } from "../db/client.ts";
import { appEvent, organisation } from "../db/schema.ts";
import { idPrefixes, newId } from "@onenomad/schema/ids";

// The disk of the server's data folder: the same figure the host sampler stores, used to refuse a build that would fill it and to warn before it is full.

const GB = 1024 ** 3;
export interface DiskSpace { freeBytes: number; totalBytes: number }

export async function diskSpace(dir: string): Promise<DiskSpace> {
  const fs = await statfs(dir);
  return { freeBytes: fs.bavail * fs.bsize, totalBytes: fs.blocks * fs.bsize };
}

/** A build is not started with less than this free: 10 GB, or a tenth of a small disk. */
export const minFreeForBuild = (totalBytes: number): number => Math.min(10 * GB, totalBytes * 0.1);
export const tooFullToBuild = (d: DiskSpace): boolean => d.freeBytes < minFreeForBuild(d.totalBytes);

/** Thrown by the build job before anything is built; the diagnosis (kind `disk_full`) reads `space`. */
export class DiskLowError extends Error {
  readonly space: DiskSpace;
  constructor(space: DiskSpace) {
    super(`Only ${(space.freeBytes / GB).toFixed(1)} GB of ${(space.totalBytes / GB).toFixed(0)} GB is free on the server's disk, so this build was not started.`);
    this.space = space;
  }
}

export const ALERT_AT = 0.85;
export const REARM_BELOW = 0.8;

/** One reading: whether to alert now, and the state for the next. Alerts once when use reaches 85%, and not again until it has been below 80%. */
export function alertStep(alerted: boolean, usedFraction: number): { alerted: boolean; send: boolean } {
  if (alerted) return { alerted: usedFraction >= REARM_BELOW, send: false };
  return usedFraction >= ALERT_AT ? { alerted: true, send: true } : { alerted: false, send: false };
}

/** Takes one reading; on a crossing, leaves a `disk.high` event for each organisation's server channels (see notify/deliver.ts). `state` lives as long as the process: a restart while the disk is still above 85% says it once more. */
export async function checkDiskAlert(db: Db, state: { diskAlerted: boolean }, d: DiskSpace, at: Date): Promise<void> {
  if (d.totalBytes <= 0) return;
  const used = 1 - d.freeBytes / d.totalBytes;
  const step = alertStep(state.diskAlerted, used);
  state.diskAlerted = step.alerted;
  if (!step.send) return;
  const detail = { usedPercent: Math.round(used * 100), freeBytes: d.freeBytes, totalBytes: d.totalBytes };
  for (const org of await db.select({ id: organisation.id }).from(organisation)) {
    await db.insert(appEvent).values({ id: newId(idPrefixes.event), organisationId: org.id, projectId: null, type: "disk.high", detail, createdAt: at });
  }
}
