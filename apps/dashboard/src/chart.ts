import type { MetricsOverview, MetricsPoint, MetricsSeries } from "@onenomad/schema/entities/metrics";
import type { HostUsage, UsagePoint, UsageSeries } from "@onenomad/schema/entities/usage";
import type { Analytics } from "@onenomad/schema/entities/analytics";
import type { Insights } from "@onenomad/schema/entities/insights";
import { vitals, type Vital } from "@onenomad/schema/insights/score";
import { bytes } from "./data.ts";

// The numbers behind the usage charts, with no drawing in them: scales, line paths, what each chart plots, and the words a screen reader and
// the table alternative use. UsageCharts.tsx only puts these into SVG.

export interface Line { name: string; values: (number | null)[]; /** A reference line, drawn dashed: a limit. */ dashed?: boolean }
export interface ChartSpec {
  id: string;
  title: string;
  /** Moments (ms) of the values, oldest first. */
  times: number[];
  lines: Line[];
  format: (n: number) => string;
  /** Values are bytes: the scale tops out at a binary round number (512 MiB), not a decimal one. */
  bytes?: boolean;
  /** The top of the scale when it is not the highest value (a percentage that cannot pass 100). */
  yMax?: number;
  /** One point per UTC day: the table names the day, not the time. */
  daily?: boolean;
}

export interface Geometry { width: number; height: number; left: number; right: number; top: number; bottom: number }
export const geometry: Geometry = { width: 320, height: 96, left: 2, right: 2, top: 6, bottom: 4 };

/** The top of the scale: the smallest 1, 2, 2.5, 5 or 10 times a power of ten that holds `max`. Never below 1, so an idle line sits on the floor, not at the top. */
export function niceMax(max: number): number {
  if (!Number.isFinite(max) || max <= 1) return 1;
  const p = 10 ** Math.floor(Math.log10(max));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((c) => c >= max) ?? 10 * p;
}

/** The top of a byte scale: the next 1, 2, 5 of a binary unit (so the tick says 512 MiB, not 537 MiB). */
export function niceBytes(max: number): number {
  if (!Number.isFinite(max) || max <= 1024) return 1024;
  const unit = 1024 ** Math.floor(Math.log(max) / Math.log(1024));
  return [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024].map((m) => m * unit).find((c) => c >= max) ?? 1024 * unit;
}

export interface Drawn { d: string; dashed: boolean; name: string }
export interface Plot { empty: boolean; yMax: number; lines: Drawn[]; /** Where a few gridlines go, as y in the viewBox, with the value each stands for. */ grid: { y: number; value: number }[] }

/** Longest silence between two points, in steps, before the line is broken instead of joined across a gap (the app was off). */
const GAP_STEPS = 2.5;

/**
 * Lines for a chart. X is time, from the first to the last moment, so a stretch with no samples is a gap in the line and not a slope. Y is zero at the
 * floor and `yMax` (or the next round number over the highest value) at the top. A null value, or no value, breaks the line; a lone point is a dot.
 */
export function plot(spec: ChartSpec, g: Geometry = geometry): Plot {
  const { times } = spec;
  const all = spec.lines.flatMap((l) => l.values).filter((v): v is number => v !== null);
  if (times.length === 0 || all.length === 0) return { empty: true, yMax: spec.yMax ?? 1, lines: [], grid: [] };
  const high = Math.max(...all);
  const yMax = spec.yMax ?? (spec.bytes ? niceBytes(high) : niceMax(high));
  const t0 = times[0]!;
  const span = Math.max(times.at(-1)! - t0, 1);
  const step = times.length > 1 ? Math.min(...times.slice(1).map((t, i) => t - times[i]!).filter((s) => s > 0)) : span;
  const x = (t: number) => round(g.left + ((t - t0) / span) * (g.width - g.left - g.right));
  const y = (v: number) => round(g.height - g.bottom - (Math.min(v, yMax) / yMax) * (g.height - g.top - g.bottom));
  const lines = spec.lines.map((l): Drawn => {
    let d = "";
    let prev: number | null = null; // time of the last drawn point of this stretch
    l.values.forEach((v, i) => {
      if (v === null || v === undefined) { prev = null; return; }
      const t = times[i]!;
      const joined = prev !== null && t - prev <= step * GAP_STEPS;
      // a stretch's first point also gets a zero-length segment, which a round cap shows as a dot: a lone point is not lost
      d += joined ? ` L${x(t)} ${y(v)}` : `${d ? " " : ""}M${x(t)} ${y(v)} l0 0`;
      prev = t;
    });
    return { d, dashed: !!l.dashed, name: l.name };
  });
  return { empty: false, yMax, lines, grid: [0, 0.5, 1].map((f) => ({ y: y(f * yMax), value: f * yMax })) };
}

const round = (n: number): number => Math.round(n * 10) / 10;

export const formatPercent = (n: number): string => `${n >= 100 ? Math.round(n) : Math.round(n * 10) / 10}%`;
export const formatBytes = (n: number): string => bytes(Math.round(n));
const perMinute = (n: number): string => `${bytes(Math.round(n))}/min`;

const t = (p: { time: string }): number => Date.parse(p.time);
const column = (points: UsagePoint[], pick: (p: UsagePoint) => number | null): (number | null)[] => points.map(pick);

/** What the app's four charts plot. Memory shows the limit as a dashed line, so how near it is can be seen. */
export function appCharts(u: UsageSeries): ChartSpec[] {
  const p = u.points;
  const times = p.map(t);
  return [
    { id: "cpu", title: "CPU", times, format: formatPercent, lines: [{ name: u.resolution === "hour" ? "CPU, average of the hour" : "CPU", values: column(p, (x) => x.cpuPercent) }] },
    { id: "memory", title: "Memory", times, bytes: true, format: formatBytes, lines: [{ name: "Used", values: column(p, (x) => x.memoryBytes) }, { name: "Limit", values: column(p, (x) => x.memoryLimitBytes || null), dashed: true }] },
    { id: "network", title: "Network", times, bytes: true, format: perMinute, lines: [{ name: "In", values: column(p, (x) => x.networkRxBytes) }, { name: "Out", values: column(p, (x) => x.networkTxBytes) }] },
    { id: "disk", title: "Disk", times, bytes: true, format: formatBytes, lines: [{ name: "Used", values: column(p, (x) => x.diskBytes) }] },
  ];
}

/** The host's three charts. CPU is a share of every core, so it ends at 100; memory ends at the machine's. */
export function hostCharts(h: HostUsage): ChartSpec[] {
  const p = h.points;
  const times = p.map(t);
  const memTotal = p.length ? Math.max(...p.map((x) => x.memoryTotalBytes)) : 0;
  const diskTotal = p.length ? Math.max(...p.map((x) => x.diskTotalBytes)) : 0;
  return [
    { id: "cpu", title: "CPU", times, format: formatPercent, yMax: 100, lines: [{ name: "CPU", values: p.map((x) => x.cpuPercent) }] },
    { id: "memory", title: "Memory", times, bytes: true, format: formatBytes, ...(memTotal ? { yMax: memTotal } : {}), lines: [{ name: "Used", values: p.map((x) => x.memoryUsedBytes) }] },
    { id: "disk", title: "Disk free", times, bytes: true, format: formatBytes, ...(diskTotal ? { yMax: diskTotal } : {}), lines: [{ name: "Free", values: p.map((x) => x.diskFreeBytes) }] },
  ];
}

/** One sentence for a screen reader: what the chart shows and its latest, highest and lowest value. */
export function summarise(spec: ChartSpec, rangeLabel: string): string {
  const main = spec.lines[0]!;
  const vals = main.values.filter((v): v is number => v !== null);
  if (vals.length === 0) return `${spec.title}, ${rangeLabel}: no data.`;
  const last = vals.at(-1)!;
  const limit = spec.lines.find((l) => l.dashed)?.values.filter((v): v is number => v !== null).at(-1);
  return `${spec.title}, ${rangeLabel}: now ${spec.format(last)}${limit ? ` of a limit of ${spec.format(limit)}` : ""}, highest ${spec.format(Math.max(...vals))}, lowest ${spec.format(Math.min(...vals))}.`;
}

// ---- Request metrics (9.2): the Observability pages plot these with the same plot() and the same SVG.

export const formatCount = (n: number): string => (n >= 1e6 ? `${Math.round(n / 1e5) / 10}M` : n >= 1e4 ? `${Math.round(n / 100) / 10}k` : String(Math.round(n)));
export const formatMs = (n: number): string => (n >= 1000 ? `${Math.round(n / 100) / 10} s` : `${Math.round(n)} ms`);
/** A share of time up, 0 to 1: "100%" only when nothing was down; otherwise two decimals, rounded down, so an outage never shows as 100%. */
export const formatUptime = (share: number): string => (share >= 1 ? "100%" : `${Math.floor(share * 10_000) / 100}%`);
export const formatRate = (n: number): string => `${n > 0 && n < 0.01 ? "<0.01" : Math.round(n * 100) / 100}%`;

/** The server leaves out a step with no request: every step of the range, with zero requests where there was none and no latency. */
export function fillSteps(m: Pick<MetricsSeries, "from" | "to" | "stepSeconds" | "points">): MetricsPoint[] {
  const step = m.stepSeconds * 1000;
  const have = new Map(m.points.map((p) => [Date.parse(p.time), p]));
  const out: MetricsPoint[] = [];
  const last = Date.parse(m.to);
  for (let at = Math.ceil(Date.parse(m.from) / step) * step; at <= last; at += step) {
    out.push(have.get(at) ?? { time: new Date(at).toISOString(), requests: 0, status2xx: 0, status3xx: 0, status4xx: 0, status5xx: 0, bytesOut: 0, p50Ms: null, p95Ms: null, p99Ms: null });
  }
  return out;
}

/** An app's four charts: requests, status codes, latency and bandwidth. */
export function metricsCharts(m: MetricsSeries): ChartSpec[] {
  const p = fillSteps(m);
  const times = p.map(t);
  const col = (pick: (x: MetricsPoint) => number | null) => p.map(pick);
  return [
    { id: "requests", title: "Requests", times, format: formatCount, lines: [{ name: "Requests", values: col((x) => x.requests) }] },
    { id: "status", title: "Status codes", times, format: formatCount, lines: [{ name: "2xx", values: col((x) => x.status2xx) }, { name: "3xx", values: col((x) => x.status3xx) }, { name: "4xx", values: col((x) => x.status4xx) }, { name: "5xx", values: col((x) => x.status5xx) }] },
    { id: "latency", title: "Latency", times, format: formatMs, lines: [{ name: "p50", values: col((x) => x.p50Ms) }, { name: "p95", values: col((x) => x.p95Ms) }] },
    { id: "bandwidth", title: "Bandwidth out", times, bytes: true, format: formatBytes, lines: [{ name: "Bytes out", values: col((x) => x.bytesOut) }] },
  ];
}

/** The account page's two charts: requests of every project, and the share of them answered 5xx. */
export function overviewCharts(m: MetricsOverview): ChartSpec[] {
  const p = fillSteps(m);
  const times = p.map(t);
  return [
    { id: "requests", title: "Requests", times, format: formatCount, lines: [{ name: "Requests", values: p.map((x) => x.requests) }] },
    { id: "errors", title: "5xx rate", times, format: formatRate, lines: [{ name: "5xx rate", values: p.map((x) => (x.requests ? (x.status5xx / x.requests) * 100 : null)) }] },
  ];
}

/** At most `max` of the items, evenly spread and always ending with the newest: a long series as a table people can read. */
export function thin<T>(items: readonly T[], max: number): T[] {
  if (items.length <= max) return [...items];
  const out: T[] = [];
  for (let i = 0; i < max; i++) out.push(items[Math.round((i * (items.length - 1)) / (max - 1))]!);
  return out;
}

/** The charts as a table, for anyone who cannot read a line: a column per plotted line, at most `max` rows, newest last. `withDay` for a range of days. */
export function tableOf(specs: ChartSpec[], withDay: boolean, max = 24): { head: string[]; rows: string[][] } {
  const first = specs[0];
  if (!first) return { head: [], rows: [] };
  const cols = specs.flatMap((s) => s.lines.map((l) => ({ s, l })));
  const when = (ms: number) => first.daily
    ? new Date(ms).toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" })
    : new Date(ms).toLocaleString("en-US", { ...(withDay ? { weekday: "short" } : {}), hour: "2-digit", minute: "2-digit", hour12: false });
  const rows = thin(first.times.map((_, i) => i), max).map((i) => [when(first.times[i]!), ...cols.map(({ s, l }) => (l.values[i] === null || l.values[i] === undefined ? "–" : s.format(l.values[i]!)))]);
  return { head: [first.daily ? "Day" : "Time", ...cols.map(({ s, l }) => (s.lines.length > 1 ? `${s.title}, ${l.name.toLowerCase()}` : s.title))], rows };
}

// ---- Speed Insights (9.4): the score and each vital by day, with the same plot() and SVG.

/** A vital in words: milliseconds as `1.2 s` or `340 ms`, layout shift as a plain number to 3 places. */
export const formatVital = (v: Vital, n: number): string => (v === "cls" ? String(Math.round(n * 1000) / 1000) : formatMs(n));
export const vitalName: Record<Vital, string> = { lcp: "LCP", inp: "INP", cls: "CLS", fcp: "FCP", ttfb: "TTFB" };
export const vitalLong: Record<Vital, string> = { lcp: "Largest Contentful Paint", inp: "Interaction to Next Paint", cls: "Cumulative Layout Shift", fcp: "First Contentful Paint", ttfb: "Time to First Byte" };

type InsightsDay = Insights["days"][number];
const DAY = 86_400_000;
/** The server leaves out a day with no report: every UTC day from `from` to `to`, null where there was none, so a quiet day breaks the line. */
export function fillDays(i: Pick<Insights, "from" | "to" | "days">): (InsightsDay | null)[] {
  const have = new Map(i.days.map((d) => [d.day, d]));
  const out: (InsightsDay | null)[] = [];
  for (let at = Date.parse(i.from); at <= Date.parse(i.to); at += DAY) out.push(have.get(new Date(at).toISOString().slice(0, 10)) ?? null);
  return out;
}

/** The score (0 to 100) and one chart per vital, a point a day. */
export function insightsCharts(i: Pick<Insights, "from" | "to" | "days">): ChartSpec[] {
  const days = fillDays(i);
  const times = days.map((_, k) => Date.parse(i.from) + k * DAY);
  return [
    { id: "score", title: "Real Experience Score", times, daily: true, yMax: 100, format: (n) => String(Math.round(n)), lines: [{ name: "Score", values: days.map((d) => d?.score ?? null) }] },
    ...vitals.map((v): ChartSpec => ({ id: v, title: vitalName[v], times, daily: true, format: (n) => formatVital(v, n), lines: [{ name: `${vitalName[v]}, 75th percentile`, values: days.map((d) => d?.[v] ?? null) }] })),
  ];
}

// ---- Web Analytics (10.7): visitors, page views and bounce rate over time, with the same plot() and SVG.

type AnalyticsPoint = Analytics["series"][number];
const HOUR = 3_600_000;
/** Every day (or, for `1d`, every hour of that day) from `from`, with 0 where the server left a quiet one out, so a quiet day is a dip and not a bridge. Bounce rate is null with no visitors. */
export function analyticsCharts(a: Pick<Analytics, "from" | "to" | "granularity" | "series">): ChartSpec[] {
  const hourly = a.granularity === "hour";
  const start = Date.parse(hourly ? `${a.from}T00:00Z` : a.from);
  const end = hourly ? start + DAY - HOUR : Date.parse(a.to);
  const have = new Map(a.series.map((p) => [Date.parse(p.at), p]));
  const times: number[] = [];
  const pts: (AnalyticsPoint | undefined)[] = [];
  for (let at = start; at <= end; at += hourly ? HOUR : DAY) { times.push(at); pts.push(have.get(at)); }
  const daily = !hourly;
  return [
    { id: "visitors", title: "Visitors", times, daily, format: formatCount, lines: [{ name: "Visitors", values: pts.map((p) => p?.visitors ?? 0) }] },
    { id: "page-views", title: "Page views", times, daily, format: formatCount, lines: [{ name: "Page views", values: pts.map((p) => p?.pageViews ?? 0) }] },
    { id: "bounce-rate", title: "Bounce rate", times, daily, yMax: 100, format: formatPercent, lines: [{ name: "Bounce rate", values: pts.map((p) => (p?.bounceRate == null ? null : p.bounceRate * 100)) }] },
  ];
}
