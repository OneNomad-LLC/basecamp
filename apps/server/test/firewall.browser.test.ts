import { type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { brand } from "@onenomad/schema/brand";
import { routes } from "@onenomad/schema/routes/registry";
import { createEdgeGate, deriveGateSecret } from "../src/gate/index.ts";
import { GATE_HEADERS, GATE_PATH, setGateSecret } from "../src/proxy/caddy.ts";
import { routeHostname } from "../src/proxy/address.ts";
import { withTestApp } from "./app.ts";
import { seedDeployable } from "./deploy-seed.ts";
import { findBrowser, launchBrowser, newPage, until } from "./cdp.ts";

// Task 10.3 in a real browser: attack challenge mode turns a plain client away, and a real browser runs the challenge page's script, posts its answer, gets the pass cookie
// and is shown the app. The "Caddy" here is a small proxy in front of the server that asks the gate the way Caddy's forward_auth does and passes /_basecamp/* on. The browser
// is Chrome, Edge or Chromium (CAMP_TEST_BROWSER names one), driven over the DevTools protocol as in insights.browser.test.ts; with none on the machine the test is skipped.

const browserPath = findBrowser();
const t = withTestApp();
let proxy: Server;
let proxyUrl = "";
let browser: ChildProcess | undefined;
const profile = browserPath ? mkdtempSync(join(tmpdir(), "nd-fw-browser-")) : "";
let appHost = "";

async function startProxy(serverUrl: string): Promise<void> {
  const to = new URL(serverUrl);
  const forward = (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse, path: string, headers: Record<string, string | string[] | undefined>, method: string, body?: boolean) => {
    const clean = Object.fromEntries(Object.entries(headers).filter(([, v]) => v !== undefined)) as Record<string, string | string[]>;
    const up = request({ host: to.hostname, port: to.port, method, path, headers: clean }, (r) => {
      if (path === GATE_PATH && r.statusCode === 204) { r.resume(); res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>app</title><h1>Welcome to the app</h1>"); return; }
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on("error", () => res.writeHead(502).end());
    if (body) req.pipe(up); else up.end();
  };
  proxy = createServer((req, res) => {
    const url = req.url ?? "/";
    if (url.startsWith("/_basecamp/")) return forward(req, res, url, { ...req.headers, host: appHost }, req.method ?? "GET", true);
    forward(req, res, GATE_PATH, {
      // The visitor's own address, as Caddy would send it: the pass cookie is bound to it, and the challenge's verify reaches the server from the same address.
      [GATE_HEADERS.secret]: deriveGateSecret(t.deps.key), [GATE_HEADERS.clientIp]: req.socket.remoteAddress ?? "127.0.0.1", [GATE_HEADERS.host]: appHost, [GATE_HEADERS.method]: req.method ?? "GET",
      [GATE_HEADERS.uri]: url, [GATE_HEADERS.scheme]: "http", "user-agent": req.headers["user-agent"], cookie: req.headers.cookie,
    }, "GET");
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  if (!browserPath) return;
  vi.stubEnv(`${brand.envPrefix}SERVER_DIAL`, "server:8080");
  setGateSecret(deriveGateSecret(t.deps.key));
  const owner = await t.signedInOwner();
  const s = await seedDeployable(t.db, owner.organisationId, { projectSlug: "shop", appSlug: "web" });
  appHost = (await routeHostname(t.db, { appId: s.app.id, environmentId: s.env.id })).toLowerCase();
  const res = await t.call(routes.firewallUpdate, { as: owner, params: { project: "shop" }, body: { attackChallenge: true } });
  expect(res.statusCode, res.body).toBe(200);
  const gate = createEdgeGate({ db: t.db, country: () => null });
  t.deps.gate = gate;
  await gate.load();
  await startProxy(await t.listen());
});

afterAll(async () => {
  vi.unstubAllEnvs();
  setGateSecret(undefined);
  browser?.kill();
  await new Promise((r) => proxy?.close(r) ?? r(null));
  await new Promise((r) => setTimeout(r, 500));
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* the browser still holds a file; the system cleans the temp folder */ }
});

describe.skipIf(!browserPath)("attack challenge mode, in front of a real browser", () => {
  it("turns a plain client away, and lets a real browser through once it has run the page's script", async () => {
    const plain = await fetch(`${proxyUrl}/pricing`);
    expect(plain.status).toBe(403);
    expect(await plain.text()).toContain("Checking your browser");
    expect((await fetch(`${proxyUrl}/pricing`, { headers: { cookie: "__camp_fw_pass=1.nope" } })).status).toBe(403);

    const launched = await launchBrowser(browserPath!, profile);
    browser = launched.child;
    const page = await newPage(launched.port);
    try {
      await page.send("Page.enable");
      const loaded = page.once("Page.loadEventFired");
      await page.send("Page.navigate", { url: `${proxyUrl}/pricing` });
      await loaded;
      // The page has no body for a moment while the challenge reloads it: read nothing then, rather than throw.
      const text = await until(async () => { const v = await page.eval<string>("document.body?.innerText ?? ''"); return v.includes("Welcome to the app") ? v : undefined; }, "the challenge to be passed and the app shown", 60_000);
      expect(text).toContain("Welcome to the app");
      expect(await page.eval<string>("location.pathname")).toBe("/pricing");
      expect(await page.eval<string>("document.cookie")).toBe(""); // the pass cookie is HttpOnly: the page's own script cannot read it
      // The browser now holds the pass, so another visit goes straight through.
      const again = page.once("Page.loadEventFired");
      await page.send("Page.navigate", { url: `${proxyUrl}/other` });
      await again;
      expect(await page.eval<string>("document.body.innerText")).toContain("Welcome to the app");
    } finally { page.close(); }
  }, 120_000);
});

describe.runIf(!browserPath)("without a browser", () => {
  it.skip("no Chrome, Edge or Chromium was found on this machine (set CAMP_TEST_BROWSER to its path): the real-browser challenge test did not run", () => {});
});
