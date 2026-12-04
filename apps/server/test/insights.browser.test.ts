import { type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { app as appTable, insightSample } from "../src/db/schema.ts";
import { seedDeployable, seedDeployment } from "./deploy-seed.ts";
import { withTestApp } from "./app.ts";
import { FIXTURE_PAGE, findBrowser, launchBrowser, until, visitFixture } from "./cdp.ts";

// Task 9.3 in a real browser: a page that carries the script tag loads the script from the server, measures its vitals with the browser's own APIs (LCP, FCP,
// TTFB, CLS from a shift the page causes, INP from a click that the page keeps busy for 60 ms) and sends one report when the page is left. The browser is
// Chrome, Edge or Chromium (CAMP_TEST_BROWSER names one; otherwise the usual places are searched), driven over the DevTools protocol with Node's own WebSocket,
// so no library is added. With no browser on the machine the test is skipped and says so.

const browserPath = findBrowser();

const t = withTestApp();

let fixture: Server;
let fixtureUrl = "";
let browser: ChildProcess | undefined;
const profile = browserPath ? mkdtempSync(join(tmpdir(), "nd-browser-")) : "";
const seenSetCookie: string[] = [];

/** The page, and the server's insights paths passed through with the headers as the browser sent them (Caddy does the same job in front of a real app). */
async function startFixture(serverUrl: string): Promise<void> {
  fixture = createServer((req, res) => {
    if (!req.url?.startsWith("/_basecamp/insights/")) {
      res.writeHead(200, { "content-type": "text/html" }).end(FIXTURE_PAGE);
      return;
    }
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  if (!browserPath) return;
  const owner = await t.signedInOwner();
  const s = await seedDeployable(t.db, owner.organisationId);
  const dep = await seedDeployment(t.db, s, owner.userId, { status: "live" });
  await t.db.update(appTable).set({ insightsEnabled: true }).where(eq(appTable.id, s.app.id));
  // The browser reaches the fixture at 127.0.0.1, which is the app's address for the purpose of this test.
  t.deps.resolveHost = async (host) => (host === "127.0.0.1" ? { appId: s.app.id, environmentId: s.env.id, deploymentId: dep.id } : null);
  await startFixture(await t.listen());
});

afterAll(async () => {
  browser?.kill();
  await new Promise((r) => fixture?.close(r) ?? r(null));
  await sleep(500);
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* the browser still holds a file; the temp folder is cleaned by the system */ }
});

describe.skipIf(!browserPath)("a real browser on a page with the script tag", () => {
  const visit = (port: number, size: { width: number; height: number; mobile: boolean }, path: string) => visitFixture(port, `${fixtureUrl}${path}`, size);

  it("sends the vitals once when the page is left: measured by the browser, bounded, with no cookie, no storage and nothing of the visitor", async () => {
    const launched = await launchBrowser(browserPath!, profile);
    browser = launched.child;
    const port = launched.port;
    const desktop = await visit(port, { width: 1280, height: 800, mobile: false }, "/products/42?utm=secret");
    expect(desktop.state).toEqual({ cookie: "", storage: 0, script: true });
    expect(desktop.cookies).toEqual([]);
    const row = await until(async () => (await t.db.select().from(insightSample))[0], "the report");
    expect(row).toMatchObject({ route: "/products/:id", device: "desktop" });
    expect(row.lcp).toBeGreaterThan(0);
    expect(row.fcp).toBeGreaterThan(0);
    expect(row.ttfb).toBeGreaterThanOrEqual(0);
    expect(row.cls).toBeGreaterThan(0); // the banner pushed the heading down
    expect(row.cls).toBeLessThan(5);
    expect(row.inp).toBeGreaterThanOrEqual(56); // the click was held for 60 ms; the browser rounds to 8 ms
    expect(row.deploymentId).toMatch(/^dep_/);
    expect(JSON.stringify(row)).not.toMatch(/secret|HeadlessChrome|Mozilla/);
    await sleep(500);
    expect(await t.db.select().from(insightSample)).toHaveLength(1); // one report for one page view

    const phone = await visit(port, { width: 390, height: 844, mobile: true }, "/");
    expect(phone.state).toEqual({ cookie: "", storage: 0, script: true });
    const rows = await until(async () => { const r = await t.db.select().from(insightSample); return r.length === 2 ? r : undefined; }, "the second report");
    expect(rows.map((r) => `${r.route} ${r.device}`).sort()).toEqual(["/ mobile", "/products/:id desktop"]);
    expect(seenSetCookie).toEqual([]); // the server set no cookie on the script or the report
  }, 90_000);
});

describe.runIf(!browserPath)("without a browser", () => {
  it.skip("no Chrome, Edge or Chromium was found on this machine (set CAMP_TEST_BROWSER to its path): the real-browser test did not run", () => {});
});
