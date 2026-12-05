import { beforeEach, describe, expect, it, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import type { LightMyRequestResponse } from "fastify";
import { insightsLimits } from "@onenomad/schema/entities/insights";
import { realExperienceScore } from "@onenomad/schema/insights/score";
import { routes } from "@onenomad/schema/routes/registry";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { app as appTable, environment, insightDaily, insightSample, projectMember } from "../src/db/schema.ts";
import { startInsightsScheduler } from "../src/insights/scheduler.ts";
import { prune, rollUp } from "../src/insights/store.ts";
import { seedDeployable, seedDeployment } from "./deploy-seed.ts";
import { withTestApp } from "./app.ts";

// Task 9.3: the intake (validated, rate limited, nothing about the visitor kept) and the daily 75th percentiles, on samples whose answers are worked out by hand.

const t = withTestApp();
const DAY = Date.UTC(2026, 11, 4);
const now = { at: DAY + 10 * 3_600_000 };
let env: Awaited<ReturnType<typeof world>>;
const original = process.env["CAMP_SERVER_DIAL"];
beforeEach(async () => { await t.reset(); env = await world(); });
afterEach(() => { t.deps.clock = () => new Date(); if (original === undefined) delete process.env["CAMP_SERVER_DIAL"]; else process.env["CAMP_SERVER_DIAL"] = original; });

async function world() {
  const owner = await t.signedInOwner();
  const s = await seedDeployable(t.db, owner.organisationId);
  const dep = await seedDeployment(t.db, s, owner.userId, { status: "live" });
  await t.db.update(appTable).set({ insightsEnabled: true }).where(eq(appTable.id, s.app.id));
  t.deps.clock = () => new Date(now.at);
  t.deps.resolveHost = async (host) => (host === "web.test" ? { appId: s.app.id, environmentId: s.env.id, deploymentId: dep.id } : null);
  return { owner, s, dep };
}

const post = (body: unknown, headers: Record<string, string> = {}, host = "web.test"): Promise<LightMyRequestResponse> =>
  t.app.inject({ method: "POST", url: "/_basecamp/insights/v", headers: { host, "content-type": "application/json", ...headers }, payload: typeof body === "string" ? body : JSON.stringify(body) });
const report = (over: Record<string, unknown> = {}) => ({ route: "/a", device: "desktop", lcp: 1000, ...over });

async function insights(query: Record<string, string> = {}) {
  const res = await t.call(routes.insightsApp, { as: env.owner, params: { project: env.s.project.slug, app: env.s.app.slug }, query: query as never });
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}

describe("the intake", () => {
  it("takes a valid report, answers 204, and keeps only the figures, the normalised route, the device, the deployment and the time", async () => {
    const res = await post({ ...report({ route: "/users/12345/orders?token=secret#x", cls: 0.02, inp: 80, fcp: 700, ttfb: 90 }) }, { "user-agent": "Mozilla/5.0 secret", cookie: "sid=abc", origin: "http://web.test", "x-forwarded-for": "203.0.113.9" });
    expect(res.statusCode).toBe(204);
    const [row] = await t.db.select().from(insightSample);
    expect(row).toMatchObject({ appId: env.s.app.id, environmentId: env.s.env.id, deploymentId: env.dep.id, route: "/users/:id/orders", device: "desktop", lcp: 1000, inp: 80, cls: 0.02, fcp: 700, ttfb: 90 });
    expect(Object.keys(row!).sort()).toEqual(["appId", "at", "cls", "deploymentId", "device", "environmentId", "fcp", "inp", "lcp", "route", "ttfb"]);
    expect(JSON.stringify(row)).not.toMatch(/secret|203\.0\.113|Mozilla|sid=/);
    expect(row!.at.getTime()).toBe(now.at);
  });

  it("takes the beacon as text/plain too", async () => {
    expect((await post(JSON.stringify(report()), { "content-type": "text/plain;charset=UTF-8" })).statusCode).toBe(204);
  });

  it("refuses a report that is not valid: out of bounds, wrong kind, no measurement, too long, not JSON", async () => {
    for (const bad of [report({ lcp: -5 }), report({ lcp: 900_000 }), report({ lcp: "fast" }), report({ device: "tablet" }), { route: "/", device: "mobile" }, report({ route: "/" + "a".repeat(250) }), "not json", "[1,2]"]) {
      const res = await post(typeof bad === "string" ? bad : bad);
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
      expect(res.json().code).toBe("validation_failed");
    }
    expect(await t.db.select().from(insightSample)).toHaveLength(0);
  });

  it("refuses a body over the limit", async () => {
    expect((await post(report({ route: "/" + "a".repeat(insightsLimits.maxBodyBytes) }))).statusCode).toBe(413);
  });

  it("refuses a report that comes from a page on another site, and takes one from its own", async () => {
    expect((await post(report(), { origin: "https://evil.example" })).statusCode).toBe(403);
    expect((await post(report(), { origin: "null" })).statusCode).toBe(403);
    expect((await post(report(), { origin: "http://web.test" })).statusCode).toBe(204);
    expect(await t.db.select().from(insightSample)).toHaveLength(1);
  });

  it("is not there for a name that is not an app, nor for an app with the switch off", async () => {
    expect((await post(report(), {}, "nobody.test")).statusCode).toBe(404);
    await t.db.update(appTable).set({ insightsEnabled: false }).where(eq(appTable.id, env.s.app.id));
    expect((await post(report())).statusCode).toBe(404);
    expect((await t.app.inject({ method: "GET", url: "/_basecamp/insights/script.js", headers: { host: "web.test" } })).statusCode).toBe(404);
    expect(await t.db.select().from(insightSample)).toHaveLength(0);
  });

  it("serves the script when the switch is on: JavaScript, cached for an hour, with no cookie set", async () => {
    const res = await t.app.inject({ method: "GET", url: "/_basecamp/insights/script.js", headers: { host: "web.test:8080" } });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/javascript");
    expect(res.headers["cache-control"]).toBe("public, max-age=3600");
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(res.headers["strict-transport-security"]).toBeUndefined();
    expect(res.body.startsWith('window.__ndOn={"speed":1,"views":0};\n(function')).toBe(true);
  });

  it("limits each app to its own rate: past the limit the answer is 429 with a wait, and another app is not affected", async () => {
    for (let i = 0; i < insightsLimits.ratePerMinute; i++) {
      const res = await post(report());
      if (res.statusCode !== 204) throw new Error(`report ${i} was answered ${res.statusCode}`);
    }
    const over = await post(report());
    expect(over.statusCode).toBe(429);
    expect(over.json().code).toBe("rate_limited");
    expect(Number(over.headers["retry-after"] ?? over.json().detail?.retryAfterSeconds)).toBeGreaterThan(0);
    expect(await t.db.select().from(insightSample)).toHaveLength(insightsLimits.ratePerMinute);
    now.at += 61_000; // the next minute
    expect((await post(report())).statusCode).toBe(204);
  }, 60_000);

  it("keeps routes to the daily limit: the 101st distinct route counts as `other`", async () => {
    for (let i = 0; i < insightsLimits.maxRoutesPerDay + 5; i++) await post(report({ route: `/page-${i}` }));
    const routesSeen = new Set((await t.db.select().from(insightSample)).map((r) => r.route));
    expect(routesSeen.size).toBe(insightsLimits.maxRoutesPerDay + 1);
    expect(routesSeen.has("other")).toBe(true);
  });
});

describe("the daily 75th percentile and the score", () => {
  // Eight page views of /a on a desktop. Sorted, the 6th of 8 is the 75th percentile: LCP 2000, CLS 0.05, FCP 1000, TTFB 200; four of them measured INP and the 3rd of 4 is 300.
  const lcp = [2200, 1000, 1400, 5000, 1800, 1200, 2000, 1600];
  const cls = [0.3, 0, 0.01, 0.2, 0.02, 0.03, 0.04, 0.05];
  const fcp = [4000, 500, 600, 700, 800, 900, 1000, 1100];
  const ttfb = [900, 100, 120, 140, 160, 180, 200, 220];
  const inp = [400, 100, 150, 300];

  async function eight(extra: Record<string, unknown> = {}) {
    for (let i = 0; i < 8; i++) {
      const res = await post(report({ lcp: lcp[i], cls: cls[i], fcp: fcp[i], ttfb: ttfb[i], ...(i < 4 ? { inp: inp[i] } : {}), ...extra }));
      expect(res.statusCode).toBe(204);
    }
  }

  it("works out each vital's nearest-rank 75th percentile and the score of those, exactly", async () => {
    await eight();
    await rollUp(t.db, new Date(DAY));
    const [row] = await t.db.select().from(insightDaily);
    expect(row).toMatchObject({ appId: env.s.app.id, day: "2026-12-04", route: "/a", device: "desktop", deploymentId: env.dep.id, samples: 8, lcp: 2000, inp: 300, cls: 0.05, fcp: 1000, ttfb: 200 });
    // 92 for LCP, 76.67 for INP, 95 for CLS, 94.44 for FCP, 97.5 for TTFB: (30 * 92 + 25 * 76.67 + 25 * 95 + 10 * 94.44 + 10 * 97.5) / 100 = 89.7
    expect(row!.score).toBe(90);
    expect(row!.score).toBe(realExperienceScore({ lcp: 2000, inp: 300, cls: 0.05, fcp: 1000, ttfb: 200 }));
  });

  it("keeps the figures apart by device, route, environment and deployment, and rolling up again changes nothing", async () => {
    await eight();
    await post(report({ device: "mobile", lcp: 6000, ttfb: 2500 }));
    await post(report({ route: "/b", lcp: 900 }));
    await rollUp(t.db, new Date(DAY));
    await rollUp(t.db, new Date(DAY));
    const rows = await t.db.select().from(insightDaily);
    expect(rows.map((r) => `${r.route} ${r.device} ${r.samples}`).sort()).toEqual(["/a desktop 8", "/a mobile 1", "/b desktop 1"]);
  });

  it("is read back by day, by route, by device and by deployment, with the score and its rating", async () => {
    await eight();
    await post(report({ device: "mobile", lcp: 6000, ttfb: 2500, fcp: 3500, cls: 0.4 }));
    await post(report({ route: "/b", lcp: 900 }));
    await rollUp(t.db, new Date(DAY));
    const i = await insights({ range: "7d" });
    expect(i).toMatchObject({ enabled: true, range: "7d", from: "2026-11-28", to: "2026-12-04", environment: "production", device: "all", scriptTag: '<script defer src="/_basecamp/insights/script.js"></script>' });
    expect(i.days).toHaveLength(1);
    expect(i.days[0]).toMatchObject({ day: "2026-12-04", samples: 10 });
    expect(i.routes.map((r: { route: string }) => r.route)).toEqual(["/a", "/b"]);
    expect(i.routes[0]).toMatchObject({ route: "/a", samples: 9 });
    expect(i.devices.desktop).toMatchObject({ samples: 9, lcp: expect.any(Number) });
    expect(i.devices.mobile).toMatchObject({ samples: 1, lcp: 6000, ttfb: 2500, fcp: 3500, cls: 0.4, inp: null, rating: "poor" });
    expect(i.devices.mobile.score).toBeLessThan(50);
    expect(i.deployments).toHaveLength(1);
    expect(i.deployments[0]).toMatchObject({ deploymentId: env.dep.id, samples: 10 });
    const mobile = await insights({ device: "mobile" });
    expect(mobile.totals).toMatchObject({ samples: 1, lcp: 6000 });
    expect(mobile.routes).toHaveLength(1);
  });

  it("weights the days of a range by their page views", async () => {
    await post(report({ lcp: 1000 })); // day one: one view
    now.at += 86_400_000;
    for (let i = 0; i < 3; i++) await post(report({ lcp: 3000 })); // day two: three views
    await rollUp(t.db, new Date(DAY));
    const i = await insights({ range: "7d" });
    expect(i.days.map((d: { day: string; lcp: number }) => [d.day, d.lcp])).toEqual([["2026-12-04", 1000], ["2026-12-05", 3000]]);
    expect(i.totals.lcp).toBe(2500); // (1000 * 1 + 3000 * 3) / 4
    expect((await insights({ range: "1d" })).totals).toMatchObject({ samples: 3, lcp: 3000 });
  });

  it("does not count a preview's figures in production, and counts them with environment=preview or all", async () => {
    await eight();
    const [pre] = await t.db.insert(environment).values({ id: newId(idPrefixes.environment), organisationId: env.owner.organisationId, appId: env.s.app.id, kind: "preview", branch: "feat" }).returning();
    const web = t.deps.resolveHost!;
    t.deps.resolveHost = async (host, at) => (host === "preview.test" ? { appId: env.s.app.id, environmentId: pre!.id, deploymentId: env.dep.id } : web(host, at));
    await post(report({ lcp: 9000 }), {}, "preview.test");
    await rollUp(t.db, new Date(DAY));
    expect((await insights()).totals).toMatchObject({ samples: 8, lcp: 2000 });
    expect((await insights({ environment: "preview" })).totals).toMatchObject({ samples: 1, lcp: 9000 });
    expect((await insights({ environment: "all" })).totals.samples).toBe(9);
    expect((await insights({ environment: pre!.id })).totals.samples).toBe(1);
  });

  it("is empty, not an error, for an app with no reports, and says whether the switch is on", async () => {
    await t.db.update(appTable).set({ insightsEnabled: false }).where(eq(appTable.id, env.s.app.id));
    const i = await insights();
    expect(i).toMatchObject({ enabled: false, totals: { samples: 0, score: null, rating: null, lcp: null }, days: [], routes: [], deployments: [], devices: { mobile: null, desktop: null } });
  });

  it("is rolled up by the timer, once under its lease, and pruned: reports after 2 days, daily figures after 90", async () => {
    await eight();
    const s = startInsightsScheduler({ db: t.db, clock: () => new Date(now.at), holder: "test", manual: true });
    await s.tick();
    expect(await t.db.select().from(insightDaily)).toHaveLength(1);
    const old = new Date(now.at - 91 * 86_400_000);
    await t.db.insert(insightDaily).values({ appId: env.s.app.id, environmentId: env.s.env.id, day: old.toISOString().slice(0, 10), route: "/old", device: "desktop", deploymentId: "", samples: 1, lcp: 1, inp: null, cls: null, fcp: null, ttfb: null, score: 100 });
    await t.db.insert(insightSample).values({ appId: env.s.app.id, environmentId: env.s.env.id, deploymentId: "", at: new Date(now.at - 3 * 86_400_000), route: "/old", device: "desktop", lcp: 1, inp: null, cls: null, fcp: null, ttfb: null });
    await prune(t.db, new Date(now.at));
    expect((await t.db.select().from(insightDaily)).map((r) => r.route)).toEqual(["/a"]);
    expect(await t.db.select().from(insightSample)).toHaveLength(8);
    await s.stop();
  });
});

describe("the switch", () => {
  const set = (enabled: boolean, query: Record<string, string> = {}) => t.call(routes.insightsSet, { as: env.owner, params: { project: env.s.project.slug, app: env.s.app.slug }, body: { enabled }, query: query as never });

  it("says what to do when the server does not know its own address for the proxy, and changes nothing", async () => {
    delete process.env["CAMP_SERVER_DIAL"];
    await t.db.update(appTable).set({ insightsEnabled: false }).where(eq(appTable.id, env.s.app.id));
    const res = await set(true);
    expect(res.statusCode).toBe(409);
    expect(res.json().detail.reason).toBe("insights_unavailable");
    expect((await t.db.select().from(appTable))[0]!.insightsEnabled).toBe(false);
  });

  it("plans the change and does not make it, with ?dryRun=true", async () => {
    process.env["CAMP_SERVER_DIAL"] = "10.0.0.3:3000";
    await t.db.update(appTable).set({ insightsEnabled: false }).where(eq(appTable.id, env.s.app.id));
    const res = await set(true, { dryRun: "true" });
    expect(res.statusCode).toBe(200);
    expect(res.json().summary).toContain("Would turn Speed Insights on");
    expect((await t.db.select().from(appTable))[0]!.insightsEnabled).toBe(false);
  });
});

describe("the account overview", () => {
  const daily = (appId: string, environmentId: string, samples: number, lcp: number) =>
    t.db.insert(insightDaily).values({ appId, environmentId, day: "2026-12-04", route: "/", device: "desktop", deploymentId: "", samples, lcp, inp: null, cls: null, fcp: null, ttfb: null, score: realExperienceScore({ lcp }) });
  const overview = async (as: Parameters<typeof t.call>[1] extends infer O ? (O extends { as?: infer A } ? A : never) : never, query: Record<string, string> = {}) =>
    (await t.call(routes.insightsOverview, { as, query: query as never })).json();

  it("lists the projects the caller can see, busiest first, each with its apps; a viewer of one project sees that one", async () => {
    const other = await seedDeployable(t.db, env.owner.organisationId, { projectSlug: "other", appSlug: "api" });
    await t.db.update(appTable).set({ insightsEnabled: true }).where(eq(appTable.id, other.app.id));
    await daily(env.s.app.id, env.s.env.id, 4, 1000);
    await daily(other.app.id, other.env.id, 10, 3000);
    const all = await overview(env.owner);
    expect(all).toMatchObject({ range: "7d", environment: "production", device: "all", enabledApps: 2, totals: { samples: 14 } });
    expect(all.projects.map((p: { projectSlug: string; samples: number; lcp: number }) => [p.projectSlug, p.samples, p.lcp])).toEqual([["other", 10, 3000], [env.s.project.slug, 4, 1000]]);
    expect(all.projects[0].apps).toMatchObject([{ appSlug: "api", samples: 10, lcp: 3000 }]);
    expect((await overview(env.owner, { device: "mobile" })).projects).toEqual([]);

    const viewer = await t.signedIn({ organisationId: env.owner.organisationId, isOwner: false });
    await t.db.insert(projectMember).values({ organisationId: env.owner.organisationId, projectId: env.s.project.id, userId: viewer.userId, role: "viewer" });
    const mine = await overview(viewer);
    expect(mine.projects.map((p: { projectSlug: string }) => p.projectSlug)).toEqual([env.s.project.slug]);
    expect(mine).toMatchObject({ enabledApps: 1, totals: { samples: 4 } });
    expect((await t.call(routes.insightsOverview, {})).statusCode).toBe(401);
    expect(await overview(await t.signedIn({ organisationId: env.owner.organisationId, isOwner: false }))).toMatchObject({ projects: [], totals: { samples: 0 }, enabledApps: 0 });
  });
});
