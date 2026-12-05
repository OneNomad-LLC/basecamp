import { createHmac } from "node:crypto";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { slowDescribe } from "../apps/server/test/slow.ts";
import { FIXTURE_PAGE, findBrowser, launchBrowser, newPage, until as untilPage } from "../apps/server/test/cdp.ts";
import { startHttpsReceiver, startSyslogTls } from "../apps/server/test/drain-receivers.ts";
import { cert } from "../apps/server/test/tls-fixture.ts";
import { docker, newStack, publicHost, publicUrl, sleep, startForwarder, until, viaPort, type Answer } from "../apps/server/test/stack.ts";
import { fetchVia, type Via } from "./helpers.ts";

// The end-to-end test of phase 10 (task 10.10): deployment protection, the firewall, rolling releases, Web Analytics and log drains, on one real install made by the real
// installer, with the real `camp`, a real Caddy and a real headless Chrome, Edge or Chromium:
//   Protection (a preview of shop/web; production stays public): sign-in sends a visitor with no cookie to the dashboard's hop, a project member gets a one-time code, trades it for a
//     host-only cookie and sees the app, a signed-in non-member is turned away, a forged X-Forwarded-Proto is ignored; the shared password lets a browser in and wrong tries from one address
//     are limited; a deploy of the protected app (production under `all`, and the preview) keeps the protection.
//   Firewall (production): a deny rule, a rate limit (429 with Retry-After, then recovery) and attack challenge mode, which a real browser passes and a plain client does not.
//   Web Analytics: a headless browser's page view and a client-side navigation, with referrer, UTM, device, browser and system, appear in `camp analytics`; no query secret, address or user agent.
//   Rolling releases (ship/rel): a deploy goes out in stages, both versions serve, a visitor's cookie keeps them on one version until the release ends, and a version that answers 5xx is rolled back.
//   Log drains (ship/rel): an HTTPS drain (the HMAC signature checked) and a TLS syslog drain (octet-counted frames) get build, runtime and request lines from a local receiver each.
// Slow (an install, seven builds, a browser, two roll-ups): CAMP_SLOW_TESTS=1 pnpm exec vitest run --no-file-parallelism e2e/phase-10.test.ts
//
// Where the test stands in for something real: the same stand-ins as phase-9.test.ts (documentation-range address, a forwarder for `camp`, the owner's setup done by the page's POST;
// requests to an app are sent from a container on the apps network, because Docker Desktop's published port closes connections at random; the browser dials Caddy's published port
// for every name). The drain receivers run on this machine under the name of the test certificate, which the server container resolves to the host (extra_hosts) and trusts
// (NODE_EXTRA_CA_CERTS), through a compose override file that is not part of the product. Plain HTTP only: a request's scheme is always http here, so the Secure flag of the
// protection cookie and an https X-Forwarded-Proto are not covered. Every request reaches the gate from one private address, so a country rule and the country of a page view cannot be
// tested (the page view's country is "unknown").

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const onHost = process.env.CAMP_E2E_ON_HOST === "1";
const stack = newStack(root, onHost);
const { names } = stack;
const tmp = mkdtempSync(join(tmpdir(), "nd-e2e10-"));
const configDir = join(tmp, "nd-config"); // the owner's login of its own: never the developer's
const email = { owner: "owner@example.test", member: "member@example.test", outsider: "outsider@example.test" };
const password = "correct horse battery staple";
const sharedPassword = "open sesame please";
const nodeImage = "node:24.23.0-bookworm-slim";
const installImage = "nd-install-test:ubuntu24"; // stack.ts builds it
const browserPath = findBrowser();
const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36"; // the analytics intake drops HeadlessChrome

interface Ran { code: number | null; stdout: string; stderr: string }
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
const doc = (r: Ran) => JSON.parse(r.stdout) as Json;
const events = (r: Ran) => r.stdout.split("\n").filter((l) => l.startsWith("{")).flatMap((l) => { try { return [JSON.parse(l) as { event: string; data: Json }]; } catch { return []; } });
const why = (r: Ran) => `exit ${r.code}\n--- stdout (tail)\n${r.stdout.slice(-1500)}\n--- stderr\n${r.stderr.slice(-1500)}`;
const ok = async (p: Promise<Ran>): Promise<Ran> => { const r = await p; expect(r.code, why(r)).toBe(0); return r; };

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

/** One GET to an app's address through Caddy from the container (so the address Caddy sees is the container's). */
const get = (host: string, path: string, headers: Record<string, string> = {}): Via => fetchVia(names, host, [{ path, headers }])[0]!;
const header = (r: Via, name: string): string => String(r.headers[name] ?? "");
const setCookies = (r: Via): string[] => ([] as string[]).concat(r.headers["set-cookie"] ?? []);
/** Asks until the answer is the wanted one: a policy change reaches the proxy within a moment, not before the command returns. */
async function seen(what: string, seconds: number, probe: () => Via, wanted: (r: Via) => boolean): Promise<Via> {
  let last: Via | undefined;
  try { return await until(what, seconds, () => { last = probe(); return wanted(last) && last; }); } catch (e) { throw new Error(`${(e as Error).message} Last answer: ${JSON.stringify(last)}`, { cause: e }); }
}

// ---- what the test made, for cleaning up: nothing else is touched ----
const appIds = new Set<string>();
let browser: ChildProcess | undefined;
const closers: (() => void)[] = [];

/** Removes what this run made on the Docker daemon and nothing else. Safe to run twice and with nothing there. */
function cleanUp() {
  browser?.kill();
  for (const c of closers) try { c(); } catch { /* already closed */ }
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

/** A file on the Docker daemon's side of the stack's folder (the installer container's and the VM's /tmp are the same place). */
function putFile(name: string, text: string) {
  if (onHost) { const r = spawnSync("sudo", ["tee", `${stack.hostDir}/${name}`], { input: text, encoding: "utf8" }); if (r.status !== 0) throw new Error(r.stderr); return; }
  const r = docker(["run", "--rm", "-i", "-v", "/tmp:/t", "alpine", "sh", "-c", `cat > /t/${stack.id}/${name}`], text);
  if (r.status !== 0) throw new Error(r.stderr);
}

slowDescribe("phase 10: protection, firewall, rolling releases, Web Analytics and log drains on one install", () => {
  let forwarder: { url: string; close: () => void } | undefined;
  let appHost = "", previewHost = "", relHost = "";
  const shop = ["--project", "shop"];
  const app = [...shop, "--app", "web"];
  const rel = ["--project", "ship", "--app", "rel"];
  const appDir = join(tmp, "web");
  const relDir = join(tmp, "rel");
  const cookies: Record<"owner" | "member" | "outsider", string> = { owner: "", member: "", outsider: "" };
  const base = (host: string) => `http://${host}:${stack.httpPort}`;
  const hostOfDeploy = (r: Ran) => new URL(events(r).findLast((e) => e.event === "deployed")!.data.url as string).host;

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

  /** Runs `fn` with a page of the one headless browser, which dials Caddy's published port for every name. */
  async function browse<T>(fn: (page: Awaited<ReturnType<typeof newPage>>) => Promise<T>): Promise<T> {
    if (!browser) {
      const profile = mkdtempSync(join(tmpdir(), "nd-e2e10-browser-"));
      closers.push(() => { try { rmSync(profile, { recursive: true, force: true }); } catch { /* still held; the system cleans the temp folder */ } });
      const launched = await launchBrowser(browserPath!, profile, ["--host-resolver-rules=MAP * 127.0.0.1"]);
      browser = launched.child;
      browserPort = launched.port;
    }
    const page = await newPage(browserPort);
    try { await page.send("Page.enable"); await page.send("Network.enable"); return await fn(page); } finally { page.close(); }
  }
  let browserPort = 0;
  const open = async (page: Awaited<ReturnType<typeof newPage>>, url: string) => { const loaded = page.once("Page.loadEventFired"); await page.send("Page.navigate", { url }); await loaded; };
  /** The text of the page, once `wanted` holds of it (a navigation in progress throws; that is asked again). */
  const textOf = (page: Awaited<ReturnType<typeof newPage>>, what: string, wanted: (t: string) => boolean, ms = 60_000) =>
    untilPage(async () => { try { const t = await page.eval<string>("location.pathname + ' ' + document.body.innerText"); return wanted(t) ? t : undefined; } catch { return undefined; } }, what, ms);

  step("1. install, the owner's login, two projects with an app each, a member and an outsider, the web app deployed (guide 2, 5, 6)", async () => {
    const first = stack.install(["--public-url", publicUrl]);
    expect(first.code, first.stderr.slice(-3000)).toBe(0);
    const setup = (first.json.setupUrl as string).split("#token=")[1]!;

    // The server container trusts the drains' test certificate and resolves its name to this machine: a compose override, applied before anything runs.
    putFile("drain-ca.pem", cert);
    putFile("compose.override.yml", `services:\n  server:\n    environment:\n      NODE_EXTRA_CA_CERTS: /drain-ca.pem\n    extra_hosts:\n      - "web-proj.example.test:host-gateway"\n    volumes:\n      - ${stack.hostDir}/drain-ca.pem:/drain-ca.pem:ro\n`);
    const compose = ["compose", "-p", stack.id, "--env-file", `${stack.hostDir}/opt/.env`, "-f", `${stack.hostDir}/opt/compose.yml`, "-f", `${stack.hostDir}/compose.override.yml`, "up", "-d", "--no-deps", "server"];
    const recreated = onHost ? spawnSync("sudo", ["docker", ...compose], { encoding: "utf8" })
      : docker(["run", "--rm", "-v", "/var/run/docker.sock:/var/run/docker.sock", "-v", `${stack.hostDir}:${stack.hostDir}`, installImage, "docker", ...compose]);
    expect(recreated.status, recreated.stderr).toBe(0);
    await until("the server to answer again", 120, async () => (await api("GET", "/v1/health")).json.status === "ok");

    const done = await api("POST", "/v1/auth/setup", { setupToken: setup, email: email.owner, password });
    expect(done.status, done.body).toBe(201);
    forwarder = await startForwarder(stack.httpPort, publicHost);
    server = forwarder.url;
    expect(docker(["run", "-d", "--name", names.client, "--network", names.apps, nodeImage, "sleep", "14400"]).status).toBe(0);
    const signIn = await api("POST", "/v1/auth/sign-in", { email: email.owner, password });
    expect(signIn.status, signIn.body).toBe(200);
    cookies.owner = cookieOf(signIn);
    const made = await api("POST", "/v1/tokens", { name: "owner-cli", scopes: ["deploy", "logs:read", "rollback", "members:manage"] }, cookies.owner);
    expect(made.status, made.body).toBe(201);
    await ok(nd(["login", server, "--token-stdin", "--json"], { input: made.json.secret as string }));

    for (const [name, slug, appName] of [["Shop", "shop", "web"], ["Ship", "ship", "rel"]] as const) {
      await ok(nd(["projects", "create", name, "--json"]));
      const created = await ok(nd(["apps", "create", appName, "--project", slug, "--json"]));
      appIds.add(doc(created).id as string);
    }
    // The member is on shop; the outsider is signed in to this Basecamp but on ship only.
    for (const [who, project, role] of [["member", "shop", "viewer"], ["outsider", "ship", "developer"]] as const) {
      const invite = doc(await ok(nd(["invites", "create", email[who], "--project", project, "--role", role, "--json"])));
      const accepted = await api("POST", "/v1/invites/accept", { token: (invite.link as string).split("#token=")[1]!, password });
      expect(accepted.status, accepted.body).toBe(201);
      cookies[who] = cookieOf(accepted);
    }

    cpSync(join(root, "e2e/fixtures/insights-app"), appDir, { recursive: true });
    writeFileSync(join(appDir, "index.html"), FIXTURE_PAGE);
    appHost = hostOfDeploy(await ok(nd(["deploy", appDir, ...app, "--json"])));
    expect((await seen("the app to answer", 60, () => get(appHost, "/"), (r) => r.status === 200)).body).toContain("largest paint");
  }, 40 * 60_000);

  step("2. protection by sign-in on a preview: a member gets through the dashboard's hop, a non-member does not, production stays public (10.2)", async () => {
    // New projects start with their previews protected by sign-in.
    expect(doc(await ok(nd(["protection", "show", ...shop, "--json"])))).toMatchObject({ mode: "previews", method: "signin", available: true });
    previewHost = hostOfDeploy(await ok(nd(["deploy", appDir, ...app, "--preview", "feature", "--json"])));
    expect(previewHost).not.toBe(appHost);
    expect(get(appHost, "/").status).toBe(200); // production is public

    // No cookie: a redirect to the dashboard's hop, naming the host, the scheme Caddy saw and the page asked for. Headers the client sends about itself change nothing.
    const first = await seen("the preview to send a visitor to sign in", 60, () => get(previewHost, "/", { "x-forwarded-proto": "https", "x-forwarded-host": "evil.example" }), (r) => r.status === 302);
    const hop = new URL(header(first, "location"));
    expect(hop.origin).toBe(publicUrl);
    expect(hop.pathname).toBe("/protection/hop");
    expect(Object.fromEntries(hop.searchParams)).toEqual({ host: previewHost, scheme: "http", to: "/" });
    expect(get(previewHost, "/", { cookie: "__basecamp_protection=forged" }).status).toBe(302);
    expect(fetchVia(names, previewHost, [{ path: "/", method: "POST", body: "{}" }])[0]!.status).toBe(401); // not a page: told to sign in, not redirected
    const hopPath = hop.pathname + hop.search;

    // Not signed in to Basecamp: to its login. Signed in but not on the project: turned away, and no code is made.
    const anonymous = await api("GET", hopPath);
    expect(anonymous.status).toBe(302);
    expect(String(anonymous.headers?.location)).toMatch(/^\/login\?next=/);
    const outsider = await api("GET", hopPath, undefined, cookies.outsider);
    expect(outsider.status, outsider.body).toBe(403);
    expect(outsider.body).toContain("not a member");
    expect(String(outsider.headers?.location ?? "")).toBe("");

    // A member (the viewer role is enough): sent back to the app's address with a code, which is traded for a host-only cookie.
    const member = await api("GET", hopPath, undefined, cookies.member);
    expect(member.status, member.body).toBe(302);
    const back = new URL(String(member.headers?.location));
    expect(back.host).toBe(previewHost);
    expect(back.pathname).toBe("/_basecamp/protection/callback");
    const callback = get(previewHost, back.pathname + back.search);
    expect(callback.status, JSON.stringify(callback)).toBe(302);
    expect(header(callback, "location")).toBe("/");
    const set = setCookies(callback).find((c) => c.startsWith("__basecamp_protection="))!;
    expect(set).toMatch(/HttpOnly/i);
    expect(set).toMatch(/SameSite=Lax/i);
    expect(set).not.toMatch(/Domain=/i); // this address only
    const through = get(previewHost, "/", { cookie: set.split(";")[0]! });
    expect(through.status).toBe(200);
    expect(through.body).toContain("largest paint");
    expect(get(previewHost, back.pathname + back.search).status).toBe(403); // the code worked once
    expect(get(appHost, "/", { cookie: set.split(";")[0]! }).status).toBe(200); // production never asked
  }, 20 * 60_000);

  step("3. protection by a shared password: a real browser types it in, wrong tries from one address are limited", async () => {
    await ok(nd(["protection", "set", ...shop, "--mode", "previews", "--method", "password", "--password-stdin", "--json"], { input: sharedPassword }));
    const asked = await seen("the preview to ask for the password", 60, () => get(previewHost, "/"), (r) => r.status === 302 && header(r, "location").startsWith("/_basecamp/protection/password"));
    expect(header(asked, "location")).toBe("/_basecamp/protection/password?to=%2F");
    expect(get(appHost, "/").status).toBe(200);

    if (browserPath) {
      await browse(async (page) => {
        await open(page, `${base(previewHost)}/`);
        expect(await page.eval<string>("location.pathname")).toBe("/_basecamp/protection/password");
        await page.eval(`document.getElementById("password").value = ${JSON.stringify(sharedPassword)}; document.querySelector("form").requestSubmit();`);
        const text = await textOf(page, "the app after the right password", (t) => t.startsWith("/ ") && t.includes("largest paint"));
        expect(text).toContain("largest paint");
        const cookie = (await page.send<{ cookies: { name: string; httpOnly: boolean }[] }>("Network.getCookies", { urls: [base(previewHost)] })).cookies.find((c) => c.name === "__basecamp_protection");
        expect(cookie).toMatchObject({ httpOnly: true });
      });
    } else console.warn("No Chrome, Edge or Chromium was found on this machine (set CAMP_TEST_BROWSER to its path): the password page was not driven by a browser.");

    // One address (this container) types wrong passwords: refused, then locked out, even for the right one.
    const form = (p: string) => ({ path: "/_basecamp/protection/password", method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `password=${encodeURIComponent(p)}&to=%2F` });
    const wrong = fetchVia(names, previewHost, Array.from({ length: 14 }, () => form("not the password"))).map((r) => r.status);
    expect(wrong[0]).toBe(401);
    expect(wrong.at(-1)).toBe(429);
    expect(wrong.indexOf(429)).toBeGreaterThanOrEqual(9);
    expect(wrong.slice(wrong.indexOf(429)).every((s) => s === 429)).toBe(true);
    expect(fetchVia(names, previewHost, [form(sharedPassword)])[0]!.status).toBe(429);
    expect(get(appHost, "/").status).toBe(200); // production still public
  }, 20 * 60_000);

  step("4. a deploy of a protected app keeps it protected: production under `all` and the preview, redeployed (10.5's fix to the gate)", async () => {
    await ok(nd(["protection", "set", ...shop, "--mode", "all", "--method", "signin", "--json"]));
    const hopFor = (host: string) => `/protection/hop?host=${encodeURIComponent(host)}&scheme=http&to=%2F`;
    const gated = async (host: string) => {
      const r = await seen(`${host} to send a visitor to sign in`, 60, () => get(host, "/"), (x) => x.status === 302);
      expect(new URL(header(r, "location")).pathname).toBe("/protection/hop");
      // And a member still gets in: the gate lets the right cookie through after a deploy.
      const hop = await api("GET", hopFor(host), undefined, cookies.member);
      expect(hop.status, hop.body).toBe(302);
      const back = new URL(String(hop.headers?.location));
      const cb = get(host, back.pathname + back.search);
      expect(cb.status).toBe(302);
      const c = setCookies(cb).find((x) => x.startsWith("__basecamp_protection="))!.split(";")[0]!;
      expect(get(host, "/", { cookie: c }).status).toBe(200);
    };
    await gated(appHost);
    await gated(previewHost);

    expect(hostOfDeploy(await ok(nd(["deploy", appDir, ...app, "--json"])))).toBe(appHost);
    await gated(appHost);
    expect(hostOfDeploy(await ok(nd(["deploy", appDir, ...app, "--preview", "feature", "--json"])))).toBe(previewHost);
    await gated(previewHost);
    await gated(appHost);

    await ok(nd(["protection", "set", ...shop, "--mode", "previews", "--json"]));
    await seen("production to be public again", 60, () => get(appHost, "/"), (r) => r.status === 200);
  }, 40 * 60_000);

  step("5. the firewall: a deny rule, a rate limit that answers 429 and recovers, and attack challenge mode that a real browser passes and a plain client does not (10.3)", async () => {
    await ok(nd(["firewall", "rules", "add", "no blocked", "--action", "deny", "--when", "path starts_with /blocked", ...shop, "--json"]));
    await ok(nd(["firewall", "rules", "add", "slow items", "--action", "rate_limit", "--when", "path starts_with /items/", "--requests", "5", "--window", "15", ...shop, "--json"]));
    expect(doc(await ok(nd(["firewall", "show", ...shop, "--json"]))).rules.map((r: Json) => r.name)).toEqual(["no blocked", "slow items"]);

    const denied = await seen("the deny rule to apply", 60, () => get(appHost, "/blocked/page"), (r) => r.status === 403);
    expect(denied.status).toBe(403);
    expect(get(appHost, "/").status).toBe(200);

    const burst = fetchVia(names, appHost, Array.from({ length: 7 }, () => ({ path: "/items/1" })));
    expect(burst.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 429, 429]);
    expect(Number(header(burst[5]!, "retry-after"))).toBeGreaterThan(0);
    expect(get(appHost, "/").status).toBe(200); // other paths are not counted
    await seen("the rate limit to recover", 60, () => get(appHost, "/items/1"), (r) => r.status === 200);

    const traffic = await until("the firewall's counts", 180, async () => { const t = doc(await ok(nd(["firewall", "traffic", ...shop, "--range", "1h", "--json"]))); return t.totals.deny >= 1 && t.totals.rateLimit >= 2 && t; });
    expect(traffic.rules.map((r: Json) => r.name)).toEqual(expect.arrayContaining(["no blocked", "slow items"]));

    await ok(nd(["firewall", "attack", "on", ...shop, "--json"]));
    const plain = await seen("attack challenge mode to turn a plain client away", 60, () => get(appHost, "/"), (r) => r.status === 403 && r.body.includes("Checking your browser"));
    expect(plain.body).not.toContain("largest paint");
    if (browserPath) {
      await browse(async (page) => {
        await open(page, `${base(appHost)}/products/7`);
        const text = await textOf(page, "the challenge to be passed and the app shown", (t) => t.includes("largest paint"));
        expect(text.startsWith("/products/7 ")).toBe(true);
        expect(await page.eval<string>("document.cookie")).toBe(""); // the pass is HttpOnly
        await open(page, `${base(appHost)}/other`); // the browser holds the pass now
        expect(await textOf(page, "a second page without a challenge", (t) => !t.includes("Checking your browser"))).toContain("not found");
      });
    } else console.warn("No Chrome, Edge or Chromium was found on this machine (set CAMP_TEST_BROWSER to its path): the challenge was not passed by a browser.");
    expect(get(appHost, "/").status).toBe(403); // the plain client is still turned away
    await ok(nd(["firewall", "attack", "off", ...shop, "--json"]));
    await seen("attack challenge mode to end", 60, () => get(appHost, "/"), (r) => r.status === 200);
    for (const rule of ["no blocked", "slow items"]) await ok(nd(["firewall", "rules", "rm", rule, "--yes", ...shop, "--json"]));
    await seen("the deny rule to end", 60, () => get(appHost, "/blocked/page"), (r) => r.status === 404);
  }, 20 * 60_000);

  step("6. Web Analytics: a headless browser's page view and a client-side navigation are counted with the referrer, UTM, device, browser and system (10.6)", async () => {
    if (!browserPath) { console.warn("No Chrome, Edge or Chromium was found on this machine (set CAMP_TEST_BROWSER to its path): the Web Analytics half of phase 10 did not run."); return; }
    expect(doc(await ok(nd(["analytics", ...app, "--json"]))).enabled).toBe(false);
    await ok(nd(["analytics", "on", ...app, "--json"]));
    await browse(async (page) => {
      await page.send("Emulation.setUserAgentOverride", { userAgent: CHROME });
      await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, mobile: false, deviceScaleFactor: 1 });
      const loaded = page.once("Page.loadEventFired");
      await page.send("Page.navigate", { url: `${base(appHost)}/products/42?utm_source=News&utm_medium=email&secret=1`, referrer: "http://www.news.example/story?x=1" });
      await loaded;
      await sleep(1500);
      await page.eval(`history.pushState({}, "", "/docs/intro?q=1")`);
      await sleep(1500);
      expect(await page.eval<{ cookie: string; storage: number }>(`({ cookie: document.cookie, storage: localStorage.length + sessionStorage.length })`)).toEqual({ cookie: "", storage: 0 });
      await page.send("Page.navigate", { url: "about:blank" });
    });
    // The views are rolled up every two minutes.
    const a = await until("the page views to be rolled up", 360, async () => { const r = doc(await ok(nd(["analytics", ...app, "--range", "7d", "--json"]))); return r.totals.pageViews >= 2 && r; });
    expect(a.enabled).toBe(true);
    expect(a.totals).toMatchObject({ visitors: 1, pageViews: 2 });
    expect(a.pages.map((p: Json) => p.value).sort()).toEqual(["/docs/intro", "/products/42"]);
    expect(a.referrers).toHaveLength(2); // the landing page came from news.example; the navigation inside the app has no referrer
    expect(a.referrers).toEqual(expect.arrayContaining([expect.objectContaining({ value: "news.example", pageViews: 1 }), expect.objectContaining({ value: null, pageViews: 1 })]));
    expect(a.utmSources).toEqual([expect.objectContaining({ value: "news", pageViews: 1 })]);
    expect(a.utmMediums).toEqual([expect.objectContaining({ value: "email", pageViews: 1 })]);
    expect(a.devices).toEqual([expect.objectContaining({ value: "desktop", pageViews: 2 })]);
    expect(a.browsers).toEqual([expect.objectContaining({ value: "Chrome", pageViews: 2 })]);
    expect(a.systems).toEqual([expect.objectContaining({ value: "Windows", pageViews: 2 })]);
    expect(a.countries).toEqual([expect.objectContaining({ value: null, pageViews: 2 })]); // the visitor's address is private here: no country
    expect(JSON.stringify(a)).not.toMatch(/secret|HeadlessChrome|Mozilla|127\.0\.0\.1/);
    expect(doc(await ok(nd(["analytics", "--account", "--json"]))).projects).toEqual([expect.objectContaining({ projectSlug: "shop", pageViews: 2 })]);
  }, 25 * 60_000);

  /** The request bodies of the drains' receivers, once there are as many as `wanted`. */
  let https: Awaited<ReturnType<typeof startHttpsReceiver>>;
  let syslog: Awaited<ReturnType<typeof startSyslogTls>>;
  let signingSecret = "";

  step("7. log drains: an HTTPS receiver (signed) and a TLS syslog receiver get the build, runtime and request lines of an app (10.8)", async () => {
    https = await startHttpsReceiver([200], { bind: "0.0.0.0" });
    syslog = await startSyslogTls("0.0.0.0");
    closers.push(() => void https.close(), () => void syslog.close());
    await ok(nd(["notify", "settings", "--allow-private-targets", "--json"])); // the receivers are on this machine's address, which is private to the server

    const added = doc(await ok(nd(["drains", "add", "archive", "--type", "https", "--url", https.url, "--projects", "ship", "--json"])));
    signingSecret = added.signingSecret as string;
    expect(signingSecret).toMatch(/\S{16,}/);
    await ok(nd(["drains", "add", "syslog", "--type", "syslog", "--host", syslog.host, "--port", String(syslog.port), "--projects", "ship", "--json"]));
    expect(doc(await ok(nd(["drains", "test", "archive", "--json"])))).toMatchObject({ ok: true });
    expect(doc(await ok(nd(["drains", "test", "syslog", "--json"])))).toMatchObject({ ok: true });

    cpSync(join(root, "e2e/fixtures/release-app"), relDir, { recursive: true });
    writeFileSync(join(relDir, "version.txt"), "v1");
    relHost = hostOfDeploy(await ok(nd(["deploy", relDir, ...rel, "--json"])));
    expect((await seen("the app to answer", 60, () => get(relHost, "/"), (r) => r.status === 200)).body).toBe("v1");
    fetchVia(names, relHost, [{ path: "/" }, { path: "/work" }, { path: "/missing" }]);

    const sources = () => new Set(https.lines().map((l) => l.source));
    await until("every source to reach the HTTPS receiver", 120, () => ["build", "runtime", "request"].every((s) => sources().has(s as never)));
    for (const l of https.lines().filter((x) => x.app === "rel")) expect(l).toMatchObject({ project: "ship", app: "rel", environment: "production" });
    const runtime = () => https.lines().filter((l) => l.source === "runtime").map((l) => String(l.message));
    await until(`the runtime line to arrive (saw ${JSON.stringify(runtime().slice(0, 8))})`, 60, () => runtime().some((m) => m.includes("served GET / as v1")));
    await until("the request line to arrive", 60, () => https.lines().some((l) => l.source === "request" && l.path === "/missing" && l.status === 404));
    expect(https.hits.length).toBeGreaterThan(0);
    for (const h of https.hits) {
      expect(h.headers["x-basecamp-signature"], h.path).toBe(`sha256=${createHmac("sha256", signingSecret).update(h.body).digest("hex")}`); // over the exact bytes received
      expect(h.headers["user-agent"]).toBe("NomadBasecamp-LogDrain");
    }

    await until("the syslog receiver to get the request and runtime lines", 120, () => syslog.messages.some((m) => / GET \/missing 404$/.test(m)) && syslog.messages.some((m) => m.includes("served GET / as v1")));
    for (const m of syslog.messages) expect(m).toMatch(/^<\d+>1 \d{4}-\d\d-\d\dT[\d:.]+Z basecamp \S+ - (build|runtime|request) \[basecamp@32473 project="/); // RFC 5424, framed with its length (the receiver's parser would have broken otherwise)
    expect(syslog.messages.some((m) => /^<\d+>1 \S+ basecamp rel - build /.test(m))).toBe(true);
    expect(doc(await ok(nd(["drains", "list", "--json"]))).items.map((d: Json) => [d.name, d.status.sentLines > 0, d.status.droppedLines])).toEqual(expect.arrayContaining([["archive", true, 0], ["syslog", true, 0]]));
  }, 40 * 60_000);

  const release = async () => (doc(await ok(nd(["rollout", "list", ...rel, "--json"]))).items as Json[])[0]!;
  const visitors = (n: number, path = "/", headers: Record<string, string> = {}) => fetchVia(names, relHost, Array.from({ length: n }, () => ({ path, headers })));
  const releaseCookie = (r: Via) => setCookies(r).find((c) => c.startsWith("nd_release="))?.split(";")[0] ?? "";
  const deployRel = async (version: string) => { writeFileSync(join(relDir, "version.txt"), version); await ok(nd(["deploy", relDir, ...rel, "--json"])); };

  step("8. a rolling release advances by itself, keeps a visitor on one version, and ends on the new one (10.5)", async () => {
    expect(doc(await ok(nd(["rollout", "settings", ...rel, "--json"]))).enabled).toBe(false);
    await ok(nd(["rollout", "settings", ...rel, "--enable", "--auto", "--stages", "50:1,90:1", "--json"]));
    await deployRel("v2");

    const first = await release();
    expect(first).toMatchObject({ status: "progressing", percent: 50, stageIndex: 0 });
    // Looked at for up to a minute: if both versions never show, the split is not in the proxy.
    let sample = visitors(40);
    for (let i = 0; i < 12 && new Set(sample.map((r) => r.body)).size < 2; i++) { await sleep(5000); sample = visitors(40); }
    expect(new Set(sample.map((r) => r.body))).toEqual(new Set(["v1", "v2"])); // both versions serve
    const keep = { v1: sample.find((r) => r.body === "v1")!, v2: sample.find((r) => r.body === "v2")! };
    expect(releaseCookie(keep.v1)).toMatch(/^nd_release=\S+/);
    expect(releaseCookie(keep.v1)).not.toBe(releaseCookie(keep.v2));
    const same = (v: "v1" | "v2") => visitors(20, "/", { cookie: releaseCookie(keep[v]) }).every((r) => r.body === v);
    expect(same("v1") && same("v2")).toBe(true); // a visitor stays on the version they were first sent to

    await until("the second stage", 180, async () => (await release()).stageIndex === 1);
    expect((await release()).percent).toBe(90);
    expect(same("v1") && same("v2")).toBe(true); // across stages too
    const done = await until("the release to complete", 240, async () => { const r = await release(); return r.status === "completed" && r; });
    expect(done.percent).toBe(100);
    expect(visitors(20).every((r) => r.body === "v2")).toBe(true);
    expect(visitors(10, "/", { cookie: releaseCookie(keep.v1) }).every((r) => r.body === "v2")).toBe(true); // coming back after the release: the new version
  }, 30 * 60_000);

  step("9. a new version that answers 5xx is rolled back by itself (10.5)", async () => {
    await ok(nd(["rollout", "settings", ...rel, "--stages", "50:5,90:5", "--json"]));
    await deployRel("v3-bad");
    expect(await release()).toMatchObject({ status: "progressing", percent: 50 });
    // Each fresh visitor is sent to one version or the other; the bad one answers 500 to /work.
    const answers = visitors(100, "/work").map((r) => r.status);
    expect(answers).toContain(200);
    expect(answers).toContain(500);
    const rolled = await until("the 5xx rule to roll the release back", 180, async () => { const r = await release(); return r.status === "rolled_back" && r; });
    expect(rolled.reason).toBeTruthy();
    expect(rolled.errors).toBeGreaterThanOrEqual(20);
    expect(rolled.percent).toBe(0);
    const after = visitors(30);
    expect(after.every((r) => r.body === "v2")).toBe(true); // everyone is back on the version that was serving
    expect(visitors(10, "/work").every((r) => r.status === 200)).toBe(true);
  }, 30 * 60_000);
});
