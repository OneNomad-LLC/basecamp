import { and, eq, inArray, lt, sql, type SQL } from "drizzle-orm";
import { insightsLimits, insightsRangeDays, type Insights, type InsightsFigures, type InsightsOverview, type InsightsRange } from "@onenomad/schema/entities/insights";
import type { idPrefixes, Id } from "@onenomad/schema/ids";
import { INSIGHTS_SCRIPT_PATH } from "@onenomad/schema/insights/collector";
import { realExperienceScore, scoreRating, vitals, type Vital } from "@onenomad/schema/insights/score";
import type { Db } from "../db/client.ts";
import { app as appTable, environment, insightDaily, insightSample } from "../db/schema.ts";
import { envLabel, type EnvSelect } from "../metrics/store.ts";
import { DAY_MS } from "../usage/maths.ts";

// Speed Insights (task 9.3). Reports are kept as rows for 2 days and rolled into one row per app, environment, UTC day, route, device and deployment, holding
// the exact 75th percentile of each vital (Postgres percentile_disc, which is the nearest rank of insights/score.ts p75Of) and the Real Experience Score of
// those. A range is read from the daily rows only.

export const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
export const startOfDay = (ms: number): number => Math.floor(ms / DAY_MS) * DAY_MS;

export const scriptTag = (): string => `<script defer src="${INSIGHTS_SCRIPT_PATH}"></script>`;

// ---- Writing

export interface Report {
  appId: string; environmentId: string; deploymentId: string | null; at: Date; route: string; device: "mobile" | "desktop";
  lcp?: number; inp?: number; cls?: number; fcp?: number; ttfb?: number;
}

export async function addReport(db: Db, r: Report): Promise<void> {
  // The daily table's key cannot hold a null, so a report without a deployment is stored with an empty id (read back as null).
  await db.insert(insightSample).values({ ...r, deploymentId: r.deploymentId ?? "", lcp: r.lcp ?? null, inp: r.inp ?? null, cls: r.cls ?? null, fcp: r.fcp ?? null, ttfb: r.ttfb ?? null });
}

/**
 * The daily rows for every day that has a report at or after `since`, worked out again from the reports. The same answer however often it runs.
 * `since` must be the start of a UTC day, and every report of that day must still be there (reports are kept 2 days).
 */
export async function rollUp(db: Db, since: Date): Promise<number> {
  const res = await db.execute(sql`
    select app_id, environment_id, (at at time zone 'utc')::date::text as day, route, device, deployment_id, count(*)::int as samples,
      percentile_disc(0.75) within group (order by lcp) as lcp, percentile_disc(0.75) within group (order by inp) as inp,
      percentile_disc(0.75) within group (order by cls) as cls, percentile_disc(0.75) within group (order by fcp) as fcp,
      percentile_disc(0.75) within group (order by ttfb) as ttfb
    from insight_sample where at >= ${since} group by 1, 2, 3, 4, 5, 6`);
  const rows = res.rows.map((r) => {
    const p = Object.fromEntries(vitals.map((v) => [v, r[v] === null ? null : Number(r[v])])) as Record<Vital, number | null>;
    return {
      appId: String(r.app_id), environmentId: String(r.environment_id), day: String(r.day), route: String(r.route), device: r.device as "mobile" | "desktop",
      deploymentId: String(r.deployment_id), samples: Number(r.samples), ...p, score: realExperienceScore(p),
    };
  });
  for (let i = 0; i < rows.length; i += 500) {
    await db.insert(insightDaily).values(rows.slice(i, i + 500))
      .onConflictDoUpdate({
        target: [insightDaily.appId, insightDaily.environmentId, insightDaily.day, insightDaily.route, insightDaily.device, insightDaily.deploymentId],
        set: { samples: sql`excluded.samples`, lcp: sql`excluded.lcp`, inp: sql`excluded.inp`, cls: sql`excluded.cls`, fcp: sql`excluded.fcp`, ttfb: sql`excluded.ttfb`, score: sql`excluded.score` },
      });
  }
  return rows.length;
}

/** Removes reports after 2 days and daily rows after 90. */
export async function prune(db: Db, now: Date): Promise<void> {
  await db.delete(insightSample).where(lt(insightSample.at, new Date(now.getTime() - insightsLimits.keepRawDays * DAY_MS)));
  await db.delete(insightDaily).where(lt(insightDaily.day, dayOf(now.getTime() - insightsLimits.keepDailyDays * DAY_MS)));
}

// ---- Reading

type DailyRow = typeof insightDaily.$inferSelect;
const emptyFigures = (): InsightsFigures => ({ samples: 0, score: null, rating: null, lcp: null, inp: null, cls: null, fcp: null, ttfb: null });

/**
 * One set of figures from several daily rows: the page views add up, and each vital is the mean of the rows' 75th percentiles weighted by their page views
 * (rows that did not measure that vital are left out). Exact for one row; for several it is an approximation, because a percentile of percentiles is not
 * the percentile of everything. The score is the Real Experience Score of the merged values.
 */
export function merge(rows: readonly Pick<DailyRow, "samples" | Vital>[]): InsightsFigures {
  if (rows.length === 0) return emptyFigures();
  const out = emptyFigures();
  out.samples = rows.reduce((s, r) => s + r.samples, 0);
  for (const v of vitals) {
    const have = rows.filter((r) => r[v] !== null);
    const weight = have.reduce((s, r) => s + r.samples, 0);
    if (weight > 0) out[v] = Math.round((have.reduce((s, r) => s + r[v]! * r.samples, 0) / weight) * 1000) / 1000;
  }
  out.score = realExperienceScore(out);
  out.rating = out.score === null ? null : scoreRating(out.score);
  return out;
}

const group = <T, K>(rows: readonly T[], key: (r: T) => K): Map<K, T[]> => {
  const m = new Map<K, T[]>();
  for (const r of rows) { const l = m.get(key(r)); if (l) l.push(r); else m.set(key(r), [r]); }
  return m;
};

/** The environments the scope selects, as a condition on the daily table. */
function envCondition(env: EnvSelect): SQL | undefined {
  if (env === "all") return undefined;
  if (env === "production") return sql`${insightDaily.environmentId} in (select id from ${environment} where kind = 'production')`;
  if (env === "preview") return sql`${insightDaily.environmentId} in (select id from ${environment} where kind <> 'production')`;
  return eq(insightDaily.environmentId, env.environmentId);
}

export async function appInsights(db: Db, a: { id: string; enabled: boolean }, env: EnvSelect, range: InsightsRange, device: "all" | "mobile" | "desktop", now: Date): Promise<Insights> {
  const to = dayOf(now.getTime());
  const from = dayOf(startOfDay(now.getTime()) - (insightsRangeDays[range] - 1) * DAY_MS);
  const all = await db.select().from(insightDaily)
    .where(and(eq(insightDaily.appId, a.id), sql`${insightDaily.day} >= ${from}`, sql`${insightDaily.day} <= ${to}`, envCondition(env)));
  const rows = device === "all" ? all : all.filter((r) => r.device === device);
  const byDay = [...group(rows, (r) => r.day)].sort((x, y) => (x[0] < y[0] ? -1 : 1));
  const byRoute = [...group(rows, (r) => r.route)].map(([route, l]) => ({ route, ...merge(l) })).sort((x, y) => y.samples - x.samples || (x.route < y.route ? -1 : 1)).slice(0, 100);
  const byDeployment = [...group(rows, (r) => r.deploymentId)]
    .map(([id, l]) => ({ id, last: l.reduce((m, r) => (r.day > m ? r.day : m), ""), figs: merge(l) }))
    .sort((x, y) => (x.last < y.last ? 1 : x.last > y.last ? -1 : y.figs.samples - x.figs.samples)).slice(0, 50);
  return {
    enabled: a.enabled, scriptTag: scriptTag(), range, from, to,
    environment: envLabel(env), device,
    totals: merge(rows),
    devices: {
      mobile: all.some((r) => r.device === "mobile") ? merge(all.filter((r) => r.device === "mobile")) : null,
      desktop: all.some((r) => r.device === "desktop") ? merge(all.filter((r) => r.device === "desktop")) : null,
    },
    days: byDay.map(([day, l]) => ({ day, ...merge(l) })),
    routes: byRoute,
    deployments: byDeployment.map((d) => ({ deploymentId: (d.id || null) as Insights["deployments"][number]["deploymentId"], ...d.figs })),
  };
}


/** Every project's figures, as the sum of its apps': the projects given are the ones the caller may see, busiest first. */
export async function overviewInsights(db: Db, projects: { id: Id<typeof idPrefixes.project>; slug: string; name: string }[], env: EnvSelect, range: InsightsRange, device: "all" | "mobile" | "desktop", now: Date): Promise<InsightsOverview> {
  const to = dayOf(now.getTime());
  const from = dayOf(startOfDay(now.getTime()) - (insightsRangeDays[range] - 1) * DAY_MS);
  const head = { range, from, to, environment: envLabel(env), device };
  if (projects.length === 0) return { ...head, totals: emptyFigures(), enabledApps: 0, projects: [] };
  const apps = await db.select({ id: appTable.id, projectId: appTable.projectId, slug: appTable.slug, name: appTable.name, enabled: appTable.insightsEnabled })
    .from(appTable).where(inArray(appTable.projectId, projects.map((p) => p.id)));
  const all = await db.select().from(insightDaily)
    .where(and(inArray(insightDaily.appId, apps.map((a) => a.id)), sql`${insightDaily.day} >= ${from}`, sql`${insightDaily.day} <= ${to}`, envCondition(env)));
  const rows = device === "all" ? all : all.filter((r) => r.device === device);
  const byApp = group(rows, (r) => r.appId);
  const out = projects.map((p) => {
    const mine = apps.filter((a) => a.projectId === p.id && byApp.has(a.id));
    const figs = merge(mine.flatMap((a) => byApp.get(a.id)!));
    return {
      projectId: p.id, projectSlug: p.slug, projectName: p.name, ...figs,
      apps: mine.map((a) => ({ appSlug: a.slug, appName: a.name, ...merge(byApp.get(a.id)!) })).sort((x, y) => y.samples - x.samples || (x.appSlug < y.appSlug ? -1 : 1)),
    };
  }).filter((p) => p.samples > 0).sort((x, y) => y.samples - x.samples || (x.projectSlug < y.projectSlug ? -1 : 1)).slice(0, 50);
  return { ...head, totals: merge(rows), enabledApps: apps.filter((a) => a.enabled).length, projects: out };
}
