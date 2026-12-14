import { eq, inArray, lt, sql, type SQL } from "drizzle-orm";
import { metricsLimits, metricsStepSeconds, type MetricsOverview, type MetricsPoint, type MetricsRange, type MetricsSeries, type MetricsTotals } from "@onenomad/schema/entities/metrics";
import type { idPrefixes, Id } from "@onenomad/schema/ids";
import type { Db } from "../db/client.ts";
import { environment, requestLogCursor, requestMetric, requestMetricHourly } from "../db/schema.ts";
import { DAY_MS, HOUR_MS, MINUTE_MS } from "../usage/maths.ts";
import { addCell, MAX_ROUTES_PER_HOUR, type Row } from "./aggregate.ts";
import { mergeInto, percentile, type Hist } from "./hist.ts";
import { OTHER_ROUTE } from "./parse.ts";

export const minuteOf = (ms: number): number => Math.floor(ms / MINUTE_MS) * MINUTE_MS;
export const hourOf = (ms: number): number => Math.floor(ms / HOUR_MS) * HOUR_MS;

const keyOf = (r: Pick<Row, "appId" | "environmentId" | "route" | "statusClass">): string => `${r.appId}\u0000${r.environmentId}\u0000${r.route}\u0000${r.statusClass}`;
const toRow = (r: { appId: string; environmentId: string; route: string; statusClass: number; requests: number; bytes: number; hist: Hist }, at: number): Row => ({ ...r, at });

// ---- Writing

export const CURSOR = "access";

/** Adds `rows` (whole minutes) to the minute table: a row that is already there (a late line, a restart) is merged with, not replaced. */
export async function writeMinutes(db: Db, rows: Row[], cursor: { inode: string; offset: number } | null): Promise<void> {
  await db.transaction(async (tx) => {
    // An app deleted since the line was written has no environment any more: its rows would break the batch.
    const envs = new Set((rows.length ? await tx.select({ id: environment.id }).from(environment).where(inArray(environment.id, [...new Set(rows.map((r) => r.environmentId))])) : []).map((e) => e.id));
    // A minute can be in the batch twice (a rotation splits it): one row for each key, or the insert would hit the same row twice.
    const joined = new Map<string, Row>();
    for (const r of rows) if (envs.has(r.environmentId)) addCell(joined, r, r);
    rows = [...joined.values()];
    if (rows.length > 0) {
      const minutes = [...new Set(rows.map((r) => r.at))].map((t) => new Date(t));
      const there = await tx.select().from(requestMetric).where(inArray(requestMetric.at, minutes));
      const old = new Map(there.map((r) => [`${r.at.getTime()}\u0000${keyOf(r)}`, toRow(r, r.at.getTime())]));
      const merged = rows.map((r) => {
        const o = old.get(`${r.at}\u0000${keyOf(r)}`);
        if (!o) return r;
        const hist = { ...o.hist };
        mergeInto(hist, r.hist);
        return { ...r, requests: r.requests + o.requests, bytes: r.bytes + o.bytes, hist };
      });
      for (let i = 0; i < merged.length; i += 500) {
        await tx.insert(requestMetric).values(merged.slice(i, i + 500).map((r) => ({ ...r, at: new Date(r.at) })))
          .onConflictDoUpdate({
            target: [requestMetric.appId, requestMetric.environmentId, requestMetric.at, requestMetric.route, requestMetric.statusClass],
            set: { requests: sql`excluded.requests`, bytes: sql`excluded.bytes`, hist: sql`excluded.hist` },
          });
      }
    }
    if (cursor) {
      await tx.insert(requestLogCursor).values({ name: CURSOR, ...cursor }).onConflictDoUpdate({ target: requestLogCursor.name, set: { ...cursor, updatedAt: new Date() } });
    }
  });
}


export async function readCursor(db: Db): Promise<{ inode: string; offset: number } | null> {
  const [row] = await db.select().from(requestLogCursor).where(eq(requestLogCursor.name, CURSOR));
  return row ? { inode: row.inode, offset: row.offset } : null;
}

/**
 * Hourly rows from the minute rows of every hour that starts at or after `sinceHour`, the hour that is still going included. Run again over the same hours it
 * gives the same answer. `sinceHour` must not reach into an hour whose first minutes are already pruned. An hour keeps the busiest routes of each app and
 * environment (MAX_ROUTES_PER_HOUR) and counts the rest as `other`, the way a minute does.
 */
export async function rollUp(db: Db, sinceHour: Date): Promise<void> {
  const rows = await db.select().from(requestMetric).where(sql`${requestMetric.at} >= ${sinceHour}`);
  const hours = new Map<string, Row>();
  for (const r of rows) addCell(hours, toRow(r, hourOf(r.at.getTime())), { requests: r.requests, bytes: r.bytes, hist: r.hist });
  // How many requests each route of an app and environment has in an hour, to tell the busiest: over every status, and `other` is not one of them.
  const scopeOf = (r: Row): string => `${r.at}\u0000${r.appId}\u0000${r.environmentId}`;
  const counts = new Map<string, Map<string, number>>();
  for (const r of hours.values()) {
    const routes = counts.get(scopeOf(r)) ?? new Map<string, number>();
    counts.set(scopeOf(r), routes);
    if (r.route !== OTHER_ROUTE) routes.set(r.route, (routes.get(r.route) ?? 0) + r.requests);
  }
  const kept = new Map<string, Set<string>>();
  // (two routes as busy as each other go by name, so that running it again keeps the same ones)
  for (const [scope, routes] of counts) kept.set(scope, new Set([...routes].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, MAX_ROUTES_PER_HOUR).map(([route]) => route)));
  const capped = new Map<string, Row>();
  for (const r of hours.values()) addCell(capped, r.route === OTHER_ROUTE || kept.get(scopeOf(r))!.has(r.route) ? r : { ...r, route: OTHER_ROUTE }, r);
  const all = [...capped.values()];
  if (all.length === 0) return;
  await db.transaction(async (tx) => {
    // The hours' old rows go first: a route that was merged away must not stay behind.
    await tx.delete(requestMetricHourly).where(sql`${requestMetricHourly.hour} >= ${sinceHour}`);
    for (let i = 0; i < all.length; i += 500) {
      await tx.insert(requestMetricHourly).values(all.slice(i, i + 500).map((r) => ({ appId: r.appId, environmentId: r.environmentId, hour: new Date(r.at), route: r.route, statusClass: r.statusClass, requests: r.requests, bytes: r.bytes, hist: r.hist })));
    }
  });
}

/** Removes what is past its keep: minutes after 7 days, hours after 30. */
export async function prune(db: Db, now: Date): Promise<void> {
  await db.delete(requestMetric).where(lt(requestMetric.at, new Date(now.getTime() - metricsLimits.keepMinutesDays * DAY_MS)));
  await db.delete(requestMetricHourly).where(lt(requestMetricHourly.hour, new Date(now.getTime() - metricsLimits.keepHourlyDays * DAY_MS)));
}

// ---- Reading

export const rangeMs: Record<MetricsRange, number> = { "1h": HOUR_MS, "6h": 6 * HOUR_MS, "24h": DAY_MS, "7d": 7 * DAY_MS, "30d": 30 * DAY_MS };
const byMinute = (r: MetricsRange): boolean => r === "1h" || r === "6h";

/** Which environments: production's (the default), every preview, all, or one. */
export type EnvSelect = "production" | "preview" | "all" | { environmentId: string };
export const envLabel = (e: EnvSelect): string => (typeof e === "string" ? e : e.environmentId);

interface Scope {
  range: MetricsRange;
  now: Date;
  env: EnvSelect;
  /** Either one app, or every app of these projects. */
  apps: { appId: string } | { projectIds: string[] };
}

interface Fig { requests: number; c: [number, number, number, number]; bytes: number; hist: Hist }
const emptyFig = (): Fig => ({ requests: 0, c: [0, 0, 0, 0], bytes: 0, hist: {} });

function figuresOf(f: Fig): Omit<MetricsPoint, "time"> {
  return {
    requests: f.requests, status2xx: f.c[0], status3xx: f.c[1], status4xx: f.c[2], status5xx: f.c[3], bytesOut: f.bytes,
    p50Ms: percentile(f.hist, 0.5), p95Ms: percentile(f.hist, 0.95), p99Ms: percentile(f.hist, 0.99),
  };
}
const totalsOf = (f: Fig): MetricsTotals => ({ ...figuresOf(f), errorRate: f.requests ? Math.round((f.c[3] / f.requests) * 10_000) / 10_000 : 0 });

/** What the scope selects, as SQL: the table (minute or hour rows, as `m`) and the window, narrowed to the apps and the environments. */
function from(o: Scope): { step: SQL; table: SQL; where: SQL } {
  const minute = byMinute(o.range);
  const table = minute ? sql`request_metric` : sql`request_metric_hourly`;
  const time = minute ? sql`m.at` : sql`m.hour`;
  const stepS = metricsStepSeconds[o.range];
  const start = new Date(o.now.getTime() - rangeMs[o.range]);
  const where: SQL[] = [sql`${time} >= ${start}`, sql`${time} <= ${o.now}`];
  if ("appId" in o.apps) where.push(sql`m.app_id = ${o.apps.appId}`);
  else where.push(sql`m.app_id in (select id from app where project_id in (${sql.join(o.apps.projectIds.map((p) => sql`${p}`), sql`, `)}))`);
  if (o.env === "production") where.push(sql`m.environment_id in (select id from environment where kind = 'production')`);
  else if (o.env === "preview") where.push(sql`m.environment_id in (select id from environment where kind <> 'production')`);
  else if (o.env !== "all") where.push(sql`m.environment_id = ${o.env.environmentId}`);
  return { step: sql`to_timestamp(floor(extract(epoch from ${time}) / ${stepS}) * ${stepS})`, table, where: sql.join(where, sql` and `) };
}

type Group = "step" | "project" | "route";
const groupSql = (g: Group, step: SQL): SQL => (g === "step" ? step : g === "project" ? sql`(select project_id from app where id = m.app_id)` : sql`m.route`);

/** Counts by class and histograms, for the groups: figures per combination of `by`. Keys are the group values joined with a NUL. */
async function figures(db: Db, o: Scope, by: Group[], routes?: string[]): Promise<Map<string, Fig>> {
  const f = from(o);
  const cols = by.map((g, i) => sql`${groupSql(g, f.step)} as g${sql.raw(String(i))}`);
  const groups = by.map((_, i) => sql`g${sql.raw(String(i))}`);
  const only = routes ? sql` and m.route in (${sql.join(routes.map((r) => sql`${r}`), sql`, `)})` : sql``;
  const select = by.length ? sql`${sql.join(cols, sql`, `)}, ` : sql``;
  const groupBy = (extra: SQL) => sql`group by ${sql.join([...groups, extra], sql`, `)}`;
  const counts = await db.execute(sql`select ${select} m.status_class as sc, sum(m.requests)::float8 as requests, sum(m.bytes)::float8 as bytes from ${f.table} m where ${f.where}${only} ${groupBy(sql`sc`)}`);
  const hists = await db.execute(sql`select ${select} h.key as k, sum(h.value::int)::float8 as n from ${f.table} m, lateral jsonb_each_text(m.hist) h where ${f.where}${only} ${groupBy(sql`k`)}`);
  const out = new Map<string, Fig>();
  const keyOfRow = (r: Record<string, unknown>): string => by.map((g, i) => { const v = r[`g${i}`]; return g === "step" ? new Date(v as string | Date).getTime() : String(v); }).join("\u0000");
  const at = (r: Record<string, unknown>): Fig => { const k = keyOfRow(r); let x = out.get(k); if (!x) { x = emptyFig(); out.set(k, x); } return x; };
  for (const r of counts.rows) {
    const x = at(r);
    const n = Number(r.requests);
    x.requests += n;
    x.bytes += Number(r.bytes);
    const sc = Number(r.sc);
    if (sc >= 2 && sc <= 5) x.c[sc - 2]! += n;
  }
  for (const r of hists.rows) { const x = at(r); x.hist[String(r.k)] = (x.hist[String(r.k)] ?? 0) + Number(r.n); }
  return out;
}

const add = (t: Fig, f: Fig): void => { t.requests += f.requests; t.bytes += f.bytes; for (let i = 0; i < 4; i++) t.c[i]! += f.c[i]!; mergeInto(t.hist, f.hist); };
const sum = (figs: Iterable<Fig>): Fig => {
  const t = emptyFig();
  for (const f of figs) add(t, f);
  return t;
};

const pointsOf = (byStep: Map<string, Fig>): MetricsPoint[] =>
  [...byStep].map(([k, f]) => ({ at: Number(k), f })).sort((a, b) => a.at - b.at).map(({ at, f }) => ({ time: new Date(at).toISOString(), ...figuresOf(f) }));

/** An app's requests over the range: points by step, totals, and its busiest routes. */
export async function appMetrics(db: Db, appId: string, env: EnvSelect, range: MetricsRange, now: Date): Promise<MetricsSeries> {
  const scope: Scope = { range, now, env, apps: { appId } };
  const byStep = await figures(db, scope, ["step"]);
  const byRoute = await figures(db, scope, ["route"]);
  const top = [...byRoute].sort((a, b) => b[1].requests - a[1].requests || (a[0] < b[0] ? -1 : 1)).slice(0, 100);
  return {
    range, stepSeconds: metricsStepSeconds[range], from: new Date(now.getTime() - rangeMs[range]).toISOString(), to: now.toISOString(), environment: envLabel(env),
    points: pointsOf(byStep), totals: totalsOf(sum(byStep.values())),
    routes: top.map(([route, f]) => ({ route, ...figuresOf(f) })),
  };
}

/** The projects' requests over the range: all together by step, and each project's totals and requests by step. */
export async function overviewMetrics(db: Db, projects: { id: Id<typeof idPrefixes.project>; slug: string; name: string }[], env: EnvSelect, range: MetricsRange, now: Date): Promise<MetricsOverview> {
  const head = { range, stepSeconds: metricsStepSeconds[range], from: new Date(now.getTime() - rangeMs[range]).toISOString(), to: now.toISOString(), environment: envLabel(env) };
  if (projects.length === 0) return { ...head, points: [], totals: totalsOf(emptyFig()), projects: [] };
  const scope: Scope = { range, now, env, apps: { projectIds: projects.map((p) => p.id) } };
  const byStepProject = await figures(db, scope, ["step", "project"]);
  // One query, folded two ways: by step (all projects together) and by project.
  const byStep = new Map<string, Fig>();
  const byProject = new Map<string, Fig>();
  const into = (m: Map<string, Fig>, k: string, f: Fig): void => { let t = m.get(k); if (!t) { t = emptyFig(); m.set(k, t); } add(t, f); };
  const perProject = new Map<string, { time: string; requests: number; status5xx: number }[]>();
  for (const [k, f] of byStepProject) {
    const [at, id] = k.split("\u0000") as [string, string];
    into(byStep, at, f);
    into(byProject, id, f);
    const list = perProject.get(id) ?? [];
    list.push({ time: new Date(Number(at)).toISOString(), requests: f.requests, status5xx: f.c[3] });
    perProject.set(id, list);
  }
  const named = new Map<string, (typeof projects)[number]>(projects.map((p) => [p.id, p]));
  return {
    ...head, points: pointsOf(byStep), totals: totalsOf(sum(byStep.values())),
    projects: [...byProject].filter(([id]) => named.has(id)).sort((a, b) => b[1].requests - a[1].requests || (a[0] < b[0] ? -1 : 1)).slice(0, 50).map(([id, f]) => ({
      projectId: named.get(id)!.id, projectSlug: named.get(id)!.slug, projectName: named.get(id)!.name, totals: totalsOf(f),
      points: (perProject.get(id) ?? []).sort((a, b) => a.time.localeCompare(b.time)),
    })),
  };
}

