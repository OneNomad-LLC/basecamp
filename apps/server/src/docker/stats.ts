import { docker } from "./client.ts";
import { mapDockerError } from "./errors.ts";

export interface ContainerStats {
  /** 100 = one full core busy. Can exceed 100 on multi-core hosts. */
  cpuPercent: number;
  memoryBytes: number;
  memoryLimitBytes: number;
  /** The container's own running totals since it started: they drop back to zero when it restarts (see counterDelta in usage/maths.ts). */
  networkRxBytes: number;
  networkTxBytes: number;
  blockReadBytes: number;
  blockWriteBytes: number;
  /** The CPU counters this reading came from: hand them back as `previous` to the next call. */
  cpuReading: CpuReading;
}

/** A container's CPU time and the system's, in nanoseconds, at one moment. The share between two readings is the CPU percent. */
export interface CpuReading { total: number; system: number; cpus: number }

export interface RawStats {
  cpu_stats: { cpu_usage: { total_usage: number }; system_cpu_usage?: number; online_cpus?: number };
  precpu_stats: { cpu_usage: { total_usage: number }; system_cpu_usage?: number };
  memory_stats: { usage?: number; limit?: number; stats?: Record<string, number> };
  networks?: Record<string, { rx_bytes: number; tx_bytes: number }>;
  blkio_stats?: { io_service_bytes_recursive?: { op: string; value: number }[] | null };
}

/**
 * The figures of one `stats` answer. Pure. The CPU percent is the container's share of the system's CPU time between two readings, times the cores, as
 * `docker stats` computes it: the two readings Docker returns (about a second apart), or `previous`, a reading of ours from an earlier call.
 * A `previous` that is not older than this reading (the container restarted) is not used.
 */
export function parseStats(s: RawStats, previous?: CpuReading): ContainerStats {
  const system = s.cpu_stats.system_cpu_usage ?? 0;
  const total = s.cpu_stats.cpu_usage.total_usage;
  const usable = previous && total >= previous.total && system > previous.system ? previous : undefined;
  const cpuDelta = total - (usable ? usable.total : s.precpu_stats.cpu_usage.total_usage);
  const sysDelta = system - (usable ? usable.system : (s.precpu_stats.system_cpu_usage ?? 0));
  const cpus = s.cpu_stats.online_cpus ?? 1;
  const cpuPercent = cpuDelta > 0 && sysDelta > 0 ? (cpuDelta / sysDelta) * cpus * 100 : 0;
  // Same figure `docker stats` shows: usage minus reclaimable page cache (cgroup v2 name, then v1).
  const cache = s.memory_stats.stats?.inactive_file ?? s.memory_stats.stats?.total_inactive_file ?? 0;
  const nets = Object.values(s.networks ?? {});
  const io = s.blkio_stats?.io_service_bytes_recursive ?? []; // cgroup v1 writes the op as "Read", v2 as "read"
  const blk = (op: string) => io.filter((e) => e.op.toLowerCase() === op).reduce((a, e) => a + e.value, 0);
  return {
    cpuPercent: Math.round(cpuPercent * 100) / 100,
    memoryBytes: Math.max(0, (s.memory_stats.usage ?? 0) - cache),
    memoryLimitBytes: s.memory_stats.limit ?? 0,
    networkRxBytes: nets.reduce((a, n) => a + n.rx_bytes, 0),
    networkTxBytes: nets.reduce((a, n) => a + n.tx_bytes, 0),
    blockReadBytes: blk("read"),
    blockWriteBytes: blk("write"),
    cpuReading: { total, system, cpus },
  };
}

/**
 * Stats for a running container. Takes about a second: Docker waits for a second CPU sample. With `previous` (the `cpuReading` of an earlier call) it asks
 * for one sample only, which answers in milliseconds, and works the CPU out from the time since `previous`: a longer window, so a steadier figure.
 */
export async function getStats(idOrName: string, previous?: CpuReading): Promise<ContainerStats> {
  try {
    const opts = { stream: false, ...(previous ? { "one-shot": true } : {}) };
    return parseStats((await docker().getContainer(idOrName).stats(opts as never)) as unknown as RawStats, previous);
  } catch (err) {
    throw mapDockerError(err, `stats of container "${idOrName}"`);
  }
}
