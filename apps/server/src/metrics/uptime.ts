import { and, eq, gte, inArray } from "drizzle-orm";
import type { MetricsRange, Uptime } from "@onenomad/schema/entities/metrics";
import type { Id, idPrefixes } from "@onenomad/schema/ids";
import type { Db } from "../db/client.ts";
import { app, appEvent, deployment, environment } from "../db/schema.ts";
import { appsDownSince } from "../projects/address.ts";
import { rangeMs } from "./store.ts";

// Uptime, read from what the app-down monitor (notify/monitor.ts) already writes; nothing is sampled or stored for it.
//   - An `app.recovered` event is a finished outage: it carries when the outage began.
//   - `app_health.down_since` is an outage going on now.
//   - The `app.down` event written at an outage's first moment says whether the container was restarted.
// The monitor announces an outage at the third failed check in a row, so the two minutes before that, and anything shorter, are not in the figures.

export interface Outage { appId: string; start: Date; end: Date | null; restarted: boolean }

const MAX_INCIDENTS = 100;

/** One app's figures from `since` to `now`: how many outages, the seconds of them that fall inside, and the share of the time that was not one. */
export function uptimeFigures(outages: Outage[], since: Date, now: Date): { uptime: number; incidents: number; downSeconds: number } {
  const span = now.getTime() - since.getTime();
  const down = outages.reduce((ms, o) => ms + Math.max(0, (o.end ?? now).getTime() - Math.max(o.start.getTime(), since.getTime())), 0);
  return { uptime: span > 0 ? Math.max(0, Math.round((1 - down / span) * 1e6) / 1e6) : 1, incidents: outages.length, downSeconds: Math.round(down / 1000) };
}

/** The uptime of every app of `projects` that has a live production version (the ones the monitor watches), and the outages that touch the range. */
export async function uptime(db: Db, projects: { id: Id<typeof idPrefixes.project>; slug: string; name: string }[], range: MetricsRange, now: Date): Promise<Uptime> {
  const from = new Date(now.getTime() - rangeMs[range]);
  const head = { range, from: from.toISOString(), to: now.toISOString() };
  const apps = projects.length === 0 ? [] : await db.selectDistinct({ id: app.id, slug: app.slug, name: app.name, projectId: app.projectId, createdAt: app.createdAt }).from(app)
    .innerJoin(deployment, eq(deployment.appId, app.id)).innerJoin(environment, eq(environment.id, deployment.environmentId))
    .where(and(inArray(app.projectId, projects.map((p) => p.id)), eq(deployment.status, "live"), eq(environment.kind, "production")));
  if (apps.length === 0) return { ...head, apps: [], incidents: [] };
  const ids = apps.map((a) => a.id);
  const [ended, open] = await Promise.all([
    db.select({ appId: appEvent.appId, at: appEvent.createdAt, detail: appEvent.detail }).from(appEvent)
      .where(and(inArray(appEvent.appId, ids), eq(appEvent.type, "app.recovered"), gte(appEvent.createdAt, from))),
    appsDownSince(db, ids),
  ]);
  const spans = [
    ...ended.map((e) => ({ appId: e.appId!, start: new Date(String(e.detail.downSince)), end: e.at as Date | null })),
    ...[...open].map(([appId, since]) => ({ appId, start: new Date(since), end: null })),
  ].filter((o) => !Number.isNaN(o.start.getTime()));
  // An outage's `app.down` event was written at the moment the outage began, so the two are matched by app and time.
  const starts = spans.length === 0 ? [] : await db.select({ appId: appEvent.appId, at: appEvent.createdAt, detail: appEvent.detail }).from(appEvent)
    .where(and(inArray(appEvent.appId, ids), eq(appEvent.type, "app.down"), gte(appEvent.createdAt, new Date(Math.min(...spans.map((o) => o.start.getTime()))))));
  const restarted = new Set(starts.filter((s) => s.detail.restarted === true).map((s) => `${s.appId} ${s.at.getTime()}`));
  const outages: Outage[] = spans.map((o) => ({ ...o, restarted: restarted.has(`${o.appId} ${o.start.getTime()}`) })).sort((a, b) => b.start.getTime() - a.start.getTime());

  const projectOf = new Map(projects.map((p) => [p.id as string, p]));
  const rows = apps.map((a) => {
    const p = projectOf.get(a.projectId)!;
    const since = new Date(Math.max(from.getTime(), a.createdAt.getTime()));
    return {
      projectId: p.id, projectSlug: p.slug, projectName: p.name, appId: a.id as Id<typeof idPrefixes.app>, appSlug: a.slug, appName: a.name,
      since: since.toISOString(), downSince: open.get(a.id) ?? null, ...uptimeFigures(outages.filter((o) => o.appId === a.id), since, now),
    };
  }).sort((x, y) => x.uptime - y.uptime || x.projectSlug.localeCompare(y.projectSlug) || x.appSlug.localeCompare(y.appSlug));
  const rowOf = new Map(rows.map((r) => [r.appId as string, r]));
  return {
    ...head, apps: rows,
    incidents: outages.slice(0, MAX_INCIDENTS).map((o) => {
      const r = rowOf.get(o.appId)!;
      return {
        projectSlug: r.projectSlug, projectName: r.projectName, appId: r.appId, appSlug: r.appSlug, appName: r.appName, startedAt: o.start.toISOString(), endedAt: o.end?.toISOString() ?? null,
        seconds: Math.max(0, Math.round(((o.end ?? now).getTime() - o.start.getTime()) / 1000)), restarted: o.restarted,
      };
    }),
  };
}
