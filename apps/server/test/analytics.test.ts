import { beforeEach, describe, expect, it, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import type { LightMyRequestResponse } from "fastify";
import { analyticsLimits } from "@onenomad/schema/entities/analytics";
import { routes } from "@onenomad/schema/routes/registry";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { analyticsDaily, analyticsSalt, analyticsTotal, analyticsView, app as appTable, environment } from "../src/db/schema.ts";
import { parseAgent } from "../src/analytics/agent.ts";
import { forgetSalt, prune, rollUp, saltFor, visitorHash } from "../src/analytics/store.ts";
import { startInsightsScheduler } from "../src/insights/scheduler.ts";
import { seedDeployable, seedDeployment } from "./deploy-seed.ts";
import { withTestApp } from "./app.ts";

// Task 10.6: the visitor hash (one visitor once a day), the intake (switch, limits, nothing of the visitor kept), the rollups and the figures read back.

const t = withTestApp();
const DAY = Date.UTC(2026, 11, 4);
const HOUR = 3_600_000;
const now = { at: DAY + 10 * HOUR };
let env: Awaited<ReturnType<typeof world>>;
const original = process.env["CAMP_SERVER_DIAL"];
const CHROME_WIN = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const SAFARI_IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const FIREFOX_LINUX = "Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0";

beforeEach(async () => { await t.reset(); forgetSalt(); now.at = DAY + 10 * HOUR; env = await world(); });
afterEach(() => { t.deps.clock = () => new Date(); delete t.deps.country; if (original === undefined) delete process.env["CAMP_SERVER_DIAL"]; else process.env["CAMP_SERVER_DIAL"] = original; });

async function world() {
  const owner = await t.signedInOwner();
  const s = await seedDeployable(t.db, owner.organisationId);
  const dep = await seedDeployment(t.db, s, owner.userId, { status: "live" });
  await t.db.update(appTable).set({ analyticsEnabled: true }).where(eq(appTable.id, s.app.id));
  t.deps.clock = () => new Date(now.at);
  t.deps.country = (ip) => (ip.startsWith("203.0.113.") ? "DE" : ip.startsWith("198.51.100.") ? "FR" : null);
  t.deps.resolveHost = async (host) => (host === "web.test" ? { appId: s.app.id, environmentId: s.env.id, deploymentId: dep.id } : null);
  return { owner, s, dep };
}

interface Visit { path?: string; referrer?: string; search?: string; ip?: string; ua?: string; host?: string; headers?: Record<string, string> }
const view = (v: Visit = {}): Promise<LightMyRequestResponse> => t.app.inject({
  method: "POST", url: "/_basecamp/analytics/v", remoteAddress: v.ip ?? "203.0.113.9",
  headers: { host: v.host ?? "web.test", "content-type": "application/json", "user-agent": v.ua ?? CHROME_WIN, ...v.headers },
  payload: JSON.stringify({ path: v.path ?? "/", ...(v.referrer ? { referrer: v.referrer } : {}), ...(v.search ? { search: v.search } : {}) }),
});
const ok = async (v?: Visit) => { const r = await view(v); expect(r.statusCode, r.body).toBe(204); };

async function analytics(query: Record<string, string> = {}) {
  const res = await t.call(routes.analyticsApp, { as: env.owner, params: { project: env.s.project.slug, app: env.s.app.slug }, query: query as never });
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}

describe("the visitor hash", () => {
  it("is the same for the same visitor all day and different on another day, another app, address or user agent", async () => {
    const monday = await saltFor(t.db, "2026-12-04");
    expect(await saltFor(t.db, "2026-12-04")).toBe(monday);
    forgetSalt();
    expect(await saltFor(t.db, "2026-12-04")).toBe(monday); // from the database after a restart
    const tuesday = await saltFor(t.db, "2026-12-05");
    expect(tuesday).not.toBe(monday);
    const h = (salt: string, app = "a", ip = "1.1.1.1", ua = "ua") => visitorHash(salt, app, ip, ua);
    expect(h(monday)).toBe(h(monday));
    expect(h(monday)).not.toBe(h(tuesday));
    expect(h(monday)).not.toBe(h(monday, "b"));
    expect(h(monday)).not.toBe(h(monday, "a", "1.1.1.2"));
    expect(h(monday)).not.toBe(h(monday, "a", "1.1.1.1", "other"));
    expect(h(monday)).toMatch(/^[0-9a-f]{32}$/);
  });

  it("counts the same visitor once a day and again on the next day", async () => {
    await ok({ path: "/a" });
    await ok({ path: "/b" });
    await ok({ path: "/c", ip: "203.0.113.77" }); // another visitor
    now.at += 24 * HOUR;
    await ok({ path: "/a" }); // the first visitor, a day later: a new hash
    const hashes = (await t.db.select().from(analyticsView)).map((v) => v.visitor);
    expect(new Set(hashes).size).toBe(3);
    expect(hashes[0]).toBe(hashes[1]);
    expect(hashes[0]).not.toBe(hashes[3]);
    await rollUp(t.db, new Date(DAY));
    const a = await analytics({ range: "7d" });
    expect(a.totals).toEqual({ visitors: 3, pageViews: 4, bounceRate: 0.6667 }); // 2 visitors on the 4th, 1 on the 5th; two of the three saw one page only
    expect(a.series).toEqual([
      { at: "2026-12-04", visitors: 2, pageViews: 3, bounceRate: 0.5 },
      { at: "2026-12-05", visitors: 1, pageViews: 1, bounceRate: 1 },
    ]);
  });
});

describe("the user agent", () => {
  it("is read for the device class, the browser and the system, and robots are told apart", () => {
    expect(parseAgent(CHROME_WIN)).toEqual({ bot: false, device: "desktop", browser: "Chrome", os: "Windows" });
    expect(parseAgent(SAFARI_IPHONE)).toEqual({ bot: false, device: "mobile", browser: "Safari", os: "iOS" });
    expect(parseAgent(FIREFOX_LINUX)).toEqual({ bot: false, device: "desktop", browser: "Firefox", os: "Linux" });
    expect(parseAgent("Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1").device).toBe("tablet");
    expect(parseAgent("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36")).toMatchObject({ device: "mobile", os: "Android", browser: "Chrome" });
    expect(parseAgent(CHROME_WIN.replace("Chrome/", "Edg/"))).toMatchObject({ browser: "Edge" });
    for (const bot of ["Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", "curl/8.4.0", CHROME_WIN.replace("Chrome/", "HeadlessChrome/"), "", "python-requests/2.31", "Mozilla/5.0 (compatible; UptimeRobot/2.0)"]) {
      expect(parseAgent(bot).bot, bot).toBe(true);
    }
  });
});

describe("the intake", () => {
  it("keeps the path without the query, the referrer's host, the UTM values, the country, the device, the browser and the system, and nothing of the visitor", async () => {
    await ok({
      path: "/blog/hello/?token=secret#top", referrer: "https://www.Google.com/search?q=my+private+query", search: "?utm_source=Newsletter&utm_medium=email&utm_campaign=Launch&utm_term=x&session=abc",
      ip: "203.0.113.9", ua: SAFARI_IPHONE, headers: { cookie: "sid=abc", origin: "http://web.test" },
    });
    const [row] = await t.db.select().from(analyticsView);
    expect(row).toMatchObject({
      appId: env.s.app.id, environmentId: env.s.env.id, path: "/blog/hello", referrer: "google.com", utmSource: "newsletter", utmMedium: "email", utmCampaign: "launch",
      country: "DE", device: "mobile", browser: "Safari", os: "iOS",
    });
    expect(row!.at.getTime()).toBe(now.at);
    expect(Object.keys(row!).sort()).toEqual(["appId", "at", "browser", "country", "device", "environmentId", "os", "path", "referrer", "utmCampaign", "utmMedium", "utmSource", "visitor"]);
  });

  it("leaves no address, no user agent and no cookie in any analytics table, even after the rollups", async () => {
    await ok({ ip: "203.0.113.9", ua: `${CHROME_WIN} UNIQUE-AGENT-MARK`.replace("Chrome/130.0.0.0", "Chrome/130.0.0.0"), path: "/x?secret=1", search: "?secret=1&utm_source=a", headers: { cookie: "sid=abc", "x-forwarded-for": "198.51.100.200" } });
    await ok({ ip: "198.51.100.200", ua: SAFARI_IPHONE });
    await rollUp(t.db, new Date(DAY));
    const dump = JSON.stringify([await t.db.select().from(analyticsView), await t.db.select().from(analyticsDaily), await t.db.select().from(analyticsTotal), await t.db.select().from(analyticsSalt)]);
    for (const secret of ["203.0.113.9", "198.51.100.200", "UNIQUE-AGENT-MARK", "Mozilla", "Windows NT", "iPhone OS", "sid=abc", "secret"]) expect(dump, secret).not.toContain(secret);
  });

  it("answers a page on another site with 403, an unknown name or a switch that is off with 404, and a robot with 204 without counting it", async () => {
    expect((await view({ headers: { origin: "https://evil.example" } })).statusCode).toBe(403);
    expect((await view({ headers: { origin: "null" } })).statusCode).toBe(403);
    expect((await view({ host: "nobody.test" })).statusCode).toBe(404);
    expect((await view({ ua: "Googlebot/2.1" })).statusCode).toBe(204);
    expect((await view({ ua: CHROME_WIN.replace("Chrome/", "HeadlessChrome/") })).statusCode).toBe(204);
    expect(await t.db.select().from(analyticsView)).toHaveLength(0);
    await t.db.update(appTable).set({ analyticsEnabled: false, insightsEnabled: true }).where(eq(appTable.id, env.s.app.id));
    expect((await view()).statusCode).toBe(404); // Speed Insights on is not Web Analytics on
    expect(await t.db.select().from(analyticsView)).toHaveLength(0);
  });

  it("refuses what is not valid or too big, and takes the beacon as text/plain", async () => {
    const post = (payload: string, type = "application/json") => t.app.inject({ method: "POST", url: "/_basecamp/analytics/v", remoteAddress: "203.0.113.9", headers: { host: "web.test", "content-type": type, "user-agent": CHROME_WIN }, payload });
    expect((await post("not json")).statusCode).toBe(400);
    expect((await post(JSON.stringify({ path: "" }))).statusCode).toBe(400);
    expect((await post(JSON.stringify({ path: "/" + "a".repeat(300) }))).statusCode).toBe(400);
    expect((await post(JSON.stringify({ path: "/", search: "?" + "a".repeat(600) }))).statusCode).toBe(400);
    expect((await post(JSON.stringify({ path: "/", referrer: "x".repeat(analyticsLimits.maxBodyBytes) }))).statusCode).toBe(413);
    expect((await post(JSON.stringify({ path: "/p" }), "text/plain;charset=UTF-8")).statusCode).toBe(204);
    expect(await t.db.select().from(analyticsView)).toHaveLength(1);
  });

  it("limits one address: past the limit the answer is 429 with a wait, another address is not affected, and the next minute starts again", async () => {
    for (let i = 0; i < analyticsLimits.ratePerIpPerMinute; i++) await ok({ ip: "198.51.100.5", path: `/p${i % 5}` });
    const over = await view({ ip: "198.51.100.5" });
    expect(over.statusCode).toBe(429);
    expect(over.json().code).toBe("rate_limited");
    await ok({ ip: "198.51.100.6" });
    expect(await t.db.select().from(analyticsView)).toHaveLength(analyticsLimits.ratePerIpPerMinute + 1);
    now.at += 61_000;
    await ok({ ip: "198.51.100.5" });
  });

  it("keeps the distinct paths, referrers and UTM values of a day to a limit: the rest count as `other`", async () => {
    for (let i = 0; i < analyticsLimits.maxPathsPerDay + 3; i++) await ok({ path: `/page-${i}`, referrer: `https://r${i}.example/`, search: `?utm_campaign=c${i}`, ip: `198.51.100.${(i % 200) + 10}`, headers: { "x-n": String(i) } });
    const rows = await t.db.select().from(analyticsView);
    expect(new Set(rows.map((r) => r.path)).size).toBe(analyticsLimits.maxPathsPerDay + 1);
    expect(rows.some((r) => r.path === "other")).toBe(true);
    expect(new Set(rows.map((r) => r.referrer)).size).toBe(analyticsLimits.maxReferrersPerDay + 1);
    expect(new Set(rows.map((r) => r.utmCampaign)).size).toBe(analyticsLimits.maxUtmPerDay + 1);
  }, 60_000);

  it("keeps the distinct mixes of path, referrer and UTM values of a day to a limit: past it a view keeps its path and loses where it came from", async () => {
    // 50 paths and 41 referrers, every one allowed by its own cap: only the mix is new each time.
    const max = analyticsLimits.maxCombinationsPerDay;
    for (let i = 0; i < max + 50; i++) await ok({ path: `/p${i % 50}`, referrer: `https://r${Math.floor(i / 50)}.example/`, ip: `198.51.100.${(i % 200) + 10}` });
    await ok({ path: "/p0", referrer: "https://r0.example/", ip: "198.51.100.10" }); // a mix already seen is still kept whole
    const rows = await t.db.select().from(analyticsView);
    expect(new Set(rows.filter((r) => r.referrer !== "").map((r) => `${r.path} ${r.referrer}`)).size).toBe(max);
    expect(rows.filter((r) => r.referrer === "").map((r) => r.path).sort()).toEqual(Array.from({ length: 50 }, (_, i) => `/p${i}`).sort());
    expect(rows.at(-1)).toMatchObject({ path: "/p0", referrer: "r0.example" });
    await rollUp(t.db, new Date(DAY));
    expect(await t.db.select().from(analyticsDaily)).toHaveLength(max + 50);
  }, 60_000);

  it("takes a link inside the app as no referrer, and a path without a leading slash or with a trailing one as the plain path", async () => {
    await ok({ path: "/docs/", referrer: "https://web.test/" });
    await ok({ path: "docs", referrer: "https://www.web.test/home", ip: "203.0.113.10" });
    await ok({ path: "/", referrer: "android-app://com.google.android.gm", ip: "203.0.113.11" });
    expect((await t.db.select().from(analyticsView)).map((v) => `${v.path}|${v.referrer}`)).toEqual(["/docs|", "/docs|", "/|"]);
  });

  it("serves the script with a line that says which of its two jobs the app has on", async () => {
    const get = () => t.app.inject({ method: "GET", url: "/_basecamp/insights/script.js", headers: { host: "web.test" } });
    const both = await get();
    expect(both.statusCode).toBe(200);
    expect(both.body.startsWith('window.__ndOn={"speed":0,"views":1};\n(function')).toBe(true);
    expect(both.body).toContain("/_basecamp/analytics/v");
    await t.db.update(appTable).set({ insightsEnabled: true }).where(eq(appTable.id, env.s.app.id));
    expect((await get()).body.startsWith('window.__ndOn={"speed":1,"views":1};')).toBe(true);
    await t.db.update(appTable).set({ analyticsEnabled: false, insightsEnabled: false }).where(eq(appTable.id, env.s.app.id));
    expect((await get()).statusCode).toBe(404);
  });
});

describe("the rollups", () => {
  async function traffic() {
    // The 4th, 10:00: A sees /a then /b (Google); B sees /a (bounce, Google, Germany); C sees /b (bounce, direct, France, Firefox on Linux). 11:00: D sees /a (mobile).
    await ok({ path: "/a", referrer: "https://google.com/", ip: "203.0.113.1" });
    await ok({ path: "/b", ip: "203.0.113.1" });
    await ok({ path: "/a", referrer: "https://google.com/", ip: "203.0.113.2" });
    await ok({ path: "/b", ip: "198.51.100.3", ua: FIREFOX_LINUX });
    now.at += HOUR;
    await ok({ path: "/a", ip: "203.0.113.4", ua: SAFARI_IPHONE, search: "?utm_source=tw" });
  }

  it("works out the hourly and daily totals and the daily rows, and rolling up again changes nothing", async () => {
    await traffic();
    await rollUp(t.db, new Date(DAY));
    await rollUp(t.db, new Date(DAY));
    const totals = await t.db.select().from(analyticsTotal);
    expect(totals.map((r) => `${r.grain} ${r.at.toISOString()} ${r.views}/${r.visitors}/${r.bounces}`).sort()).toEqual([
      "day 2026-12-04T00:00:00.000Z 5/4/3", "hour 2026-12-04T10:00:00.000Z 4/3/2", "hour 2026-12-04T11:00:00.000Z 1/1/1",
    ]);
    const daily = await t.db.select().from(analyticsDaily);
    expect(daily.reduce((s, r) => s + r.views, 0)).toBe(5);
    expect(daily.find((r) => r.path === "/a" && r.referrer === "google.com")).toMatchObject({ views: 2, visitors: 2, bounces: 1, country: "DE", device: "desktop", browser: "Chrome", os: "Windows" });
  });

  it("is read back as visitors, page views and the bounce rate, by day and by hour, and in the top lists", async () => {
    await traffic();
    await rollUp(t.db, new Date(DAY));
    const a = await analytics({ range: "1d", limit: "3" });
    expect(a).toMatchObject({ enabled: true, granularity: "hour", from: "2026-12-04", to: "2026-12-04", environment: "production", totals: { visitors: 4, pageViews: 5, bounceRate: 0.75 } });
    expect(a.series).toEqual([{ at: "2026-12-04T10:00Z", visitors: 3, pageViews: 4, bounceRate: 0.6667 }, { at: "2026-12-04T11:00Z", visitors: 1, pageViews: 1, bounceRate: 1 }]);
    const names = (l: { value: string | null }[]) => l.map((x) => x.value);
    expect(a.pages[0]).toEqual({ value: "/a", visitors: 3, pageViews: 3, bounceRate: 0.6667 });
    expect(names(a.pages)).toEqual(["/a", "/b"]);
    expect(a.pages[1]).toMatchObject({ value: "/b", visitors: 2, pageViews: 2, bounceRate: 0.5 });
    expect(a.referrers.map((x: { value: string | null; visitors: number }) => [x.value, x.visitors])).toEqual([[null, 3], ["google.com", 2]]);
    expect(names(a.countries)).toEqual(["DE", "FR"]);
    expect(a.countries[0].visitors).toBe(3);
    expect(names(a.devices)).toEqual(["desktop", "mobile"]);
    expect(names(a.browsers)).toEqual(["Chrome", "Firefox", "Safari"]);
    expect(names(a.systems)[0]).toBe("Windows");
    expect(names(a.systems).sort()).toEqual(["Linux", "Windows", "iOS"]);
    expect(names(a.utmSources)).toEqual(["tw"]);
    expect(a.utmMediums).toEqual([]);
    const days = await analytics({ range: "7d" });
    expect(days.granularity).toBe("day");
    expect(days.series).toEqual([{ at: "2026-12-04", visitors: 4, pageViews: 5, bounceRate: 0.75 }]);
  });

  it("filters everything by a value from any of the lists, and `referrer=` means direct", async () => {
    await traffic();
    await rollUp(t.db, new Date(DAY));
    const de = await analytics({ country: "DE" });
    expect(de.totals).toEqual({ visitors: 3, pageViews: 4, bounceRate: 0.6667 });
    expect(de.pages.map((p: { value: string }) => p.value)).toEqual(["/a", "/b"]);
    expect(de.countries.map((p: { value: string }) => p.value)).toEqual(["DE"]);
    const direct = await analytics({ referrer: "" });
    expect(direct.totals.pageViews).toBe(3);
    expect((await analytics({ page: "/a", device: "mobile" })).totals).toEqual({ visitors: 1, pageViews: 1, bounceRate: 1 });
    expect((await analytics({ browser: "Firefox", os: "Windows" })).totals).toEqual({ visitors: 0, pageViews: 0, bounceRate: null });
    expect((await analytics({ utmSource: "tw" })).pages).toEqual([{ value: "/a", visitors: 1, pageViews: 1, bounceRate: 1 }]);
  });

  it("does not count a preview's views in production, and counts them with environment=preview or all", async () => {
    await traffic();
    const [pre] = await t.db.insert(environment).values({ id: newId(idPrefixes.environment), organisationId: env.owner.organisationId, appId: env.s.app.id, kind: "preview", branch: "feat" }).returning();
    const web = t.deps.resolveHost!;
    t.deps.resolveHost = async (host, at) => (host === "preview.test" ? { appId: env.s.app.id, environmentId: pre!.id, deploymentId: env.dep.id } : web(host, at));
    await ok({ host: "preview.test", ip: "203.0.113.50" });
    await rollUp(t.db, new Date(DAY));
    expect((await analytics()).totals.pageViews).toBe(5);
    expect((await analytics({ environment: "preview" })).totals.pageViews).toBe(1);
    expect((await analytics({ environment: "all" })).totals.pageViews).toBe(6);
    expect((await analytics({ environment: pre!.id })).totals.pageViews).toBe(1);
  });

  it("is empty, not an error, for an app with no views, and says whether the switch is on", async () => {
    expect(await analytics()).toMatchObject({ enabled: true, totals: { visitors: 0, pageViews: 0, bounceRate: null }, series: [], pages: [], countries: [] });
    await t.db.update(appTable).set({ analyticsEnabled: false }).where(eq(appTable.id, env.s.app.id));
    expect((await analytics()).enabled).toBe(false);
  });

  it("is rolled up by the scheduler's round, the views and salts are removed when they are old, and the figures are kept", async () => {
    await traffic();
    await saltFor(t.db, "2026-12-03");
    const sched = startInsightsScheduler({ db: t.db, clock: () => new Date(now.at), holder: "test", manual: true });
    await sched.tick();
    await sched.stop();
    expect(await t.db.select().from(analyticsTotal)).toHaveLength(3);
    expect((await t.db.select().from(analyticsSalt)).map((s) => s.day)).toEqual(["2026-12-04"]); // the 3rd's salt is gone; today's stays
    await prune(t.db, new Date(DAY + 3 * 24 * HOUR));
    expect(await t.db.select().from(analyticsView)).toHaveLength(0); // raw views kept 2 days
    const before = await analytics({ range: "7d" });
    await prune(t.db, new Date(DAY + 800 * 24 * HOUR));
    expect(await t.db.select().from(analyticsSalt)).toHaveLength(0);
    expect(await analytics({ range: "7d" })).toEqual(before);
  });

  it("reads everything since the first view with range=all, for an app, under a filter and for the account", async () => {
    await ok({ path: "/a" });
    await rollUp(t.db, new Date(DAY));
    now.at += 400 * 24 * HOUR;
    await prune(t.db, new Date(now.at));
    await ok({ path: "/a" });
    await ok({ path: "/b", ip: "203.0.113.2" });
    await rollUp(t.db, new Date(DAY + 400 * 24 * HOUR));
    const today = "2028-01-08";
    expect((await analytics({ range: "90d" })).totals.visitors).toBe(2);
    expect(await analytics({ range: "all" })).toMatchObject({ range: "all", granularity: "day", from: "2026-12-04", to: today, totals: { visitors: 3, pageViews: 3 }, pages: [{ value: "/a", visitors: 2 }, { value: "/b", visitors: 1 }] });
    expect((await analytics({ range: "all", page: "/a" })).totals.visitors).toBe(2);
    expect(await analytics({ range: "all", environment: "preview" })).toMatchObject({ from: today, to: today, totals: { visitors: 0 } }); // nothing counted there
    const account = (as: typeof env.owner) => t.call(routes.analyticsOverview, { as, query: { range: "all" } as never });
    expect((await account(env.owner)).json()).toMatchObject({ from: "2026-12-04", to: today, totals: { visitors: 3 } });
    expect((await account(await t.signedInOwner())).json()).toMatchObject({ from: today, to: today, totals: { visitors: 0 } }); // an account with no projects
  });
});

describe("the switch and the account figures", () => {
  it("turns it on and off for a developer, plans with dry_run, records the change", async () => {
    process.env["CAMP_SERVER_DIAL"] = "server:8080";
    await t.db.update(appTable).set({ analyticsEnabled: false }).where(eq(appTable.id, env.s.app.id));
    const params = { project: env.s.project.slug, app: env.s.app.slug };
    const plan = await t.call(routes.analyticsSet, { as: env.owner, params, body: { enabled: true }, query: { dryRun: "true" } as never });
    expect(plan.statusCode, plan.body).toBe(200);
    expect(plan.json().summary).toContain("Would turn Web Analytics on");
    expect((await t.db.select().from(appTable).where(eq(appTable.id, env.s.app.id)))[0]!.analyticsEnabled).toBe(false);
    const on = await t.call(routes.analyticsSet, { as: env.owner, params, body: { enabled: true } });
    expect(on.json()).toEqual({ enabled: true, scriptTag: '<script defer src="/_basecamp/insights/script.js"></script>' });
    expect((await t.db.select().from(appTable).where(eq(appTable.id, env.s.app.id)))[0]!.analyticsEnabled).toBe(true);
    expect((await t.call(routes.analyticsSet, { as: env.owner, params, body: { enabled: false } })).json().enabled).toBe(false);
  });

  it("says conflict when the server does not know its own address for the proxy", async () => {
    delete process.env["CAMP_SERVER_DIAL"];
    const res = await t.call(routes.analyticsSet, { as: env.owner, params: { project: env.s.project.slug, app: env.s.app.slug }, body: { enabled: true } });
    expect(res.statusCode).toBe(409);
    expect(res.json().detail).toMatchObject({ reason: "analytics_unavailable" });
  });

  it("adds up every project's apps, by day, busiest first", async () => {
    await ok({ ip: "203.0.113.1", path: "/a" });
    await ok({ ip: "203.0.113.1", path: "/b" });
    await ok({ ip: "203.0.113.2", path: "/a" });
    await rollUp(t.db, new Date(DAY));
    const res = await t.call(routes.analyticsOverview, { as: env.owner, query: { range: "7d" } as never });
    expect(res.statusCode, res.body).toBe(200);
    const o = res.json();
    expect(o.totals).toEqual({ visitors: 2, pageViews: 3, bounceRate: 0.5 });
    expect(o.enabledApps).toBe(1);
    expect(o.series).toEqual([{ at: "2026-12-04", visitors: 2, pageViews: 3, bounceRate: 0.5 }]);
    expect(o.projects).toHaveLength(1);
    expect(o.projects[0]).toMatchObject({ projectSlug: env.s.project.slug, pageViews: 3, apps: [{ appSlug: env.s.app.slug, pageViews: 3, visitors: 2 }] });
  });
});
