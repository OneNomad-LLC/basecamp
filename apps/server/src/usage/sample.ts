import { cpus, freemem, totalmem } from "node:os";
import { inArray } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { deployment, hostSample, usageSample } from "../db/schema.ts";
import { docker } from "../docker/client.ts";
import { LABEL_APP, LABEL_DEPLOYMENT, ownerFilter } from "../docker/labels.ts";
import { getStats, type ContainerStats, type CpuReading } from "../docker/stats.ts";
import { listVolumes, NEXT_CACHE_KIND, runVolumeHelper } from "../docker/volumes.ts";
import { containerName } from "../deploy/names.ts";
import { logError, type Logger } from "../logger.ts";
import { checkDiskAlert, diskSpace } from "./disk.ts";
import { counterDelta, hostCpuPercent, mapLimit, minuteOf } from "./maths.ts";

// One round of sampling: what every running app container is using right now, and the host. Cheap on purpose:
//   - one list call, then one `stats` call per container (the cap below), the only per-container cost. A container seen before is read one-shot (a few
//     milliseconds, CPU from the time since our last reading); a new one takes Docker's own two-sample reading, about a second, once;
//   - disk is not read here. Measuring it costs far more than a stats call, so it runs on its own every DISK_EVERY_MS in the background,
//     and each round writes the last figure it has.
// A container is a running one that we named for a deployment (`nd-<deployment id>`): production, previews and a kept older version alike. A build's
// container carries the deployment label too but has another name, and a database service has no deployment.

export const STATS_AT_ONCE = 8;
export const DISK_EVERY_MS = 10 * 60_000;

interface Totals { rx: number; tx: number; blkR: number; blkW: number }

/** What a sampler remembers between rounds. One per process. */
export interface SamplerState {
  /** The running totals of each container at its last reading, by container id: the next reading minus these is the minute's traffic. */
  totals: Map<string, Totals>;
  /** The CPU counters of each container at its last reading: with them a reading takes milliseconds instead of a second. */
  cpuReadings: Map<string, CpuReading>;
  /** The disk figure last measured for each container id, written into every row until the next measurement. */
  disk: Map<string, number>;
  diskAt: number;
  diskRunning: Promise<void> | null;
  /** Whether the host disk alert (usage/disk.ts) has been sent for the disk being above 85%. */
  diskAlerted: boolean;
  cpu: { idle: number; total: number } | undefined;
}
export const newSamplerState = (): SamplerState => ({ totals: new Map(), cpuReadings: new Map(), disk: new Map(), diskAt: 0, diskRunning: null, diskAlerted: false, cpu: undefined });

export interface SampleDeps { db: Db; clock: () => Date; dataDir: string; log?: Logger | undefined }

interface Target { containerId: string; deploymentId: string; appId: string }

/** The running containers of deployments. One list call: the labels come with it. */
async function runningTargets(): Promise<Target[]> {
  const list = await docker().listContainers({ filters: { label: ownerFilter(), status: ["running"] } });
  const out: Target[] = [];
  for (const c of list) {
    const deploymentId = c.Labels[LABEL_DEPLOYMENT];
    const appId = c.Labels[LABEL_APP];
    if (deploymentId && appId && c.Names.includes(`/${containerName(deploymentId)}`)) out.push({ containerId: c.Id, deploymentId, appId });
  }
  return out;
}

/**
 * Each container's writable layer (`inspect` with `size`, about a third of a second on a small container: two at a time) and the app's Next.js cache volume
 * (a short helper container runs `du` in it). The cache volume belongs to the app, not to a version: it is counted once, on the app's newest running
 * container, so a sum over the app's containers does not count it twice. `docker system df` was tried and left out: it walks every image and volume
 * on the host and took more than two minutes on a busy one.
 */
export async function measureDisk(targets: Target[]): Promise<Map<string, number>> {
  const layers = await mapLimit(targets, 2, async (t) => ((await docker().getContainer(t.containerId).inspect({ size: true } as never)) as unknown as { SizeRw?: number }).SizeRw ?? 0);
  const apps = new Set(targets.map((t) => t.appId));
  const volumes = (await listVolumes(NEXT_CACHE_KIND)).filter((v) => v.appId && apps.has(v.appId));
  const cache = new Map<string, number>();
  await mapLimit(volumes, 1, async (v) => {
    // `du -sk /v` prints the size then the path: a bare number would come back from the Docker client parsed as JSON, not as text.
    const kb = Number((await runVolumeHelper({ volume: v.name, owner: { appId: v.appId! }, script: "du -sk /v", timeoutMs: 60_000 })).split(/\s/)[0]);
    if (Number.isFinite(kb)) cache.set(v.appId!, kb * 1024);
  });
  const newest = new Map<string, Target>();
  for (const t of targets) { const n = newest.get(t.appId); if (!n || t.deploymentId > n.deploymentId) newest.set(t.appId, t); }
  const out = new Map<string, number>();
  targets.forEach((t, i) => { if (layers[i] !== undefined) out.set(t.containerId, layers[i]! + (newest.get(t.appId) === t ? cache.get(t.appId) ?? 0 : 0)); });
  return out;
}

function startDisk(deps: SampleDeps, state: SamplerState, targets: Target[], now: number): void {
  if (state.diskRunning || now - state.diskAt < DISK_EVERY_MS || targets.length === 0) return;
  state.diskAt = now;
  state.diskRunning = measureDisk(targets)
    .then((m) => { state.disk = m; })
    .catch((e: unknown) => { if (deps.log) logError(deps.log, e, "Could not measure the disk use of the app containers; the last figures are kept.", {}); })
    .finally(() => { state.diskRunning = null; });
}

async function hostRow(deps: SampleDeps, state: SamplerState, at: Date): Promise<typeof hostSample.$inferInsert> {
  const times = cpus().reduce((a, c) => ({ idle: a.idle + c.times.idle, total: a.total + c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq }), { idle: 0, total: 0 });
  const cpu = hostCpuPercent(state.cpu, times);
  state.cpu = times;
  const disk = await diskSpace(deps.dataDir);
  return { at, cpu, memUsed: Math.max(0, totalmem() - freemem()), memTotal: totalmem(), diskFree: disk.freeBytes, diskTotal: disk.totalBytes };
}

/** One round, for the minute the clock is in. Returns how many containers were read. A second row for the same container and minute is ignored. */
export async function sampleRound(deps: SampleDeps, state: SamplerState): Promise<number> {
  const at = minuteOf(deps.clock());
  const targets = await runningTargets();
  startDisk(deps, state, targets, at.getTime());
  const stats = await mapLimit(targets, STATS_AT_ONCE, (t) => getStats(t.containerId, state.cpuReadings.get(t.containerId)));
  const live = targets.length ? await deps.db.select({ id: deployment.id, environmentId: deployment.environmentId }).from(deployment).where(inArray(deployment.id, targets.map((t) => t.deploymentId))) : [];
  const envOf = new Map(live.map((d) => [d.id, d.environmentId]));
  const rows: (typeof usageSample.$inferInsert)[] = [];
  const seen = new Set<string>();
  targets.forEach((t, i) => {
    const s: ContainerStats | undefined = stats[i];
    const environmentId = envOf.get(t.deploymentId);
    if (!s || !environmentId) return; // gone since the list, or not a deployment of ours
    seen.add(t.containerId);
    const prev = state.totals.get(t.containerId);
    state.cpuReadings.set(t.containerId, s.cpuReading);
    state.totals.set(t.containerId, { rx: s.networkRxBytes, tx: s.networkTxBytes, blkR: s.blockReadBytes, blkW: s.blockWriteBytes });
    rows.push({
      deploymentId: t.deploymentId, at, appId: t.appId, environmentId, cpu: s.cpuPercent, mem: s.memoryBytes, memLimit: s.memoryLimitBytes,
      netRx: counterDelta(prev?.rx, s.networkRxBytes), netTx: counterDelta(prev?.tx, s.networkTxBytes),
      blkR: counterDelta(prev?.blkR, s.blockReadBytes), blkW: counterDelta(prev?.blkW, s.blockWriteBytes), disk: state.disk.get(t.containerId) ?? null,
    });
  });
  for (const id of [...state.totals.keys()]) if (!seen.has(id)) { state.totals.delete(id); state.cpuReadings.delete(id); state.disk.delete(id); }
  if (rows.length) await deps.db.insert(usageSample).values(rows).onConflictDoNothing();
  const host = await hostRow(deps, state, at);
  await deps.db.insert(hostSample).values(host).onConflictDoNothing();
  await checkDiskAlert(deps.db, state, { freeBytes: host.diskFree, totalBytes: host.diskTotal }, at);
  return rows.length;
}
