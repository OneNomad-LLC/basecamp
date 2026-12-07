import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// A headless Chrome, Edge or Chromium driven over the DevTools protocol with Node's own WebSocket, so no library is added, and the page the Speed Insights browser tests load
// (apps/server/test/insights.browser.test.ts and e2e/phase-9.test.ts).

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** CAMP_TEST_BROWSER, else the usual places; null when there is none on this machine. */
export function findBrowser(): string | null {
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

/** A page with the script tag, a heading (the largest paint), a layout shift at 200 ms and a button whose click handler holds the page for 60 ms (a slow interaction). */
export const FIXTURE_PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Fixture</title><script defer src="/_basecamp/insights/script.js"></script></head>
<body style="margin:0"><div id="banner" style="height:0"></div><h1 style="font-size:64px">A heading that is the largest paint</h1><p>Some text below it.</p>
<button id="go" style="font-size:32px;padding:20px">Click me</button>
<script>
  setTimeout(function () { document.getElementById("banner").style.height = "240px"; }, 200); // pushes everything down: a layout shift
  document.getElementById("go").addEventListener("click", function () { var end = performance.now() + 60; while (performance.now() < end) {} document.title = "clicked"; }); // a busy handler: a slow interaction
</script></body></html>`;

export class Cdp {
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

export async function until<T>(fn: () => Promise<T | undefined | false>, what: string, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(100); }
  throw new Error(`timed out waiting for ${what}`);
}

/** Starts the browser headless with its own profile folder; `extra` are more command-line flags. Kill `child` to stop it. */
export async function launchBrowser(browserPath: string, profile: string, extra: string[] = []): Promise<{ child: ChildProcess; port: number }> {
  const child = spawn(browserPath, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--no-sandbox", ...extra, "about:blank"], { stdio: "ignore" });
  const file = join(profile, "DevToolsActivePort");
  const port = await until(async () => (existsSync(file) ? Number(readFileSync(file, "utf8").split("\n")[0]) : undefined), "the browser to start", 45_000); // a cold start on a busy CI runner has taken more than the default 15 s
  return { child, port };
}

export async function newPage(port: number): Promise<Cdp> {
  const target = await until(async () => {
    const list = (await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json()).catch(() => [])) as { type: string; webSocketDebuggerUrl: string }[];
    return list.find((p) => p.type === "page");
  }, "a page");
  return Cdp.open(target.webSocketDebuggerUrl);
}

/** A visit as a person makes it: load `url` at `size`, let the layout shift and the paints happen, click the button, wait for the interaction to end, then leave the page (which sends the report). */
export async function visitFixture(port: number, url: string, size: { width: number; height: number; mobile: boolean }): Promise<{ state: { cookie: string; storage: number; script: boolean }; cookies: unknown[] }> {
  const page = await newPage(port);
  try {
    await page.send("Page.enable");
    await page.send("Network.enable");
    await page.send("Emulation.setDeviceMetricsOverride", { ...size, deviceScaleFactor: 1 });
    const loaded = page.once("Page.loadEventFired");
    await page.send("Page.navigate", { url });
    await loaded;
    await sleep(900); // the layout shift at 200 ms, and the paints
    const box = await page.eval<{ x: number; y: number }>(`(() => { const r = document.getElementById("go").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    for (const type of ["mousePressed", "mouseReleased"]) await page.send("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: 1 });
    await until(() => page.eval<boolean>(`document.title === "clicked"`), "the click to be handled");
    await sleep(400); // the next paint after the click, which is when the interaction ends
    const state = await page.eval<{ cookie: string; storage: number; script: boolean }>(`({ cookie: document.cookie, storage: localStorage.length + sessionStorage.length, script: !!window.__ndInsights })`);
    const cookies = (await page.send<{ cookies: unknown[] }>("Network.getCookies", { urls: [url] })).cookies;
    await page.send("Page.navigate", { url: "about:blank" }); // leaving the page: the script sends its report
    return { state, cookies };
  } finally { page.close(); }
}
