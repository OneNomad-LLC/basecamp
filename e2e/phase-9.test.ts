import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { slowDescribe } from "../apps/server/test/slow.ts";
import { FIXTURE_PAGE, findBrowser, launchBrowser, visitFixture } from "../apps/server/test/cdp.ts";
import { docker, newStack, publicHost, publicUrl, sleep, startForwarder, until, viaPort, type Answer } from "../apps/server/test/stack.ts";
import { sendRequests } from "./helpers.ts";

// The end-to-end test of phase 9 (task 9.5): request metrics and Speed Insights, on one real install made by the real installer, with the real `camp`:
//   the owner makes a project with an app and deploys e2e/fixtures/insights-app, a page that answers 200, 404 and 500.
//   Metrics: a burst of 34 requests goes through Caddy on the app's address (12 to "/", 10 to /items/<n>, 5 to /missing, 4 to /gone/<n>, 3 to /boom): within two minutes `camp metrics`
//     shows exactly those counts by route (ids normalised to :id) and by status class, and the account overview lists the project with the same total.
//   Speed Insights: `camp insights on` (the installer gave the server CAMP_SERVER_DIAL, which the route to the server needs); a headless Chrome, Edge or Chromium then loads the page
//     as a desktop and as a phone, through Caddy at the app's address, clicks the button and leaves; within the roll-up's two minutes `camp insights` shows both page views with their
//     vitals (LCP, FCP, TTFB, CLS, INP), a score, the route normalised and both devices. No browser on the machine: that step says so and passes without running.
// Slow (an install, a build, a browser): CAMP_SLOW_TESTS=1 pnpm exec vitest run --no-file-parallelism e2e/phase-9.test.ts
//
// Where the test stands in for something real: the same stand-ins as core-loop.test.ts and phase-8.test.ts (documentation-range address that cannot be reached from the test host or
// from a container, a forwarder for `camp`, the owner's setup done by the page's POST). The burst is sent from a container on the apps network that dials Caddy and sends the
// app's Host (Docker Desktop's published port closes connections at random, which would make an exact count impossible). The browser dials Caddy's published port on this machine for
// every name (Chrome's --host-resolver-rules) and loads the app's own address with that port, so Caddy sees the app's Host and routes /_basecamp/insights/* to the server as it would for a visitor.
// Not covered: the dashboard's pages, preview environments, longer ranges.

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const onHost = process.env.CAMP_E2E_ON_HOST === "1";
const stack = newStack(root, onHost);
const { names } = stack;
const tmp = mkdtempSync(join(tmpdir(), "nd-e2e9-"));
const configDir = join(tmp, "nd-config"); // the owner's login of its own: never the developer's
const email = "owner@example.test";
const password = "correct horse battery staple";
const nodeImage = "node:24.23.0-bookworm-slim";
const browserPath = findBrowser();

interface Ran { code: number | null; stdout: string; stderr: string }
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
const doc = (r: Ran) => JSON.parse(r.stdout) as Json;
const events = (r: Ran) => r.stdout.split("\n").filter((l) => l.startsWith("{")).flatMap((l) => { try { return [JSON.parse(l) as { event: string; data: Json }]; } catch { return []; } });
const why = (r: Ran) => `exit ${r.code}\n--- stdout (tail)\n${r.stdout.slice(-1500)}\n--- stderr\n${r.stderr.slice(-1500)}`;

let server = ""; // the forwarder's address, once there is one
function nd(args: string[], o: { cwd?: string; input?: string } = {}): Promise<Ran> {
  const env = { ...process.env, NO_COLOR: "1", CAMP_CONFIG_DIR: configDir } as Record<string, string | undefined>;
  for (const k of ["CAMP_SERVER", "CAMP_TOKEN", "CAMP_PROJECT", "CAMP_DEBUG"]) delete env[k];
  return new Promise((done) => {
    const child = spawn(process.execPath, [join(root, "packages/cli/bin/camp.js"), ...args], { cwd: o.cwd ?? tmp, env });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d));
    child.stderr.on("data", (d: Buffer) => (stderr += d));
    const timer = setTimeout(() => child.kill(), 25 * 60_000);
    child.on("close", (code) => { clearTimeout(timer); done({ code, stdout, stderr }); });
    child.stdin.end(o.input ?? "");
  });
}

/** A call to the server's API as the dashboard makes it (Caddy's published port, asked again when no answer came at all). */
async function api(method: string, path: string, body?: unknown, cookie?: string): Promise<Answer & { json: Json }> {
  let a: Answer = { body: "" };
  for (let i = 0; i < 5; i++) {
    a = await viaPort(stack.httpPort, publicHost, path, { method, headers: { ...(body !== undefined && { "content-type": "application/json" }), origin: publicUrl, ...(cookie && { cookie }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    if (!a.error) break;
    await sleep(1000);
  }
  let json: Json = {};
  try { json = JSON.parse(a.body) as Json; } catch { /* not JSON */ }
  return { ...a, json };
}
const cookieOf = (a: Answer) => (a.headers?.["set-cookie"] ?? []).map((c) => c.split(";")[0]).join("; ");

// ---- what the test made, for cleaning up: nothing else is touched ----
const appIds = new Set<string>();
let browser: ChildProcess | undefined;

/** Removes what this run made on the Docker daemon and nothing else. Safe to run twice and with nothing there. */
function cleanUp() {
  browser?.kill();
  docker(["rm", "-f", names.server]); // the server first, so it cannot start a build or a container while the rest goes
  const onNets = [names.apps, `${stack.id}-build`].flatMap((n) => docker(["ps", "-aq", "--filter", `network=${n}`]).stdout.split(/\s+/).filter(Boolean));
  const byApp = [...appIds].flatMap((id) => docker(["ps", "-aq", "--filter", `label=dev.nomad-deploy.app=${id}`]).stdout.split(/\s+/).filter(Boolean));
  const all = [...new Set([...onNets, ...byApp])];
  if (all.length) docker(["rm", "-f", ...all]);
  for (const id of appIds) {
    const refs = docker(["image", "ls", "--filter", `label=dev.nomad-deploy.app=${id}`, "--format", "{{.Repository}}:{{.Tag}}"]).stdout.split(/\s+/).filter((r) => r && !r.includes("<none>"));
    for (const ref of refs) docker(["rmi", "--no-prune", ref]);
    docker(["volume", "rm", `nomad-buildcache-${id}`]);
  }
  stack.removeStack();
}

let brokenAt = "";
function step(name: string, fn: () => Promise<void>, timeoutMs: number) {
  it(name, async () => {
    if (brokenAt) throw new Error(`Not run: the step "${brokenAt}" failed first.`);
    try { await fn(); } catch (e) { brokenAt = name; throw e; }
  }, timeoutMs);
}

slowDescribe("phase 9: request metrics and Speed Insights on one install", () => {
  let forwarder: { url: string; close: () => void } | undefined;
  let appHost = "";
  const app = ["--project", "shop", "--app", "web"];
  const appDir = join(tmp, "web");
  /** What the burst sends and the answer each path must get. */
  const burst: [string, number][] = [
    ...Array.from({ length: 12 }, () => ["/", 200] as [string, number]),
    ...Array.from({ length: 10 }, (_, i) => [`/items/${i + 1}`, 200] as [string, number]),
    ...Array.from({ length: 5 }, () => ["/missing", 404] as [string, number]),
    ...Array.from({ length: 4 }, (_, i) => [`/gone/${i + 7}`, 404] as [string, number]),
    ...Array.from({ length: 3 }, () => ["/boom", 500] as [string, number]),
  ];

  const interrupted = () => { cleanUp(); };
  beforeAll(() => {
    stack.prepare();
    process.once("exit", interrupted);
    process.once("SIGINT", () => { interrupted(); process.exit(130); });
    process.once("SIGTERM", () => { interrupted(); process.exit(143); });
  }, 600_000);

  afterAll(async () => {
    forwarder?.close();
    if (!process.env.CAMP_E2E_KEEP) { cleanUp(); rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } // CAMP_E2E_KEEP=1 leaves the install for a look at what failed: remove it yourself
    process.removeListener("exit", interrupted);
  }, 600_000);

  step("1. install, the owner's setup and login, a project with an app, the fixture deployed (guide 2, 5, 6)", async () => {
    const first = stack.install(["--public-url", publicUrl]);
    expect(first.code, first.stderr.slice(-3000)).toBe(0);
    const setup = (first.json.setupUrl as string).split("#token=")[1]!;
    const done = await api("POST", "/v1/auth/setup", { setupToken: setup, email, password });
    expect(done.status, done.body).toBe(201);
    forwarder = await startForwarder(stack.httpPort, publicHost);
    server = forwarder.url;
    expect(docker(["run", "-d", "--name", names.client, "--network", names.apps, nodeImage, "sleep", "7200"]).status).toBe(0);
    const signIn = await api("POST", "/v1/auth/sign-in", { email, password });
    expect(signIn.status, signIn.body).toBe(200);
    const made = await api("POST", "/v1/tokens", { name: "owner-cli", scopes: ["deploy", "logs:read"] }, cookieOf(signIn));
    expect(made.status, made.body).toBe(201);
    const login = await nd(["login", server, "--token-stdin", "--json"], { input: made.json.secret as string });
    expect(login.code, why(login)).toBe(0);

    expect((await nd(["projects", "create", "Shop", "--json"])).code).toBe(0);
    const created = await nd(["apps", "create", "web", "--project", "shop", "--json"]);
    expect(created.code, why(created)).toBe(0);
    appIds.add(doc(created).id as string);

    cpSync(join(root, "e2e/fixtures/insights-app"), appDir, { recursive: true });
    writeFileSync(join(appDir, "index.html"), FIXTURE_PAGE);
    const deployed = await nd(["deploy", appDir, ...app, "--json"]);
    expect(deployed.code, why(deployed)).toBe(0);
    appHost = new URL(events(deployed).findLast((e) => e.event === "deployed")!.data.url as string).host;
  }, 25 * 60_000);

  step("2. a burst of requests through Caddy, some 404 and 500: within two minutes the metrics show them by route and status, exactly", async () => {
    // The deploy's own readiness check also went through Caddy and is counted, so the burst is read as what it added to a settled baseline.
    const read = async () => {
      const r = await nd(["metrics", ...app, "--range", "1h", "--routes", "50", "--json"]);
      if (r.code !== 0) throw new Error(why(r));
      return doc(r);
    };
    const byRoute = (m: Json) => Object.fromEntries((m.routes as { route: string; requests: number; status4xx: number; status5xx: number }[]).map((r) => [r.route, [r.requests, r.status4xx, r.status5xx]]));
    let before = await until("the metrics to count the deploy's own request", 120, async () => { const m = await read(); return m.totals.requests > 0 && m; });
    for (let i = 0; i < 6; i++) { await sleep(5000); const next = await read(); if (next.totals.requests === before.totals.requests) break; before = next; }
    const base = byRoute(before);

    const statuses = sendRequests(names, appHost, burst.map(([p]) => p));
    expect(statuses).toEqual(burst.map(([, s]) => String(s)));

    const m = await until("the metrics to count the burst", 120, async () => {
      const now = await read();
      return now.totals.requests >= before.totals.requests + burst.length && now;
    });
    expect(m.environment).toBe("production");
    const now = byRoute(m);
    const added = Object.fromEntries(Object.keys(now).map((r) => [r, now[r]!.map((n, i) => n - (base[r]?.[i] ?? 0))]));
    expect(added, `baseline ${JSON.stringify(base)}`).toEqual({ "/": [12, 0, 0], "/items/:id": [10, 0, 0], "/missing": [5, 5, 0], "/gone/:id": [4, 4, 0], "/boom": [3, 0, 3] });
    expect(m.totals).toMatchObject({
      requests: before.totals.requests + 34, status2xx: before.totals.status2xx + 22, status3xx: before.totals.status3xx, status4xx: before.totals.status4xx + 9, status5xx: before.totals.status5xx + 3,
    });
    expect(m.totals.p95Ms).toBeGreaterThanOrEqual(0);

    // The account page's own data: the project with the same total.
    const all = doc(await nd(["metrics", "--account", "--range", "1h", "--json"]));
    expect(all.projects).toEqual([expect.objectContaining({ projectSlug: "shop", totals: expect.objectContaining({ requests: m.totals.requests, status5xx: m.totals.status5xx }) })]);
  }, 5 * 60_000);

  step("3. Speed Insights on; a headless browser loads the page as a desktop and as a phone through Caddy: the vitals appear on the app", async () => {
    if (!browserPath) {
      console.warn("No Chrome, Edge or Chromium was found on this machine (set CAMP_TEST_BROWSER to its path): the Speed Insights half of phase 9 did not run.");
      return;
    }
    const off = doc(await nd(["insights", ...app, "--json"]));
    expect(off.enabled).toBe(false);
    const on = await nd(["insights", "on", ...app, "--json"]);
    expect(on.code, why(on)).toBe(0);

    const profile = mkdtempSync(join(tmpdir(), "nd-e2e9-browser-"));
    const launched = await launchBrowser(browserPath, profile, ["--host-resolver-rules=MAP * 127.0.0.1"]);
    browser = launched.child;
    try {
      const url = `http://${appHost}:${stack.httpPort}`;
      // The route is looked at and the query string is not kept: it is a secret here, and it must not come back.
      const desktop = await visitFixture(launched.port, `${url}/products/42?utm=secret`, { width: 1280, height: 800, mobile: false });
      expect(desktop.state).toEqual({ cookie: "", storage: 0, script: true });
      expect(desktop.cookies).toEqual([]);
      const phone = await visitFixture(launched.port, `${url}/products/43`, { width: 390, height: 844, mobile: true });
      expect(phone.state).toEqual({ cookie: "", storage: 0, script: true });
    } finally {
      browser.kill();
      await sleep(500);
      try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* the browser still holds a file; the temp folder is cleaned by the system */ }
    }

    // The reports are rolled into daily figures every two minutes, under a lease: asked again, up to five minutes.
    const i = await until("the page views to be rolled up", 300, async () => {
      const r = await nd(["insights", ...app, "--range", "7d", "--json"]);
      if (r.code !== 0) throw new Error(why(r));
      return doc(r).totals.samples >= 2 && doc(r);
    });
    expect(i.enabled).toBe(true);
    expect(i.totals.samples).toBe(2);
    expect(i.totals.score).toBeGreaterThan(0);
    for (const v of ["lcp", "fcp", "cls", "inp"]) expect(i.totals[v], v).toBeGreaterThan(0);
    expect(i.totals.ttfb).toBeGreaterThanOrEqual(0);
    expect(i.devices.desktop.samples).toBe(1);
    expect(i.devices.mobile.samples).toBe(1);
    expect(i.routes.map((r: Json) => `${r.route} ${r.samples}`)).toEqual(["/products/:id 2"]);
    expect(JSON.stringify(i)).not.toMatch(/secret|HeadlessChrome|Mozilla/);
  }, 15 * 60_000);
});
