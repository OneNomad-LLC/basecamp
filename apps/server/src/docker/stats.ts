import { docker } from "./client.ts";
import { mapDockerError } from "./errors.ts";

export interface ContainerStats {
  /** 100 = one full core busy. Can exceed 100 on multi-core hosts. */
  cpuPercent: number;
  memoryBytes: number;
  memoryLimitBytes: number;
  networkRxBytes: number;
  networkTxBytes: number;
}

interface RawStats {
  cpu_stats: { cpu_usage: { total_usage: number }; system_cpu_usage?: number; online_cpus?: number };
  precpu_stats: { cpu_usage: { total_usage: number }; system_cpu_usage?: number };
  memory_stats: { usage?: number; limit?: number; stats?: Record<string, number> };
  networks?: Record<string, { rx_bytes: number; tx_bytes: number }>;
}

/** One-shot stats for a running container. Takes about a second: Docker needs two samples to compute CPU. */
export async function getStats(idOrName: string): Promise<ContainerStats> {
  try {
    const s = (await docker().getContainer(idOrName).stats({ stream: false })) as unknown as RawStats;
    const cpuDelta = s.cpu_stats.cpu_usage.total_usage - s.precpu_stats.cpu_usage.total_usage;
    const sysDelta = (s.cpu_stats.system_cpu_usage ?? 0) - (s.precpu_stats.system_cpu_usage ?? 0);
    const cpus = s.cpu_stats.online_cpus ?? 1;
    const cpuPercent = cpuDelta > 0 && sysDelta > 0 ? (cpuDelta / sysDelta) * cpus * 100 : 0;
    // Same figure `docker stats` shows: usage minus reclaimable page cache (cgroup v2 name, then v1).
    const cache = s.memory_stats.stats?.inactive_file ?? s.memory_stats.stats?.total_inactive_file ?? 0;
    const nets = Object.values(s.networks ?? {});
    return {
      cpuPercent: Math.round(cpuPercent * 100) / 100,
      memoryBytes: Math.max(0, (s.memory_stats.usage ?? 0) - cache),
      memoryLimitBytes: s.memory_stats.limit ?? 0,
      networkRxBytes: nets.reduce((a, n) => a + n.rx_bytes, 0),
      networkTxBytes: nets.reduce((a, n) => a + n.tx_bytes, 0),
    };
  } catch (err) {
    throw mapDockerError(err, `stats of container "${idOrName}"`);
  }
}
