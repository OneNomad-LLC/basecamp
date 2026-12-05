import { type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { analyticsView, app as appTable } from "../src/db/schema.ts";
import { seedDeployable, seedDeployment } from "./deploy-seed.ts";
import { withTestApp } from "./app.ts";
import { FIXTURE_PAGE, findBrowser, launchBrowser, newPage, until } from "./cdp.ts";

// Task 10.6 in a real browser: a page that carries the script tag gets the script from the server and sends a page view when it loads, and one more for each client-side
// navigation to another path (pushState, replaceState, back), with the referrer and the UTM values of the landing page and the device, browser and system the browser says.
// The browser is Chrome, Edge or Chromium (CAMP_TEST_BROWSER names one), driven over the DevTools protocol; with none on the machine the test is skipped and says so.

const browserPath = findBrowser();
const t = withTestApp();

let fixture: Server;
let fixtureUrl = "";
let browser: ChildProcess | undefined;
const profile = browserPath ? mkdtempSync(join(tmpdir(), "nd-analytics-browser-")) : "";
const seenSetCookie: string[] = [];
const FIREFOX_LINUX = "Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0";
const SAFARI_IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The page, and everything under /_basecamp/ passed through to the server with the headers as the browser sent them (Caddy does the same job in front of a real app). */
async function startFixture(serverUrl: string): Promise<void> {
  fixture = createServer((req, res) => {
    if (!req.url?.startsWith("/_basecamp/")) { res.writeHead(200, { "content-type": "text/html" }).end(FIXTURE_PAGE); return; }
    const to = new URL(serverUrl);
    const up = request({ host: to.hostname, port: to.port, method: req.method, path: req.url, headers: req.headers }, (r) => {
      if (r.headers["set-cookie"]) seenSetCookie.push(String(r.headers["set-cookie"]));
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on("error", () => res.writeHead(502).end());
    req.pipe(up);
  });
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  fixtureUrl = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  if (!browserPath) return;
  const owner = await t.signedInOwner();
  const s = await seedDeployable(t.db, owner.organisationId);
  const dep = await seedDeployment(t.db, s, owner.userId, { status: "live" });
  await t.db.update(appTable).set({ analyticsEnabled: true }).where(eq(appTable.id, s.app.id)); // Speed Insights stays off
  t.deps.resolveHost = async (host) => (host === "127.0.0.1" ? { appId: s.app.id, environmentId: s.env.id, deploymentId: dep.id } : null);
  t.deps.country = () => "DE"; // the real lookup is the edge gate's (10.1); the browser here is at 127.0.0.1, which has no country
  await startFixture(await t.listen());
});

afterAll(async () => {
  browser?.kill();
  await new Promise((r) => fixture?.close(r) ?? r(null));
  await sleep(500);
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* the browser still holds a file; the system cleans the temp folder */ }
});

describe.skipIf(!browserPath)("a real browser on a page with the script tag", () => {
  it("sends a page view on load and one for each client-side navigation to another path, with the referrer, the UTM values, the device, the browser and the system", async () => {
    const launched = await launchBrowser(browserPath!, profile);
    browser = launched.child;
    const page = await newPage(launched.port);
    try {
      await page.send("Page.enable");
      await page.send("Emulation.setUserAgentOverride", { userAgent: FIREFOX_LINUX });
      await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, mobile: false, deviceScaleFactor: 1 });
      const loaded = page.once("Page.loadEventFired");
      await page.send("Page.navigate", { url: `${fixtureUrl}/pricing?utm_source=News&utm_medium=email&secret=1`, referrer: "http://www.news.example/story?x=1" }); // http: a page on https would hide the referrer from this http page
      await loaded;
      await until(async () => (await t.db.select().from(analyticsView)).length === 1, "the page view of the load");
      await page.eval(`history.pushState({}, "", "/docs/intro?q=1")`);
      await page.eval(`history.pushState({}, "", "/docs/intro?q=2")`); // the same path again: not a new page
      await page.eval(`history.replaceState({}, "", "/other")`);
      await until(async () => (await t.db.select().from(analyticsView)).length === 3, "the client-side navigations");
      await page.eval(`history.back()`); // back to /docs/intro?q=1
      const rows = await until(async () => { const r = await t.db.select().from(analyticsView); return r.length === 4 ? r.sort((a, b) => a.at.getTime() - b.at.getTime()) : undefined; }, "the view of the way back");
      await sleep(500);
      expect(await t.db.select().from(analyticsView)).toHaveLength(4); // one view for each of the four pages, no more

      expect(rows.map((r) => r.path)).toEqual(["/pricing", "/docs/intro", "/other", "/docs/intro"]);
      expect(rows[0]).toMatchObject({ referrer: "news.example", utmSource: "news", utmMedium: "email", utmCampaign: "", country: "DE", device: "desktop", browser: "Firefox", os: "Linux" });
      expect(rows.slice(1).every((r) => r.referrer === "" && r.utmSource === "" && r.device === "desktop")).toBe(true); // moving inside the app has no referrer
      expect(new Set(rows.map((r) => r.visitor)).size).toBe(1); // one visitor
      const state = await page.eval<{ on: unknown; cookie: string; storage: number }>(`({ on: window.__ndOn, cookie: document.cookie, storage: localStorage.length + sessionStorage.length })`);
      expect(state).toEqual({ on: { speed: 0, views: 1 }, cookie: "", storage: 0 });
      expect(JSON.stringify(rows)).not.toMatch(/secret|127\.0\.0\.1|Mozilla|Gecko|x=1/);
    } finally { page.close(); }

    // A phone: its own device class, browser and system, and another visitor.
    const phone = await newPage(launched.port);
    try {
      await phone.send("Page.enable");
      await phone.send("Emulation.setUserAgentOverride", { userAgent: SAFARI_IPHONE });
      await phone.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, mobile: true, deviceScaleFactor: 3 });
      const loaded = phone.once("Page.loadEventFired");
      await phone.send("Page.navigate", { url: `${fixtureUrl}/` });
      await loaded;
      const rows = await until(async () => { const r = await t.db.select().from(analyticsView); return r.length === 5 ? r : undefined; }, "the phone's view");
      const mine = rows.find((r) => r.device === "mobile")!;
      expect(mine).toMatchObject({ path: "/", referrer: "", browser: "Safari", os: "iOS" });
      expect(rows.filter((r) => r.visitor === mine.visitor)).toHaveLength(1);
    } finally { phone.close(); }
    expect(seenSetCookie).toEqual([]); // the server set no cookie on the script or a view
  }, 90_000);
});

describe.runIf(!browserPath)("without a browser", () => {
  it.skip("no Chrome, Edge or Chromium was found on this machine (set CAMP_TEST_BROWSER to its path): the real-browser test did not run", () => {});
});
