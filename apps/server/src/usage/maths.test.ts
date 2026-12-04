import { describe, expect, it } from "vitest";
import { parseStats, type RawStats } from "../docker/stats.ts";
import { counterDelta, hostCpuPercent, mapLimit, hourOf, minuteOf } from "./maths.ts";

const raw = (over: Partial<RawStats> = {}): RawStats => ({
  cpu_stats: { cpu_usage: { total_usage: 2_000_000_000 }, system_cpu_usage: 20_000_000_000, online_cpus: 4 },
  precpu_stats: { cpu_usage: { total_usage: 1_000_000_000 }, system_cpu_usage: 16_000_000_000 },
  memory_stats: { usage: 300, limit: 1000, stats: { inactive_file: 100 } },
  networks: { eth0: { rx_bytes: 10, tx_bytes: 20 }, eth1: { rx_bytes: 1, tx_bytes: 2 } },
  blkio_stats: { io_service_bytes_recursive: [{ op: "read", value: 5 }, { op: "Write", value: 7 }, { op: "write", value: 1 }, { op: "Total", value: 13 }] },
  ...over,
});

describe("parseStats", () => {
  it("works the CPU out of the two readings: the container's share of the system's time, times the cores, as docker stats does", () => {
    // 1e9 of 4e9 system ns on 4 cores = 100% of one core
    expect(parseStats(raw()).cpuPercent).toBe(100);
    expect(parseStats(raw({ cpu_stats: { cpu_usage: { total_usage: 1_500_000_000 }, system_cpu_usage: 20_000_000_000, online_cpus: 4 } })).cpuPercent).toBe(50);
  });

  it("is zero, not NaN or negative, when the readings do not move or go backwards", () => {
    const flat = raw({ cpu_stats: { cpu_usage: { total_usage: 1_000_000_000 }, system_cpu_usage: 16_000_000_000, online_cpus: 4 } });
    expect(parseStats(flat).cpuPercent).toBe(0);
    const back = raw({ precpu_stats: { cpu_usage: { total_usage: 9_000_000_000 }, system_cpu_usage: 16_000_000_000 } });
    expect(parseStats(back).cpuPercent).toBe(0);
    expect(parseStats(raw({ precpu_stats: { cpu_usage: { total_usage: 0 } }, cpu_stats: { cpu_usage: { total_usage: 0 } } })).cpuPercent).toBe(0);
  });

  it("can work the CPU out from an earlier reading of ours instead, a longer window: one-shot stats carry no earlier reading of their own", () => {
    const oneShot = raw({ precpu_stats: { cpu_usage: { total_usage: 0 } }, cpu_stats: { cpu_usage: { total_usage: 3_000_000_000 }, system_cpu_usage: 24_000_000_000, online_cpus: 4 } });
    // 1e9 of the 4e9 since the earlier reading, on 4 cores
    expect(parseStats(oneShot, { total: 2_000_000_000, system: 20_000_000_000, cpus: 4 }).cpuPercent).toBe(100);
    expect(parseStats(oneShot).cpuReading).toEqual({ total: 3_000_000_000, system: 24_000_000_000, cpus: 4 });
    // a restarted container's counters are lower than the reading: that reading is not used, the container's whole life is
    expect(parseStats(oneShot, { total: 9_000_000_000, system: 20_000_000_000, cpus: 4 }).cpuPercent).toBe(50);
  });

  it("takes reclaimable cache off memory, adds the interfaces and reads block IO in either spelling", () => {
    expect(parseStats(raw())).toMatchObject({ memoryBytes: 200, memoryLimitBytes: 1000, networkRxBytes: 11, networkTxBytes: 22, blockReadBytes: 5, blockWriteBytes: 8 });
    expect(parseStats(raw({ memory_stats: { usage: 300, limit: 1000, stats: { total_inactive_file: 50 } } })).memoryBytes).toBe(250);
    expect(parseStats(raw({ blkio_stats: { io_service_bytes_recursive: null }, networks: undefined }))).toMatchObject({ blockReadBytes: 0, blockWriteBytes: 0, networkRxBytes: 0 });
  });
});

describe("counterDelta", () => {
  it("is what moved since the last reading", () => expect(counterDelta(100, 160)).toBe(60));
  it("is nothing when nothing moved", () => expect(counterDelta(100, 100)).toBe(0));
  it("counts from zero again after a restart: a total that went down is itself what moved", () => expect(counterDelta(5000, 120)).toBe(120));
  it("knows nothing the first time a container is seen", () => expect(counterDelta(undefined, 999)).toBe(0));
});

describe("hostCpuPercent", () => {
  it("is the busy share between two readings", () => expect(hostCpuPercent({ idle: 100, total: 200 }, { idle: 150, total: 300 })).toBe(50));
  it("is the share since boot on the first reading, and zero when the clock did not move", () => {
    expect(hostCpuPercent(undefined, { idle: 75, total: 100 })).toBe(25);
    expect(hostCpuPercent({ idle: 1, total: 1 }, { idle: 1, total: 1 })).toBe(0);
  });
});

describe("mapLimit and the clock helpers", () => {
  it("never runs more than the limit at once, keeps the order, and turns a failure into undefined", async () => {
    let now = 0;
    let peak = 0;
    const out = await mapLimit([1, 2, 3, 4, 5, 6], 2, async (n) => {
      peak = Math.max(peak, ++now);
      await new Promise((r) => setTimeout(r, 5));
      now--;
      if (n === 3) throw new Error("gone");
      return n * 10;
    });
    expect(peak).toBe(2);
    expect(out).toEqual([10, 20, undefined, 40, 50, 60]);
    expect(await mapLimit([], 8, async () => 1)).toEqual([]);
  });

  it("cuts a moment to its minute and its hour", () => {
    const d = new Date("2026-06-10T12:34:56.789Z");
    expect(minuteOf(d).toISOString()).toBe("2026-06-10T12:34:00.000Z");
    expect(hourOf(d).toISOString()).toBe("2026-06-10T12:00:00.000Z");
  });
});
