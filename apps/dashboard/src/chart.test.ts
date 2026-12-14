import { describe, expect, it } from "vitest";
import type { HostUsage, UsagePoint, UsageSeries } from "@onenomad/schema/entities/usage";
import type { MetricsPoint } from "@onenomad/schema/entities/metrics";
import { analyticsCharts, appCharts, fillDays, fillSteps, formatVital, insightsCharts, formatCount, formatMs, formatRate, formatUptime, metricsCharts, overviewCharts, formatPercent, geometry, hostCharts, niceBytes, niceMax, plot, summarise, tableOf, thin, type ChartSpec } from "./chart.ts";

const MIN = 60_000;
const T0 = Date.UTC(2026, 5, 10, 12, 0);
const point = (i: number, over: Partial<UsagePoint> = {}): UsagePoint => ({
  time: new Date(T0 + i * MIN).toISOString(), cpuPercent: 10, cpuPercentMax: 10, memoryBytes: 100 * 1024 * 1024, memoryBytesMax: 100 * 1024 * 1024, memoryLimitBytes: 512 * 1024 * 1024,
  networkRxBytes: 1000, networkTxBytes: 2000, blockReadBytes: 0, blockWriteBytes: 0, diskBytes: 50 * 1024 * 1024, ...over,
});
const series = (points: UsagePoint[], resolution: "minute" | "hour" = "minute"): UsageSeries => ({
  range: "1h", resolution, from: new Date(T0).toISOString(), to: new Date(T0).toISOString(), environment: "env_x", points, latest: points.at(-1) ?? null, peak: null,
});
const spec = (values: (number | null)[], over: Partial<ChartSpec> = {}): ChartSpec => ({ id: "x", title: "CPU", times: values.map((_, i) => T0 + i * MIN), format: formatPercent, lines: [{ name: "CPU", values }], ...over });

describe("scales", () => {
  it("round a top of scale up to 1, 2, 2.5, 5 or 10 times a power of ten, and never below 1", () => {
    expect([0, 0.2, 1, 1.5, 3, 7, 12, 99, 101, 260, 4000].map(niceMax)).toEqual([1, 1, 1, 2, 5, 10, 20, 100, 200, 500, 5000]);
    expect(niceMax(NaN)).toBe(1);
  });

  it("round bytes up to a binary number, so a tick reads 512 MiB and not 537 MiB", () => {
    expect(niceBytes(0)).toBe(1024);
    expect(niceBytes(300 * 1024 * 1024)).toBe(512 * 1024 * 1024);
    expect(niceBytes(513 * 1024 * 1024)).toBe(1024 * 1024 * 1024);
    expect(niceBytes(5 * 1024 ** 3)).toBe(8 * 1024 ** 3);
  });
});

describe("plot", () => {
  it("has nothing to draw for no points, or for values that are all missing", () => {
    expect(plot(spec([])).empty).toBe(true);
    expect(plot(spec([null, null])).empty).toBe(true);
    expect(plot(spec([])).lines).toEqual([]);
  });

  it("puts zero on the floor and the top of the scale at the top, and time left to right", () => {
    const p = plot(spec([0, 50, 100], { yMax: 100 }));
    const floor = geometry.height - geometry.bottom;
    const top = geometry.top;
    expect(p.lines[0]!.d).toBe(`M${geometry.left} ${floor} l0 0 L${(geometry.width + geometry.left - geometry.right) / 2} ${(floor + top) / 2} L${geometry.width - geometry.right} ${top}`);
    expect(p.grid.map((g) => g.value)).toEqual([0, 50, 100]);
    expect(p.grid[0]!.y).toBe(floor);
  });

  it("scales to the highest value when no top is given, and keeps a value past a given top on the chart", () => {
    expect(plot(spec([1, 3, 7])).yMax).toBe(10);
    const clipped = plot(spec([0, 250], { yMax: 100 }));
    expect(clipped.lines[0]!.d.endsWith(`${geometry.top}`)).toBe(true);
  });

  it("breaks the line where samples are missing: at a null, and across a long silence", () => {
    const nulled = plot(spec([5, 5, null, 5, 5])).lines[0]!.d;
    expect(nulled.match(/M/g)).toHaveLength(2);
    const gap = spec([5, 5, 5, 5]);
    gap.times = [T0, T0 + MIN, T0 + 2 * MIN, T0 + 20 * MIN]; // the app was off for 18 minutes
    expect(plot(gap).lines[0]!.d.match(/M/g)).toHaveLength(2);
    const steady = plot(spec([5, 5, 5, 5])).lines[0]!.d;
    expect(steady.match(/M/g)).toHaveLength(1);
  });

  it("draws a single point as a dot, not as nothing", () => {
    const d = plot(spec([40])).lines[0]!.d;
    expect(d).toMatch(/^M[\d.]+ [\d.]+ l0 0$/);
  });

  it("marks a limit line as dashed, and stays on the chart with a limit above the use", () => {
    const p = plot(spec([100, 200], { bytes: true, lines: [{ name: "Used", values: [100, 200] }, { name: "Limit", values: [1000, 1000], dashed: true }] }));
    expect(p.lines.map((l) => l.dashed)).toEqual([false, true]);
    expect(p.yMax).toBe(1024);
  });
});

describe("what each screen plots", () => {
  it("gives the app four charts and draws the memory limit as a dashed reference", () => {
    const charts = appCharts(series([point(0), point(1, { cpuPercent: 30 })]));
    expect(charts.map((c) => c.id)).toEqual(["cpu", "memory", "network", "disk"]);
    expect(charts[0]!.lines[0]!.values).toEqual([10, 30]);
    expect(charts[1]!.lines.map((l) => [l.name, !!l.dashed])).toEqual([["Used", false], ["Limit", true]]);
    expect(charts[2]!.format(1500)).toBe("1.5 KiB/min");
  });

  it("leaves disk out of the line until it has been measured", () => {
    const disk = appCharts(series([point(0, { diskBytes: null }), point(1)]))[3]!;
    expect(disk.lines[0]!.values).toEqual([null, 50 * 1024 * 1024]);
  });

  it("gives an app with no points four empty charts that plot nothing", () => {
    const charts = appCharts(series([]));
    expect(charts).toHaveLength(4);
    expect(charts.every((c) => plot(c).empty)).toBe(true);
  });

  it("ends the host's CPU at 100, and its memory and disk at the machine's", () => {
    const stamp = new Date(T0).toISOString();
    const h: HostUsage = {
      range: "1h", resolution: "minute", from: stamp, to: stamp, latest: null,
      points: [{ time: stamp, cpuPercent: 20, memoryUsedBytes: 2e9, memoryTotalBytes: 8e9, diskFreeBytes: 5e10, diskTotalBytes: 1e11 }],
    };
    const [cpu, mem, disk] = hostCharts(h);
    expect([cpu!.yMax, mem!.yMax, disk!.yMax]).toEqual([100, 8e9, 1e11]);
    expect(hostCharts({ ...h, points: [] })[1]!.yMax).toBeUndefined();
  });
});

describe("words for people who do not see the line", () => {
  it("says what it shows, now, highest and lowest, and the limit", () => {
    const text = summarise(appCharts(series([point(0, { memoryBytes: 100 * 1024 ** 2 }), point(1, { memoryBytes: 300 * 1024 ** 2 }), point(2, { memoryBytes: 200 * 1024 ** 2 })]))[1]!, "last hour");
    expect(text).toBe("Memory, last hour: now 200 MiB of a limit of 512 MiB, highest 300 MiB, lowest 100 MiB.");
    expect(summarise(spec([]), "last 24 hours")).toBe("CPU, last 24 hours: no data.");
    expect(summarise(spec([null]), "last hour")).toBe("CPU, last hour: no data.");
  });
});

describe("the table alternative", () => {
  it("keeps at most the asked number of rows, spread evenly, ending with the newest", () => {
    expect(thin([1, 2, 3], 5)).toEqual([1, 2, 3]);
    const hundred = Array.from({ length: 100 }, (_, i) => i);
    const kept = thin(hundred, 5);
    expect(kept).toEqual([0, 25, 50, 74, 99]);
    expect(thin(hundred, 24)).toHaveLength(24);
    expect(thin(hundred, 24).at(-1)).toBe(99);
  });

  it("has a column per plotted line, a dash where there is no value, and the day only for a week", () => {
    const t = tableOf(appCharts(series([point(0), point(1, { diskBytes: null })])), false);
    expect(t.head).toEqual(["Time", "CPU", "Memory, used", "Memory, limit", "Network, in", "Network, out", "Disk"]);
    expect(t.rows).toHaveLength(2);
    expect(t.rows[1]!.slice(1)).toEqual(["10%", "100 MiB", "512 MiB", "1000 B/min", "2 KiB/min", "–"]);
    expect(t.rows[0]![0]).toMatch(/^\d\d:\d\d$/);
    expect(tableOf(appCharts(series([point(0)])), true).rows[0]![0]).toMatch(/^[A-Z][a-z]{2}\b/);
    expect(tableOf([], false)).toEqual({ head: [], rows: [] });
  });
});

describe("request metrics", () => {
  const mp = (i: number, requests: number, over: Partial<MetricsPoint> = {}): MetricsPoint => ({
    time: new Date(T0 + i * MIN).toISOString(), requests, status2xx: requests, status3xx: 0, status4xx: 0, status5xx: 0, bytesOut: requests * 100, p50Ms: 10, p95Ms: 40, p99Ms: 90, ...over,
  });
  const m = { from: new Date(T0).toISOString(), to: new Date(T0 + 4 * MIN).toISOString(), stepSeconds: 60, points: [mp(1, 5), mp(3, 7, { status5xx: 7 })] };

  it("fills the steps the server leaves out with zero requests and no latency", () => {
    const p = fillSteps(m);
    expect(p.map((x) => x.requests)).toEqual([0, 5, 0, 7, 0]);
    expect(p.map((x) => x.p95Ms)).toEqual([null, 40, null, 40, null]);
  });

  it("plots an app's four charts and the account's requests and 5xx rate", () => {
    const app = metricsCharts({ ...m, range: "1h", environment: "production", totals: {} as never, routes: [] });
    expect(app.map((c) => c.id)).toEqual(["requests", "status", "latency", "bandwidth"]);
    expect(app[1]!.lines.map((l) => l.name)).toEqual(["2xx", "3xx", "4xx", "5xx"]);
    const all = overviewCharts({ ...m, range: "1h", environment: "production", totals: {} as never, projects: [] });
    expect(all[1]!.lines[0]!.values).toEqual([null, 0, null, 100, null]);
  });

  it("words counts, times and rates", () => {
    expect([0, 999, 12_345, 2_500_000].map(formatCount)).toEqual(["0", "999", "12.3k", "2.5M"]);
    expect([12.4, 1500].map(formatMs)).toEqual(["12 ms", "1.5 s"]);
    expect([0, 0.004, 1.234].map(formatRate)).toEqual(["0%", "<0.01%", "1.23%"]);
    expect([1, 0.999999, 0.928387, 0].map(formatUptime)).toEqual(["100%", "99.99%", "92.83%", "0%"]);
  });
});

describe("speed insights", () => {
  const fig = { samples: 10, score: 90, rating: "good" as const, lcp: 2100, inp: null, cls: 0.0456, fcp: 1000, ttfb: 300 };
  const i = { from: "2026-12-01", to: "2026-12-04", days: [{ day: "2026-12-01", ...fig }, { day: "2026-12-03", ...fig, score: 70, lcp: 3000 }] };

  it("fills the days the server leaves out with nothing, so the line breaks", () => {
    expect(fillDays(i).map((d) => d?.day ?? null)).toEqual(["2026-12-01", null, "2026-12-03", null]);
  });

  it("plots the score on a 0 to 100 scale and one chart per vital, a point a day", () => {
    const charts = insightsCharts(i);
    expect(charts.map((c) => c.id)).toEqual(["score", "lcp", "inp", "cls", "fcp", "ttfb"]);
    expect(charts[0]).toMatchObject({ yMax: 100, daily: true });
    expect(charts[0]!.lines[0]!.values).toEqual([90, null, 70, null]);
    expect(charts[2]!.lines[0]!.values).toEqual([null, null, null, null]); // INP was not measured
    expect(tableOf(charts, true).head[0]).toBe("Day");
    expect(tableOf(charts, true).rows[0]![0]).toBe("Tue, Dec 1");
  });

  it("words a vital in its own unit", () => {
    expect([formatVital("lcp", 2100), formatVital("inp", 340), formatVital("cls", 0.0456)]).toEqual(["2.1 s", "340 ms", "0.046"]);
  });
});

describe("analyticsCharts", () => {
  const a = { from: "2026-06-08", to: "2026-06-10", granularity: "day" as const, series: [{ at: "2026-06-08", visitors: 4, pageViews: 9, bounceRate: 0.25 }, { at: "2026-06-10", visitors: 2, pageViews: 2, bounceRate: 1 }] };
  it("has a point for every day, 0 for a quiet one, and no bounce rate where nobody came", () => {
    const [visitors, views, bounce] = analyticsCharts(a);
    expect(visitors!.lines[0]!.values).toEqual([4, 0, 2]);
    expect(views!.lines[0]!.values).toEqual([9, 0, 2]);
    expect(bounce!.lines[0]!.values).toEqual([25, null, 100]);
    expect(visitors!.times).toEqual([Date.UTC(2026, 5, 8), Date.UTC(2026, 5, 9), Date.UTC(2026, 5, 10)]);
  });
  it("has 24 hours for a day by hour", () => {
    const [visitors] = analyticsCharts({ from: "2026-06-10", to: "2026-06-10", granularity: "hour", series: [{ at: "2026-06-10T14:00Z", visitors: 3, pageViews: 3, bounceRate: 0 }] });
    expect(visitors!.lines[0]!.values).toHaveLength(24);
    expect(visitors!.lines[0]!.values[14]).toBe(3);
    expect(visitors!.daily).toBe(false);
  });
});
