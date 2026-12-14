import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { routes } from "@onenomad/schema/routes/registry";
import { app, appEvent, appHealth, environment, project, projectMember, requestLogCursor, requestMetric, requestMetricHourly } from "../src/db/schema.ts";
import { MAX_ROUTES_PER_HOUR, MAX_ROUTES_PER_MINUTE } from "../src/metrics/aggregate.ts";
import { GRACE_MS, startMetricsScheduler, type HostResolver } from "../src/metrics/scheduler.ts";
import { appMetrics, overviewMetrics, prune, rollUp } from "../src/metrics/store.ts";
import { seedDeployable, seedDeployment, type Deployable } from "./deploy-seed.ts";
import { withTestApp } from "./app.ts";

// Task 9.1: Caddy's access log read, counted by the minute, kept and read back. The log is a file here that the test writes in Caddy's own format
// (the real thing is in src/proxy/caddy.accesslog.test.ts, which runs a Caddy).

const t = withTestApp();
beforeEach(() => t.reset());

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const MIN = 60_000;
const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 4, 10, 0, 0); // an hour boundary

/** A line as Caddy writes it with the log configuration of ensureAccessLog. */
const line = (atMs: number, host: string, uri: string, status = 200, ms = 5, size = 100): string =>
  `${JSON.stringify({ level: "info", ts: atMs / 1000, logger: "http.log.access.access", msg: "handled request", request: { proto: "HTTP/1.1", method: "GET", host, uri }, bytes_read: 0, duration: ms / 1000, size, status })}\n`;

async function world() {
  const owner = await t.signedInOwner();
  const s = await seedDeployable(t.db, owner.organisationId);
  const [preview] = await t.db.insert(environment).values({ id: newId(idPrefixes.environment), organisationId: owner.organisationId, appId: s.app.id, kind: "preview", branch: "feat" }).returning();
  const resolve: HostResolver = async (host) => (host === "web.test" ? { appId: s.app.id, environmentId: s.env.id } : host === "preview.test" ? { appId: s.app.id, environmentId: preview!.id } : null);
  const file = join(mkdtempSync(join(tmpdir(), "nd-metrics-")), "access.log");
  dirs.push(join(file, ".."));
  return { owner, s, preview: preview!, resolve, file };
}
type W = Awaited<ReturnType<typeof world>>;

const follower = (w: W, now: { at: number }) => startMetricsScheduler({ db: t.db, clock: () => new Date(now.at), file: w.file, resolve: w.resolve, holder: "test", manual: true });
const production = (w: W, range: "1h" | "6h" | "24h" | "7d" | "30d", at: number) => appMetrics(t.db, w.s.app.id, "production", range, new Date(at));

describe("counting a burst", () => {
  it("counts a known burst exactly once it is over, by status, route and time, and leaves a minute that is still open alone", async () => {
    const w = await world();
    const now = { at: T0 + 30_000 };
    let log = "";
    for (let i = 0; i < 60; i++) log += line(T0 + 1000 + i * 100, "web.test", "/", 200, 4, 1000);
    for (let i = 0; i < 25; i++) log += line(T0 + 8000 + i * 100, "web.test", `/api/users/${100 + i}`, i < 5 ? 500 : 200, 40, 300);
    for (let i = 0; i < 10; i++) log += line(T0 + 12_000 + i * 100, "web.test", "/nope", 404, 2, 50);
    for (let i = 0; i < 5; i++) log += line(T0 + 14_000 + i * 100, "web.test", "/old", 301, 1, 0);
    log += line(T0 + 15_000, "other.test", "/", 200); // a name that is not an app
    writeFileSync(w.file, log);
    const f = follower(w, now);
    await f.tick();
    expect(await t.db.select().from(requestMetric)).toHaveLength(0); // the minute is not over

    now.at = T0 + MIN + GRACE_MS + 1000;
    await f.tick();
    const m = await production(w, "1h", now.at);
    expect(m.totals).toMatchObject({ requests: 100, status2xx: 80, status3xx: 5, status4xx: 10, status5xx: 5, bytesOut: 60_000 + 7500 + 500, errorRate: 0.05 });
    expect(m.points).toHaveLength(1);
    expect(m.points[0]!.time).toBe(new Date(T0).toISOString());
    expect(m.routes.map((r) => [r.route, r.requests, r.status5xx])).toEqual([["/", 60, 0], ["/api/users/:id", 25, 5], ["/nope", 10, 0], ["/old", 5, 0]]);
    expect(m.routes[1]!.p50Ms).toBeGreaterThan(35);
    expect(m.routes[1]!.p50Ms).toBeLessThan(46);
    expect(m.routes[0]!.p95Ms).toBeLessThan(5);

    await f.tick(); // nothing new: nothing changes
    expect((await production(w, "1h", now.at)).totals.requests).toBe(100);
    await f.stop();
  });

  it("keeps production, previews and the others apart", async () => {
    const w = await world();
    const now = { at: T0 + 2 * MIN };
    writeFileSync(w.file, line(T0 + 1000, "web.test", "/") + line(T0 + 2000, "web.test", "/") + line(T0 + 3000, "preview.test", "/x", 500));
    const f = follower(w, now);
    await f.tick();
    const get = (env: "production" | "preview" | "all" | { environmentId: string }) => appMetrics(t.db, w.s.app.id, env, "1h", new Date(now.at)).then((m) => m.totals.requests);
    expect([await get("production"), await get("preview"), await get("all"), await get({ environmentId: w.preview.id })]).toEqual([2, 1, 3, 1]);
    await f.stop();
  });

  it("does not count a line twice across a restart, even in the middle of a minute", async () => {
    const w = await world();
    const now = { at: T0 + 20_000 };
    writeFileSync(w.file, line(T0 - 30_000, "web.test", "/before") + line(T0 + 1000, "web.test", "/a") + line(T0 + 2000, "web.test", "/a"));
    let f = follower(w, now);
    await f.tick(); // the minute before is closed and written; this minute is open and held in memory
    expect(await t.db.select().from(requestMetric)).toHaveLength(1);
    await f.stop();
    // the server restarts, and more is written, some of it for the same minute
    appendFileSync(w.file, line(T0 + 25_000, "web.test", "/a") + line(T0 + 30_000, "web.test", "/b"));
    f = follower(w, now);
    now.at = T0 + 2 * MIN;
    await f.tick();
    const m = await production(w, "1h", now.at);
    expect(m.totals.requests).toBe(5);
    expect(m.routes.map((r) => [r.route, r.requests])).toEqual([["/a", 3], ["/b", 1], ["/before", 1]]);
    await f.stop();
    // and once more, from the stored position
    f = follower(w, now);
    now.at = T0 + 3 * MIN;
    await f.tick();
    expect((await production(w, "1h", now.at)).totals.requests).toBe(5);
    await f.stop();
  });

  it("follows the log across Caddy rotating it, without losing the end of the old file or counting a line twice", async () => {
    const w = await world();
    const now = { at: T0 + 20_000 };
    writeFileSync(w.file, line(T0 + 1000, "web.test", "/") + line(T0 + 2000, "web.test", "/"));
    const f = follower(w, now);
    await f.tick();
    appendFileSync(w.file, line(T0 + 3000, "web.test", "/")); // written just before the rotation
    renameSync(w.file, join(w.file, "..", "access-2026-12-04T10-00-04.000.log"));
    writeFileSync(w.file, line(T0 + 5000, "web.test", "/") + line(T0 + 70_000, "web.test", "/"));
    now.at = T0 + 3 * MIN;
    await f.tick();
    await f.tick();
    expect((await production(w, "1h", now.at)).totals.requests).toBe(5);
    const points = (await production(w, "1h", now.at)).points;
    expect(points.map((p) => p.requests)).toEqual([4, 1]); // the minute that was split in two by the rotation is one point again
    await f.stop();
  });

  it("collapses a flood of different paths into `other`, and drops lines of an app that is gone", async () => {
    const w = await world();
    const now = { at: T0 + 2 * MIN };
    let log = "";
    for (let i = 0; i < MAX_ROUTES_PER_MINUTE + 50; i++) log += line(T0 + 1000 + i, "web.test", `/p${i}`);
    writeFileSync(w.file, log);
    const gone: HostResolver = async (host, n) => (host === "gone.test" ? { appId: w.s.app.id, environmentId: newId(idPrefixes.environment) } : w.resolve(host, n));
    appendFileSync(w.file, line(T0 + 2000, "gone.test", "/x"));
    const f = startMetricsScheduler({ db: t.db, clock: () => new Date(now.at), file: w.file, resolve: gone, holder: "test", manual: true });
    await f.tick();
    const m = await production(w, "1h", now.at);
    expect(m.totals.requests).toBe(MAX_ROUTES_PER_MINUTE + 50);
    expect(m.routes.find((r) => r.route === "other")!.requests).toBe(50);
    expect(await t.db.select().from(requestMetric)).toHaveLength(MAX_ROUTES_PER_MINUTE + 1);
    await f.stop();
  });

  it("only one process counts at a time", async () => {
    const w = await world();
    const now = { at: T0 + 2 * MIN };
    writeFileSync(w.file, line(T0 + 1000, "web.test", "/"));
    const a = follower(w, now);
    const b = startMetricsScheduler({ db: t.db, clock: () => new Date(now.at), file: w.file, resolve: w.resolve, holder: "other", manual: true });
    await a.tick();
    await b.tick();
    expect((await production(w, "1h", now.at)).totals.requests).toBe(1);
    expect(await t.db.select().from(requestLogCursor)).toHaveLength(1);
    await a.stop();
    await b.stop();
  });
});

describe("keeping and reading", () => {
  const seed = async (w: W, hourStart: number, perMinute: number, minutes: number) => {
    const rows = Array.from({ length: minutes }, (_, m) => ({ appId: w.s.app.id, environmentId: w.s.env.id, at: new Date(hourStart + m * MIN), route: "/", statusClass: 2, requests: perMinute, bytes: perMinute * 10, hist: { "40": perMinute } }));
    await t.db.insert(requestMetric).values(rows);
  };

  it("keeps 7 days of minutes and 30 days of hours: what is pruned from the minutes is still in the hours", async () => {
    const w = await world();
    const now = new Date(Date.UTC(2026, 11, 4, 12, 30));
    const old = Date.UTC(2026, 11, 4 - 8, 12);
    const recent = Date.UTC(2026, 11, 4 - 2, 12);
    await seed(w, old, 3, 5);
    await seed(w, recent, 2, 5);
    await rollUp(t.db, new Date(old));
    await t.db.insert(requestMetricHourly).values({ appId: w.s.app.id, environmentId: w.s.env.id, hour: new Date(Date.UTC(2026, 11, 4 - 31, 12)), route: "/", statusClass: 2, requests: 1, bytes: 1, hist: { "1": 1 } });
    await prune(t.db, now);
    expect((await t.db.select().from(requestMetric)).map((r) => r.at.getTime()).sort()).toEqual(Array.from({ length: 5 }, (_, m) => recent + m * MIN));
    expect((await t.db.select().from(requestMetricHourly)).map((r) => [r.hour.getTime(), r.requests])).toEqual(expect.arrayContaining([[old, 15], [recent, 10]]));
    expect(await t.db.select().from(requestMetricHourly)).toHaveLength(2); // the 31-day-old hour is gone
    const month = await production(w, "30d", now.getTime());
    expect(month.totals.requests).toBe(25);
    expect(month.stepSeconds).toBe(21600);
    const week = await production(w, "7d", now.getTime());
    expect(week.totals.requests).toBe(10);
    expect(week.points).toHaveLength(1);
  });

  it("makes the same hourly rows when run again, and reads a day by the hour", async () => {
    const w = await world();
    const now = new Date(T0 + 5 * HOUR + 10 * MIN);
    await seed(w, T0 + HOUR, 4, 3);
    await seed(w, T0 + 3 * HOUR, 1, 2);
    await rollUp(t.db, new Date(T0));
    await rollUp(t.db, new Date(T0));
    expect((await t.db.select().from(requestMetricHourly)).map((r) => r.requests).sort((a, b) => a - b)).toEqual([2, 12]);
    const day = await production(w, "24h", now.getTime());
    expect(day.points.map((p) => [p.time, p.requests])).toEqual([[new Date(T0 + HOUR).toISOString(), 12], [new Date(T0 + 3 * HOUR).toISOString(), 2]]);
    expect((await production(w, "6h", now.getTime())).points).toHaveLength(5); // by the minute
  });

  it("keeps an hour's busiest routes for an app and environment, and counts the rest as `other`", async () => {
    const w = await world();
    // More routes in the hour than it keeps, spread over its minutes so that no minute is past its own limit: route i has i + 1 requests.
    const n = MAX_ROUTES_PER_HOUR + 20;
    await t.db.insert(requestMetric).values(Array.from({ length: n }, (_, i) => ({ appId: w.s.app.id, environmentId: w.s.env.id, at: new Date(T0 + (i % 60) * MIN), route: `/p${i}`, statusClass: 2, requests: i + 1, bytes: 10, hist: { "40": i + 1 } })));
    await rollUp(t.db, new Date(T0));
    const hourly = await t.db.select().from(requestMetricHourly);
    expect(hourly).toHaveLength(MAX_ROUTES_PER_HOUR + 1);
    expect(hourly.find((r) => r.route === "other")).toMatchObject({ requests: 210, bytes: 200, hist: { "40": 210 } }); // the 20 quietest: 1 + 2 + ... + 20
    expect(hourly.some((r) => r.route === "/p19")).toBe(false);
    expect(hourly.some((r) => r.route === "/p20")).toBe(true);
    expect(hourly.reduce((s, r) => s + r.requests, 0)).toBe((n * (n + 1)) / 2);
  });

  it("says nothing for an app with no requests, and goes with the app when it is deleted", async () => {
    const w = await world();
    const none = await production(w, "1h", T0);
    expect(none).toMatchObject({ points: [], routes: [], totals: { requests: 0, errorRate: 0, p95Ms: null } });
    await seed(w, T0, 1, 2);
    await rollUp(t.db, new Date(T0));
    await t.db.delete(environment).where(eq(environment.id, w.s.env.id));
    expect(await t.db.select().from(requestMetric)).toHaveLength(0);
    expect(await t.db.select().from(requestMetricHourly)).toHaveLength(0);
  });
});

describe("the routes", () => {
  const params = (w: W) => ({ project: w.s.project.slug, app: w.s.app.slug });
  const json = (res: { json: () => unknown }) => res.json() as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const asMember = async (w: W, role: "viewer" | "developer") => {
    const p = await t.signedIn({ organisationId: w.owner.organisationId, isOwner: false });
    await t.db.insert(projectMember).values({ organisationId: w.owner.organisationId, projectId: w.s.project.id, userId: p.userId, role });
    return p;
  };
  const seedNow = async (w: W) => {
    const at = new Date(Math.floor(Date.now() / MIN) * MIN - 5 * MIN);
    await t.db.insert(requestMetric).values([
      { appId: w.s.app.id, environmentId: w.s.env.id, at, route: "/", statusClass: 2, requests: 10, bytes: 100, hist: { "40": 10 } },
      { appId: w.s.app.id, environmentId: w.s.env.id, at, route: "/", statusClass: 5, requests: 2, bytes: 20, hist: { "50": 2 } },
      { appId: w.s.app.id, environmentId: w.preview.id, at, route: "/p", statusClass: 2, requests: 7, bytes: 70, hist: { "40": 7 } },
    ]);
  };

  it("answers production by default, and preview, all or an environment when asked", async () => {
    const w = await world();
    await seedNow(w);
    const get = async (query: Record<string, string>) => json(await t.call(routes.metricsApp, { as: w.owner, params: params(w), query: query as never }));
    const prod = await get({});
    expect(prod).toMatchObject({ environment: "production", range: "1h", stepSeconds: 60, totals: { requests: 12, status2xx: 10, status5xx: 2 } });
    expect(prod.routes).toHaveLength(1);
    expect((await get({ environment: "preview" })).totals.requests).toBe(7);
    expect((await get({ environment: "all" })).totals.requests).toBe(19);
    expect((await get({ environment: w.preview.id })).totals.requests).toBe(7);
    expect((await t.call(routes.metricsApp, { as: w.owner, params: params(w), query: { environment: newId(idPrefixes.environment) } as never })).statusCode).toBe(404);
    expect((await t.call(routes.metricsApp, { as: w.owner, params: params(w), query: { range: "90d" } as never })).statusCode).toBe(400);
  });

  it("is for the project's members, and for the token that can reach the project", async () => {
    const w = await world();
    await seedNow(w);
    expect((await t.call(routes.metricsApp, { as: await asMember(w, "viewer"), params: params(w) })).statusCode).toBe(200);
    expect((await t.call(routes.metricsApp, { as: await t.signedIn({ organisationId: w.owner.organisationId, isOwner: false }), params: params(w) })).statusCode).toBe(404);
    expect((await t.call(routes.metricsApp, { params: params(w) })).statusCode).toBe(401);
    const tok = await t.tokenFor(w.owner, { scopes: ["deploy"], projectIds: [w.s.project.id] });
    expect((await t.call(routes.metricsApp, { as: tok, params: params(w) })).statusCode).toBe(200);
  });

  it("gives the overview of the projects the caller can see, busiest first, with each project's own requests over time", async () => {
    const w = await world();
    await seedNow(w);
    const other = await seedDeployable(t.db, w.owner.organisationId, { projectSlug: "other", appSlug: "api" });
    const at = new Date(Math.floor(Date.now() / MIN) * MIN - 3 * MIN);
    await t.db.insert(requestMetric).values({ appId: other.app.id, environmentId: other.env.id, at, route: "/", statusClass: 2, requests: 50, bytes: 5, hist: { "30": 50 } });
    const res = json(await t.call(routes.metricsOverview, { as: w.owner }));
    expect(res.totals.requests).toBe(62);
    expect(res.projects.map((p: { projectSlug: string; totals: { requests: number } }) => [p.projectSlug, p.totals.requests])).toEqual([["other", 50], ["proj", 12]]);
    expect(res.projects[0].points).toEqual([{ time: at.toISOString(), requests: 50, status5xx: 0 }]);
    expect(res.points).toHaveLength(2);
    // The one query is folded two ways: by step and by project; both add up to the same requests and 5xx.
    const sumOf = (xs: { requests: number; status5xx: number }[]) => [xs.reduce((n, x) => n + x.requests, 0), xs.reduce((n, x) => n + x.status5xx, 0)];
    expect(sumOf(res.points)).toEqual([res.totals.requests, res.totals.status5xx]);
    expect(sumOf(res.projects.map((p: { totals: { requests: number; status5xx: number } }) => p.totals))).toEqual([res.totals.requests, res.totals.status5xx]);
    // a viewer of one project sees that one only
    const viewer = await asMember(w, "viewer");
    const mine = json(await t.call(routes.metricsOverview, { as: viewer }));
    expect(mine.projects.map((p: { projectSlug: string }) => p.projectSlug)).toEqual(["proj"]);
    expect(mine.totals.requests).toBe(12);
    expect(json(await t.call(routes.metricsOverview, { as: viewer, query: { environment: "preview" } as never })).totals.requests).toBe(7);
    expect((await t.call(routes.metricsOverview, {})).statusCode).toBe(401);
    expect(json(await t.call(routes.metricsOverview, { as: await t.signedIn({ organisationId: w.owner.organisationId, isOwner: false }) }))).toMatchObject({ projects: [], totals: { requests: 0 } });
  });

  it("gives the uptime of every app with a live production version, and its outages, for the projects the caller can see", async () => {
    const w = await world();
    const other = await seedDeployable(t.db, w.owner.organisationId, { projectSlug: "other", appSlug: "api" });
    await seedDeployable(t.db, w.owner.organisationId, { projectSlug: "idle", appSlug: "idle" }); // nothing live: the monitor does not watch it, so it is not listed
    await seedDeployment(t.db, w.s, w.owner.userId, { status: "live" });
    await seedDeployment(t.db, other, w.owner.userId, { status: "live" });
    const DAY = 24 * HOUR;
    const now = Date.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    await t.db.update(app).set({ createdAt: new Date(now - 10 * DAY) }).where(eq(app.organisationId, w.owner.organisationId)); // the apps are older than the ranges asked for below, bar 30d
    const event = (s: Deployable, type: string, at: number, detail: Record<string, unknown>) =>
      t.db.insert(appEvent).values({ id: newId(idPrefixes.event), organisationId: w.owner.organisationId, projectId: s.project.id, appId: s.app.id, type, createdAt: new Date(at), detail });
    // web: an outage of 3 hours that ended 2 hours ago and began with a restart, and one going on for 30 minutes
    await event(w.s, "app.down", now - 5 * HOUR, { restarted: true });
    await event(w.s, "app.recovered", now - 2 * HOUR, { downSince: iso(now - 5 * HOUR), downMs: 3 * HOUR });
    await event(w.s, "app.down", now - 30 * MIN, { restarted: false });
    await t.db.insert(appHealth).values({ appId: w.s.app.id, organisationId: w.owner.organisationId, failures: 3, downSince: new Date(now - 30 * MIN), checkedAt: new Date(now) });
    // api: an outage of an hour that ended 3 days ago, so it is in the last 7 days and not in the last 24 hours
    await event(other, "app.down", now - 3 * DAY - HOUR, {});
    await event(other, "app.recovered", now - 3 * DAY, { downSince: iso(now - 3 * DAY - HOUR), downMs: HOUR });

    const day = json(await t.call(routes.metricsUptime, { as: w.owner, query: { range: "24h" } as never }));
    expect(day.apps.map((a: { projectSlug: string; appSlug: string; incidents: number }) => [a.projectSlug, a.appSlug, a.incidents])).toEqual([["proj", "web", 2], ["other", "api", 0]]); // least uptime first
    const [web, api] = day.apps;
    expect(web.since).toBe(day.from);
    expect(web.downSince).toBe(iso(now - 30 * MIN));
    expect(web.downSeconds / 3600).toBeCloseTo(3.5, 1);
    expect(web.uptime).toBeCloseTo(1 - 3.5 / 24, 3);
    expect(api).toMatchObject({ uptime: 1, incidents: 0, downSeconds: 0, downSince: null });
    expect(day.incidents).toMatchObject([
      { projectSlug: "proj", appSlug: "web", startedAt: iso(now - 30 * MIN), endedAt: null, restarted: false },
      { projectSlug: "proj", appSlug: "web", startedAt: iso(now - 5 * HOUR), endedAt: iso(now - 2 * HOUR), seconds: 3 * 3600, restarted: true },
    ]);

    const week = json(await t.call(routes.metricsUptime, { as: w.owner, query: { range: "7d" } as never }));
    expect(week.incidents.map((i: { appSlug: string }) => i.appSlug)).toEqual(["web", "web", "api"]); // newest first
    expect(week.apps.find((a: { appSlug: string }) => a.appSlug === "api")).toMatchObject({ incidents: 1, downSeconds: 3600 });
    // the default range is 30 days, and an app younger than the range counts from when it was made
    const month = json(await t.call(routes.metricsUptime, { as: w.owner }));
    expect(month.range).toBe("30d");
    expect(month.apps.map((a: { since: string }) => a.since)).toEqual([iso(now - 10 * DAY), iso(now - 10 * DAY)]);

    // a viewer of one project sees that one only
    const mine = json(await t.call(routes.metricsUptime, { as: await asMember(w, "viewer"), query: { range: "7d" } as never }));
    expect(mine.apps.map((a: { appSlug: string }) => a.appSlug)).toEqual(["web"]);
    expect(mine.incidents).toHaveLength(2);
    expect(json(await t.call(routes.metricsUptime, { as: await t.signedIn({ organisationId: w.owner.organisationId, isOwner: false }) }))).toMatchObject({ apps: [], incidents: [] });
    expect((await t.call(routes.metricsUptime, {})).statusCode).toBe(401);
    expect((await t.call(routes.metricsUptime, { as: w.owner, query: { range: "90d" } as never })).statusCode).toBe(400);
  });

  it("reads from the library as the route does", async () => {
    const w = await world();
    const o = await overviewMetrics(t.db, [], "production", "1h", new Date());
    expect(o).toMatchObject({ projects: [], points: [] });
    expect(await t.db.select({ id: project.id }).from(project).where(eq(project.id, w.s.project.id))).toHaveLength(1);
  });
});
