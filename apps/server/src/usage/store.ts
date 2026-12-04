import { and, eq, gte, inArray, lt, lte, sql } from "drizzle-orm";
import { usageLimits, type HostUsage, type UsagePoint, type UsageRange, type UsageSeries } from "@onenomad/schema/entities/usage";
import type { Db } from "../db/client.ts";
import { hostSample, usageHourly, usageSample } from "../db/schema.ts";
import { DAY_MS, HOUR_MS, hourOf } from "./maths.ts";

const rangeMs: Record<UsageRange, number> = { "1h": HOUR_MS, "24h": DAY_MS, "7d": 7 * DAY_MS };
/** A week is read by the hour; a day and an hour by the minute. */
export const resolutionOf = (r: UsageRange): "minute" | "hour" => (r === "7d" ? "hour" : "minute");

/**
 * Hourly figures from the minute rows of every hour that starts at or after `since` (an hour boundary), the one that is still going included.
 * Run again over the same hours it gives the same answer. `since` must not reach into an hour whose first minutes are already pruned.
 */
export async function rollUp(db: Db, since: Date): Promise<void> {
  const hour = sql`to_timestamp(floor(extract(epoch from ${usageSample.at}) / 3600) * 3600)`;
  await db.execute(sql`
    insert into usage_hourly (deployment_id, hour, app_id, environment_id, samples, cpu_avg, cpu_max, mem_avg, mem_max, mem_limit, net_rx_avg, net_tx_avg, blk_r_avg, blk_w_avg, disk_avg)
    select deployment_id, ${hour} as h, app_id, environment_id, count(*), avg(cpu), max(cpu), avg(mem), max(mem), max(mem_limit), avg(net_rx), avg(net_tx), avg(blk_r), avg(blk_w), avg(disk)
    from usage_sample where at >= ${since}
    group by deployment_id, h, app_id, environment_id
    on conflict (deployment_id, hour) do update set samples = excluded.samples, cpu_avg = excluded.cpu_avg, cpu_max = excluded.cpu_max, mem_avg = excluded.mem_avg,
      mem_max = excluded.mem_max, mem_limit = excluded.mem_limit, net_rx_avg = excluded.net_rx_avg, net_tx_avg = excluded.net_tx_avg, blk_r_avg = excluded.blk_r_avg,
      blk_w_avg = excluded.blk_w_avg, disk_avg = excluded.disk_avg`);
}

/** Removes what is past its keep: minutes after a day, hours and the host's minutes after a week. Roll up first, or the old minutes are lost. */
export async function prune(db: Db, now: Date): Promise<void> {
  await db.delete(usageSample).where(lt(usageSample.at, new Date(now.getTime() - usageLimits.keepMinutesHours * HOUR_MS)));
  const week = new Date(now.getTime() - usageLimits.keepHourlyDays * DAY_MS);
  await db.delete(usageHourly).where(lt(usageHourly.hour, week));
  await db.delete(hostSample).where(lt(hostSample.at, week));
}

/** The start of the oldest hour that still has all of its minute rows: where a catch-up roll-up may begin. */
export const fullHourSince = (now: Date): Date => new Date(hourOf(now).getTime() - (usageLimits.keepMinutesHours - 2) * HOUR_MS);

const iso = (d: Date | string): string => new Date(d).toISOString();
const int = (n: unknown): number => Math.round(Number(n));
const nullableInt = (n: unknown): number | null => (n === null || n === undefined ? null : int(n));

/** Which containers to count: one environment's, or every one of the app's. */
export type EnvFilter = { environmentId: string } | "all";

interface Row { t: Date | string; cpu: number; cpu_max: number; mem: number; mem_max: number; mem_limit: number; rx: number; tx: number; br: number; bw: number; disk: number | null }
const toPoint = (r: Row): UsagePoint => ({
  time: iso(r.t), cpuPercent: Math.round(Number(r.cpu) * 100) / 100, cpuPercentMax: Math.round(Number(r.cpu_max) * 100) / 100, memoryBytes: int(r.mem), memoryBytesMax: int(r.mem_max),
  memoryLimitBytes: int(r.mem_limit), networkRxBytes: int(r.rx), networkTxBytes: int(r.tx), blockReadBytes: int(r.br), blockWriteBytes: int(r.bw), diskBytes: nullableInt(r.disk),
});

/** The peak of each value over points: the highest minute (or hour's highest minute). */
export function peakOf(points: UsagePoint[]): UsageSeries["peak"] {
  if (points.length === 0) return null;
  const disks = points.map((p) => p.diskBytes).filter((d): d is number => d !== null);
  return {
    cpuPercent: Math.max(...points.map((p) => p.cpuPercentMax)), memoryBytes: Math.max(...points.map((p) => p.memoryBytesMax)),
    networkRxBytes: Math.max(...points.map((p) => p.networkRxBytes)), networkTxBytes: Math.max(...points.map((p) => p.networkTxBytes)),
    diskBytes: disks.length ? Math.max(...disks) : null,
  };
}

/** An app's usage over the range, summed over the containers counted. A moment with no sample has no point. */
export async function appSeries(db: Db, appId: string, env: EnvFilter, range: UsageRange, now: Date): Promise<UsageSeries> {
  const from = new Date(now.getTime() - rangeMs[range]);
  const resolution = resolutionOf(range);
  const where = (t: typeof usageSample | typeof usageHourly, at: typeof usageSample.at | typeof usageHourly.hour) =>
    and(eq(t.appId, appId), env === "all" ? undefined : eq(t.environmentId, env.environmentId), gte(at, from), lte(at, now));
  let rows: Row[];
  if (resolution === "minute") {
    const s = usageSample;
    rows = (await db.select({
      t: s.at, cpu: sql<number>`sum(${s.cpu})`, cpu_max: sql<number>`sum(${s.cpu})`, mem: sql<number>`sum(${s.mem})`, mem_max: sql<number>`sum(${s.mem})`, mem_limit: sql<number>`sum(${s.memLimit})`,
      rx: sql<number>`sum(${s.netRx})`, tx: sql<number>`sum(${s.netTx})`, br: sql<number>`sum(${s.blkR})`, bw: sql<number>`sum(${s.blkW})`, disk: sql<number | null>`sum(${s.disk})`,
    }).from(s).where(where(s, s.at)).groupBy(s.at).orderBy(s.at)) as Row[];
  } else {
    const h = usageHourly;
    rows = (await db.select({
      t: h.hour, cpu: sql<number>`sum(${h.cpuAvg})`, cpu_max: sql<number>`sum(${h.cpuMax})`, mem: sql<number>`sum(${h.memAvg})`, mem_max: sql<number>`sum(${h.memMax})`, mem_limit: sql<number>`sum(${h.memLimit})`,
      rx: sql<number>`sum(${h.netRxAvg})`, tx: sql<number>`sum(${h.netTxAvg})`, br: sql<number>`sum(${h.blkRAvg})`, bw: sql<number>`sum(${h.blkWAvg})`, disk: sql<number | null>`sum(${h.diskAvg})`,
    }).from(h).where(where(h, h.hour)).groupBy(h.hour).orderBy(h.hour)) as Row[];
  }
  const points = rows.map(toPoint);
  return { range, resolution, from: from.toISOString(), to: now.toISOString(), environment: env === "all" ? "all" : env.environmentId, points, latest: points.at(-1) ?? null, peak: peakOf(points) };
}

/** The newest production point of each of the apps, from the last few minutes. */
export async function latestOfApps(db: Db, apps: { id: string; productionId: string | null }[], now: Date): Promise<Map<string, UsagePoint>> {
  const out = new Map<string, UsagePoint>();
  const withEnv = apps.filter((a) => a.productionId);
  if (withEnv.length === 0) return out;
  const s = usageSample;
  const rows = await db.select({
    app: s.appId, t: s.at, cpu: sql<number>`sum(${s.cpu})`, mem: sql<number>`sum(${s.mem})`, mem_limit: sql<number>`sum(${s.memLimit})`,
    rx: sql<number>`sum(${s.netRx})`, tx: sql<number>`sum(${s.netTx})`, br: sql<number>`sum(${s.blkR})`, bw: sql<number>`sum(${s.blkW})`, disk: sql<number | null>`sum(${s.disk})`,
  }).from(s)
    .where(and(inArray(s.appId, withEnv.map((a) => a.id)), inArray(s.environmentId, withEnv.map((a) => a.productionId!)), gte(s.at, new Date(now.getTime() - 5 * 60_000))))
    .groupBy(s.appId, s.at).orderBy(s.at);
  for (const r of rows) out.set(r.app, toPoint({ ...r, cpu_max: r.cpu, mem_max: r.mem }));
  return out;
}

/** The host over the range: by the minute, or for a week the hour's average. */
export async function hostSeries(db: Db, range: UsageRange, now: Date): Promise<HostUsage> {
  const from = new Date(now.getTime() - rangeMs[range]);
  const resolution = resolutionOf(range);
  const h = hostSample;
  const bucket = resolution === "hour" ? sql`to_timestamp(floor(extract(epoch from ${h.at}) / 3600) * 3600)` : sql`${h.at}`;
  const rows = await db.select({
    t: sql<Date>`${bucket}`.as("t"), cpu: sql<number>`avg(${h.cpu})`, used: sql<number>`avg(${h.memUsed})`, total: sql<number>`max(${h.memTotal})`, free: sql<number>`min(${h.diskFree})`, dtotal: sql<number>`max(${h.diskTotal})`,
  }).from(h).where(and(gte(h.at, from), lte(h.at, now))).groupBy(sql`t`).orderBy(sql`t`);
  const points = rows.map((r) => ({
    time: iso(r.t), cpuPercent: Math.round(Number(r.cpu) * 100) / 100, memoryUsedBytes: int(r.used), memoryTotalBytes: int(r.total), diskFreeBytes: int(r.free), diskTotalBytes: int(r.dtotal),
  }));
  return { range, resolution, from: from.toISOString(), to: now.toISOString(), points, latest: points.at(-1) ?? null };
}
