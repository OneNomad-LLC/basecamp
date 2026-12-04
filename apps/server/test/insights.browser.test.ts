import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { app as appTable, insightSample } from "../src/db/schema.ts";
import { seedDeployable, seedDeployment } from "./deploy-seed.ts";
import { withTestApp } from "./app.ts";

// Task 9.3 in a real browser: a page that carries the script tag loads the script from the server, measures its vitals with the browser's own APIs (LCP, FCP,
// TTFB, CLS from a shift the page causes, INP from a click that the page keeps busy for 60 ms) and sends one report when the page is left. The browser is
// Chrome, Edge or Chromium (CAMP_TEST_BROWSER names one; otherwise the usual places are searched), driven over the DevTools protocol with Node's own WebSocket,
// so no library is added. With no browser on the machine the test is skipped and says so.

function findBrowser(): string | null {
  const fromEnv = process.env["CAMP_TEST_BROWSER"];
  if (fromEnv) return existsSync(fromEnv) ? fromEnv : null;
  const pw = join(process.env["PLAYWRIGHT_BROWSERS_PATH"] ?? join(homedir(), "AppData", "Local", "ms-playwright"), "");
  const playwright = existsSync(pw) ? readdirSync(pw).filter((d) => d.startsWith("chromium-")).sort().reverse().flatMap((d) => [join(pw, d, "chrome-win64", "chrome.exe"), join(pw, d, "chrome-linux", "chrome")]) : [];
  const places = [
    "C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", ...playwright,
  ];
  return places.find((p) => existsSync(p)) ?? null;
}
const browserPath = findBrowser();

const t = withTestApp();
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Fixture</title><script defer src="/_basecamp/insights/script.js"></script></head>
<body style="margin:0"><div id="banner" style="height:0"></div><h1 style="font-size:64px">A heading that is the largest paint</h1><p>Some text below it.</p>
<button id="go" style="font-size:32px;padding:20px">Click me</button>
<script>
  setTimeout(function () { document.getElementById("banner").style.height = "240px"; }, 200); // pushes everything down: a layout shift
  document.getElementById("go").addEventListener("click", function () { var end = performance.now() + 60; while (performance.now() < end) {} document.title = "clicked"; }); // a busy handler: a slow interaction
</script></body></html>`;

let fixture: Server;
let fixtureUrl = "";
let browser: ChildProcess | undefined;
const profile = browserPath ? mkdtempSync(join(tmpdir(), "nd-browser-")) : "";
const seenSetCookie: string[] = [];

/** The page, and the server's insights paths passed through with the headers as the browser sent them (Caddy does the same job in front of a real app). */
async function startFixture(serverUrl: string): Promise<void> {
  fixture = createServer((req, res) => {
    if (!req.url?.startsWith("/_basecamp/insights/")) {
      res.writeHead(200, { "content-type": "text/html" }).end(PAGE);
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

class Cdp {
  private id = 0;
  private waiting = new Map<number, (v: { result?: unknown; error?: { message: string } }) => void>();
  private listeners: ((m: { method: string }) => void)[] = [];
  private ws: WebSocket;
  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (e) => {
      const m = JSON.parse(String(e.data)) as { id?: number; method?: string; result?: unknown; error?: { message: string } };
      if (m.id !== undefined) this.waiting.get(m.id)?.(m);
      else for (const l of this.listeners) l(m as { method: string });
    });
  }
  static async open(url: string): Promise<Cdp> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => { ws.addEventListener("open", () => resolve()); ws.addEventListener("error", () => reject(new Error("the DevTools socket did not open"))); });
    return new Cdp(ws);
  }
  send<T = unknown>(method: string, params: object = {}): Promise<T> {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, (m) => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result as T)));
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  once(method: string): Promise<void> {
    return new Promise((resolve) => { const l = (m: { method: string }) => { if (m.method === method) { this.listeners = this.listeners.filter((x) => x !== l); resolve(); } }; this.listeners.push(l); });
  }
  async eval<T>(expression: string): Promise<T> {
    const r = await this.send<{ result: { value: T }; exceptionDetails?: unknown }>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`the page threw: ${JSON.stringify(r.exceptionDetails)}`);
    return r.result.value;
  }
  close(): void { this.ws.close(); }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => Promise<T | undefined | false>, what: string, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(100); }
  throw new Error(`timed out waiting for ${what}`);
}

async function launch(): Promise<number> {
  browser = spawn(browserPath!, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--no-sandbox", "about:blank"], { stdio: "ignore" });
  const file = join(profile, "DevToolsActivePort");
  const port = await until(async () => (existsSync(file) ? Number(readFileSync(file, "utf8").split("\n")[0]) : undefined), "the browser to start");
  return port;
}

async function newPage(port: number): Promise<Cdp> {
  const target = await until(async () => {
    const list = (await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json()).catch(() => [])) as { type: string; webSocketDebuggerUrl: string }[];
    return list.find((p) => p.type === "page");
  }, "a page");
  return Cdp.open(target.webSocketDebuggerUrl);
}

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
  async function visit(port: number, size: { width: number; height: number; mobile: boolean }, path: string) {
    const page = await newPage(port);
    try {
      await page.send("Page.enable");
      await page.send("Network.enable");
      await page.send("Emulation.setDeviceMetricsOverride", { ...size, deviceScaleFactor: 1 });
      const loaded = page.once("Page.loadEventFired");
      await page.send("Page.navigate", { url: `${fixtureUrl}${path}` });
      await loaded;
      await sleep(900); // the layout shift at 200 ms, and the paints
      const box = await page.eval<{ x: number; y: number }>(`(() => { const r = document.getElementById("go").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      for (const type of ["mousePressed", "mouseReleased"]) await page.send("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: 1 });
      await until(() => page.eval<boolean>(`document.title === "clicked"`), "the click to be handled");
      await sleep(400); // the next paint after the click, which is when the interaction ends
      const state = await page.eval<{ cookie: string; storage: number; script: boolean }>(`({ cookie: document.cookie, storage: localStorage.length + sessionStorage.length, script: !!window.__ndInsights })`);
      const cookies = (await page.send<{ cookies: unknown[] }>("Network.getCookies", { urls: [fixtureUrl] })).cookies;
      await page.send("Page.navigate", { url: "about:blank" }); // leaving the page: the script sends its report
      return { state, cookies };
    } finally { page.close(); }
  }

  it("sends the vitals once when the page is left: measured by the browser, bounded, with no cookie, no storage and nothing of the visitor", async () => {
    const port = await launch();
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
