import { createHash, randomBytes } from "node:crypto";
import { and, asc, desc, eq, inArray, lt, min, ne, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { analyticsLimits, type Analytics, type AnalyticsFigures, type AnalyticsFilterKey, type AnalyticsOverview, type AnalyticsRange } from "@onenomad/schema/entities/analytics";
import { insightsRangeDays } from "@onenomad/schema/entities/insights";
import type { idPrefixes, Id } from "@onenomad/schema/ids";
import { INSIGHTS_SCRIPT_PATH } from "@onenomad/schema/insights/collector";
import type { Db } from "../db/client.ts";
import { analyticsDaily, analyticsSalt, analyticsTotal, analyticsView, analyticsVisitorDaily, app as appTable, environment } from "../db/schema.ts";
import { dayOf, startOfDay } from "../insights/store.ts";
import { envLabel, type EnvSelect } from "../metrics/store.ts";
import { DAY_MS } from "../usage/maths.ts";

// Web Analytics (task 10.6). Views are kept as rows for 2 days and rolled into hourly and daily totals (exact, one row per app, environment and hour or day) and daily
// rows per combination of path, referrer, UTM values, country, device, browser and OS, which is what the top lists and the filters read. Those are never removed while the app exists.
// A visitor is a hash of the day's salt, the app, the address and the user agent; the salt is deleted when its day is over and the other three are never stored.

export const scriptTag = (): string => `<script defer src="${INSIGHTS_SCRIPT_PATH}"></script>`;

// ---- The visitor

/** Who a view is from, for one day: the same address and user agent on the same app give the same answer within a day (one salt), and another day another. */
export const visitorHash = (salt: string, appId: string, ip: string, userAgent: string): string =>
  createHash("sha256").update(`${salt}\n${appId}\n${ip}\n${userAgent}`).digest("hex").slice(0, 32);

let cached: { day: string; salt: string } | null = null;

/** The salt of a UTC day: made on the first view of the day, kept in the database (so that a restart or a second process uses the same) and in memory. */
export async function saltFor(db: Db, day: string): Promise<string> {
  if (cached?.day === day) return cached.salt;
  await db.insert(analyticsSalt).values({ day, salt: randomBytes(32).toString("hex") }).onConflictDoNothing();
  const [row] = await db.select().from(analyticsSalt).where(eq(analyticsSalt.day, day));
  cached = { day, salt: row!.salt };
  return cached.salt;
}
/** Tests only: forget the salt held in memory. */
export const forgetSalt = (): void => { cached = null; };

// ---- Writing

export interface View {
  appId: string; environmentId: string; at: Date; visitor: string; path: string; referrer: string; utmSource: string; utmMedium: string; utmCampaign: string;
  country: string; device: string; browser: string; os: string;
}

export async function addView(db: Db, v: View): Promise<void> {
  await db.insert(analyticsView).values(v);
}

/**
 * The hourly and daily totals and the daily rows for every day that has a view at or after `since`, worked out again from the views: the same answer however
 * often it runs. `since` must be the start of a UTC day, and every view of that day must still be there (views are kept 2 days).
 */
export async function rollUp(db: Db, since: Date): Promise<void> {
  const stamp = since.toISOString(); // made from a Date, so it is safe to write into the statement
  const dims = "path, referrer, utm_source, utm_medium, utm_campaign, country, device, browser, os";
  const agg = "count(*)::int, count(distinct visitor)::int, (count(distinct visitor) filter (where n = 1))::int"; // views, visitors, visitors who saw one page
  const set = "views = excluded.views, visitors = excluded.visitors, bounces = excluded.bounces";
  // `n` is how many views the visitor has in the same unit (day or hour): a visitor with one is a bounce.
  const from = (unit: string) => `from (select *, count(*) over (partition by app_id, environment_id, ${unit}, visitor) as n from analytics_view where at >= '${stamp}'::timestamptz) v`;
  const day = "(at at time zone 'utc')::date";
  await db.execute(sql.raw(`insert into analytics_daily (app_id, environment_id, day, ${dims}, views, visitors, bounces)
    select app_id, environment_id, ${day}, ${dims}, ${agg} ${from(day)} group by app_id, environment_id, ${day}, ${dims}
    on conflict on constraint analytics_daily_pk do update set ${set}`));
  await db.execute(sql.raw(`insert into analytics_visitor_daily (app_id, environment_id, day, country, device, browser, os, views, visitors, bounces)
    select app_id, environment_id, ${day}, country, device, browser, os, ${agg} ${from(day)} group by app_id, environment_id, ${day}, country, device, browser, os
    on conflict on constraint analytics_visitor_daily_pk do update set ${set}`));
  for (const grain of ["day", "hour"]) {
    const unit = `date_trunc('${grain}', at, 'UTC')`;
    await db.execute(sql.raw(`insert into analytics_total (app_id, environment_id, grain, at, views, visitors, bounces)
      select app_id, environment_id, '${grain}', ${unit}, ${agg} ${from(unit)} group by app_id, environment_id, ${unit}
      on conflict on constraint analytics_total_pk do update set ${set}`));
  }
}

/** Removes views after 2 days and the salt of every day that is over. The hourly and daily figures stay. */
export async function prune(db: Db, now: Date): Promise<void> {
  await db.delete(analyticsView).where(lt(analyticsView.at, new Date(now.getTime() - analyticsLimits.keepRawDays * DAY_MS)));
  await db.delete(analyticsSalt).where(lt(analyticsSalt.day, dayOf(now.getTime())));
}

// ---- Reading

const figures = (r: { views: number; visitors: number; bounces: number }): AnalyticsFigures =>
  ({ visitors: r.visitors, pageViews: r.views, bounceRate: r.visitors > 0 ? Math.round((r.bounces / r.visitors) * 10000) / 10000 : null });
const empty: AnalyticsFigures = { visitors: 0, pageViews: 0, bounceRate: null };
const add = (rows: { views: number; visitors: number; bounces: number }[]) => rows.reduce((s, r) => ({ views: s.views + r.views, visitors: s.visitors + r.visitors, bounces: s.bounces + r.bounces }), { views: 0, visitors: 0, bounces: 0 });

/** The environments the scope selects, as a condition on a table's `environment_id`. */
function envCondition(column: PgColumn, env: EnvSelect): SQL | undefined {
  if (env === "all") return undefined;
  if (env === "production") return sql`${column} in (select id from ${environment} where kind = 'production')`;
  if (env === "preview") return sql`${column} in (select id from ${environment} where kind <> 'production')`;
  return eq(column, env.environmentId);
}

const sum = (c: PgColumn) => sql<number>`coalesce(sum(${c}), 0)::int`;
const totalCounts = { views: sum(analyticsTotal.views), visitors: sum(analyticsTotal.visitors), bounces: sum(analyticsTotal.bounces) };

type Daily = typeof analyticsDaily | typeof analyticsVisitorDaily;
const countsOf = (t: Daily) => ({ views: sum(t.views), visitors: sum(t.visitors), bounces: sum(t.bounces) });
/** What a filter is called in the table: the path is `page` in the query. */
const column = (t: Daily, key: AnalyticsFilterKey): PgColumn => (t as unknown as Record<string, PgColumn>)[key === "page" ? "path" : key]!;
/** The filters on things of the page view (a visitor sees several of them in a day) as against things of the visitor. */
const viewKeys: readonly AnalyticsFilterKey[] = ["page", "referrer", "utmSource", "utmMedium", "utmCampaign"];

/** The first and last UTC day of a range. `all` starts at the first day any of the apps has a view (today when none has). */
async function rangeOf(db: Db, range: AnalyticsRange, now: Date, appIds: string[], env: EnvSelect): Promise<{ from: string; to: string }> {
  const to = dayOf(now.getTime());
  if (range !== "all") return { from: dayOf(startOfDay(now.getTime()) - (insightsRangeDays[range] - 1) * DAY_MS), to };
  const [first] = await db.select({ at: min(analyticsTotal.at) }).from(analyticsTotal).where(and(inArray(analyticsTotal.appId, appIds), envCondition(analyticsTotal.environmentId, env)));
  return { from: first?.at ? dayOf(first.at.getTime()) : to, to };
}

export type AnalyticsFilters = Partial<Record<AnalyticsFilterKey, string>>;

export async function appAnalytics(db: Db, a: { id: string; enabled: boolean }, env: EnvSelect, range: AnalyticsRange, filters: AnalyticsFilters, limit: number, now: Date): Promise<Analytics> {
  const { from, to } = await rangeOf(db, range, now, [a.id], env);
  const set = (Object.entries(filters) as [AnalyticsFilterKey, string | undefined][]).filter((e): e is [AnalyticsFilterKey, string] => e[1] !== undefined);
  const where = (t: Daily) => and(eq(t.appId, a.id), sql`${t.day} >= ${from}`, sql`${t.day} <= ${to}`, envCondition(t.environmentId, env), ...set.map(([k, v]) => eq(column(t, k), v)));

  // The figures come from the exact totals when nothing is filtered (a visitor counted once however many pages they saw). A filter on the visitor (country, device, browser,
  // system) is exact too, from the table that has one row per kind of visitor; a filter on a page view (path, referrer, UTM) adds up the rows that match, where a visitor who
  // saw several matching pages is counted for each of them.
  const src = set.some(([k]) => viewKeys.includes(k)) ? analyticsDaily : analyticsVisitorDaily;
  const filtered = set.length > 0;
  const granularity = range === "1d" && !filtered ? "hour" as const : "day" as const;
  const exact = (grain: "hour" | "day") => db.select({ at: analyticsTotal.at, ...totalCounts }).from(analyticsTotal)
    .where(and(eq(analyticsTotal.appId, a.id), eq(analyticsTotal.grain, grain), sql`${analyticsTotal.at} >= ${new Date(`${from}T00:00:00Z`)}`, sql`${analyticsTotal.at} < ${new Date(Date.parse(`${to}T00:00:00Z`) + DAY_MS)}`, envCondition(analyticsTotal.environmentId, env)))
    .groupBy(analyticsTotal.at).orderBy(asc(analyticsTotal.at));
  const points = filtered
    ? await db.select({ at: src.day, ...countsOf(src) }).from(src).where(where(src)).groupBy(src.day).orderBy(asc(src.day))
    : (await exact(granularity)).map((r) => ({ ...r, at: granularity === "hour" ? `${r.at.toISOString().slice(0, 13)}:00Z` : r.at.toISOString().slice(0, 10) }));
  const totalRows = filtered || granularity === "day" ? points : await exact("day");

  const top = async (t: Daily, c: PgColumn, skipEmpty: boolean) => (await db.select({ value: c, ...countsOf(t) }).from(t)
    .where(skipEmpty ? and(where(t), ne(c, "")) : where(t)).groupBy(c)
    .orderBy(desc(countsOf(t).visitors), desc(countsOf(t).views), asc(c)).limit(limit))
    .map((r) => ({ value: r.value === "" ? null : String(r.value), ...figures(r) }));
  const d = analyticsDaily;
  const [pages, referrers, utmSources, utmMediums, utmCampaigns, countries, devices, browsers, systems] = await Promise.all([
    top(d, d.path, false), top(d, d.referrer, false), top(d, d.utmSource, true), top(d, d.utmMedium, true), top(d, d.utmCampaign, true),
    top(src, src.country, false), top(src, src.device, false), top(src, src.browser, false), top(src, src.os, false),
  ]);
  return {
    enabled: a.enabled, scriptTag: scriptTag(), range, from, to, environment: envLabel(env), granularity,
    totals: totalRows.length ? figures(add(totalRows)) : empty,
    series: points.map((p) => ({ at: String(p.at), ...figures(p) })),
    pages, referrers, utmSources, utmMediums, utmCampaigns, countries, devices, browsers, systems,
  };
}

/** Every project's figures, as the sum of its apps': the projects given are the ones the caller may see, busiest first. */
export async function overviewAnalytics(db: Db, projects: { id: Id<typeof idPrefixes.project>; slug: string; name: string }[], env: EnvSelect, range: AnalyticsRange, now: Date): Promise<AnalyticsOverview> {
  const apps = projects.length === 0 ? [] : await db.select({ id: appTable.id, projectId: appTable.projectId, slug: appTable.slug, name: appTable.name, enabled: appTable.analyticsEnabled })
    .from(appTable).where(inArray(appTable.projectId, projects.map((p) => p.id)));
  const { from, to } = await rangeOf(db, range, now, apps.map((x) => x.id), env);
  const head = { range, from, to, environment: envLabel(env) };
  const rows = apps.length === 0 ? [] : await db.select({ appId: analyticsTotal.appId, at: analyticsTotal.at, ...totalCounts }).from(analyticsTotal)
    .where(and(inArray(analyticsTotal.appId, apps.map((x) => x.id)), eq(analyticsTotal.grain, "day"), sql`${analyticsTotal.at} >= ${new Date(Date.parse(`${from}T00:00:00Z`))}`,
      sql`${analyticsTotal.at} < ${new Date(Date.parse(`${to}T00:00:00Z`) + DAY_MS)}`, envCondition(analyticsTotal.environmentId, env)))
    .groupBy(analyticsTotal.appId, analyticsTotal.at);
  const byDay = new Map<string, typeof rows>();
  for (const r of rows) { const k = r.at.toISOString().slice(0, 10); byDay.set(k, [...(byDay.get(k) ?? []), r]); }
  const out = projects.map((p) => {
    const mine = apps.filter((x) => x.projectId === p.id).map((x) => ({ x, sums: add(rows.filter((r) => r.appId === x.id)) })).filter((m) => m.sums.views > 0);
    return {
      projectId: p.id, projectSlug: p.slug, projectName: p.name, ...figures(add(mine.map((m) => m.sums))),
      apps: mine.map((m) => ({ appSlug: m.x.slug, appName: m.x.name, ...figures(m.sums) })).sort((a, b) => b.pageViews - a.pageViews || (a.appSlug < b.appSlug ? -1 : 1)),
    };
  }).filter((p) => p.pageViews > 0).sort((a, b) => b.pageViews - a.pageViews || (a.projectSlug < b.projectSlug ? -1 : 1)).slice(0, 50);
  return {
    ...head, totals: rows.length ? figures(add(rows)) : empty, enabledApps: apps.filter((x) => x.enabled).length, projects: out,
    series: [...byDay].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([at, l]) => ({ at, ...figures(add(l)) })),
  };
}
