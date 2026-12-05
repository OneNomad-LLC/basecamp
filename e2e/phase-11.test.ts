import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { slowDescribe } from "../apps/server/test/slow.ts";
import { docker, newStack, publicHost, sleep, until, viaHttps, type SecureAnswer } from "../apps/server/test/stack.ts";

// The end-to-end test of phase 11 (task 11.5): custom domains, on one real install made by the real installer in domain mode, with the real `camp` and a real Caddy:
//   Apex and www: `camp domains add example.com --www apex-to-www` is pending while DNS has nothing, verifies itself once the records exist (nothing presses Verify), and Caddy
//     answers the apex with a 308 to the www that keeps the path and the query; the www serves the app.
//   Branch domain: `--branch develop` serves the develop preview and follows each deploy of it; production is untouched.
//   Self-checks: a verified domain whose record is changed is flagged ("invalid configuration"), keeps serving, and clears again when the record is back, one event each way.
//   Wildcard: `*.<name>` serves two names one label deep, each with its own certificate made on its first visit; a name two labels deep gets none.
// Slow (an install and four builds): CAMP_SLOW_TESTS=1 pnpm exec vitest run --no-file-parallelism e2e/phase-11.test.ts
//
// Where the test stands in for something real:
//   - TLS: Caddy's own authority (CAMP_TLS_ISSUER=internal), as apps/server/test/install.domain.e2e.test.ts does, because a test has no public DNS and must not ask a real authority
//     for anything. The certificate IS verified, against the root of that authority and for the name asked for.
//   - DNS: the server's checker resolves with the machine's resolver, so the test runs a small DNS server of its own (a node container on the stack's admin network, answering from a
//     JSON file the test rewrites) and gives the server container `dns:` through a compose override, which is not part of the product. This exercises the real checker and the real
//     resolver; the seam of apps/server/test/domains.test.ts (an injected resolver) is not reachable in a container.
//   - Every request goes to Caddy's published HTTPS port on this machine with the name as server name and Host header; the made-up names never resolve outside the DNS server above.
//   - `camp` reaches the server through a local forwarder that speaks https to Caddy (it cannot set a Host header or trust the test authority).
//   - Not covered: a public authority, real DNS, the rate limit of wildcards (apps/server/test/domain-wildcard.test.ts), notification delivery (the events are checked in the database).

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const onHost = process.env.CAMP_E2E_ON_HOST === "1";
const stack = newStack(root, onHost);
const { names } = stack;
const tmp = mkdtempSync(join(tmpdir(), "nd-e2e11-"));
const configDir = join(tmp, "nd-config");
const email = "owner@example.test";
const password = "correct horse battery staple";
const nodeImage = "node:24.23.0-bookworm-slim";
const dnsName = `${stack.id}-dns`;
const dnsAddress = `${stack.adminNet}.4`;
const serverDomain = `${stack.id}.example.test`;
const base = `${stack.id}-site.net`; // the customer's apex; the www, beta and wildcard names are under it
const www = `www.${base}`, beta = `beta.${base}`, wild = `*.${base}`;

interface Ran { code: number | null; stdout: string; stderr: string }
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
const doc = (r: Ran) => JSON.parse(r.stdout) as Json;
const events = (r: Ran) => r.stdout.split("\n").filter((l) => l.startsWith("{")).flatMap((l) => { try { return [JSON.parse(l) as { event: string; data: Json }]; } catch { return []; } });
const why = (r: Ran) => `exit ${r.code}\n--- stdout (tail)\n${r.stdout.slice(-1500)}\n--- stderr\n${r.stderr.slice(-1500)}`;
const ok = async (p: Promise<Ran>): Promise<Ran> => { const r = await p; expect(r.code, why(r)).toBe(0); return r; };
const sql = (q: string) => docker(["exec", names.postgres, "psql", "-U", "nomad", "-d", "nomad", "-tAc", q]).stdout.trim();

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

let ca = "";
/** One request over HTTPS to `host` through Caddy's published port, the certificate checked against the test authority. A connection Docker Desktop drops is asked again; an answer never is. */
async function visit(host: string, path: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<SecureAnswer> {
  let a: SecureAnswer = { body: "" };
  for (let i = 0; i < 4; i++) {
    a = await viaHttps(stack.httpsPort, host, path, ca, o);
    if (!a.error || !["ECONNRESET", "ECONNREFUSED", "EPIPE"].includes(a.error)) return a;
    await sleep(500);
  }
  return a;
}
/** Asks until the answer is the wanted one, and says what the last one was when it never is. */
async function seen(what: string, seconds: number, probe: () => Promise<SecureAnswer>, wanted: (a: SecureAnswer) => boolean): Promise<SecureAnswer> {
  let last: SecureAnswer | undefined;
  try { return await until(what, seconds, async () => { last = await probe(); return wanted(last) && last; }); } catch (e) { throw new Error(`${(e as Error).message} Last answer: ${JSON.stringify({ ...last, headers: undefined })}`, { cause: e }); }
}
const serves = (host: string, text: string, seconds = 120) => seen(`${host} to serve "${text}"`, seconds, () => visit(host, "/"), (a) => a.status === 200 && a.body.includes(text));

/** An address on this machine that forwards to Caddy's HTTPS port as the dashboard's name, so the real `camp` (plain http, no Host header, no trust in the test authority) can reach the server. */
async function startHttpsForwarder(): Promise<{ url: string; close: () => void }> {
  const s = http.createServer((req, res) => {
    const up = https.request({ host: "127.0.0.1", port: stack.httpsPort, path: req.url, method: req.method, headers: { ...req.headers, host: serverDomain }, servername: serverDomain, ca, agent: false }, (r) => { res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res); });
    up.on("error", () => res.destroy());
    res.on("close", () => up.destroy());
    req.pipe(up);
  });
  await new Promise<void>((done) => s.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${(s.address() as { port: number }).port}`, close: () => { s.closeAllConnections(); s.close(); } };
}

/** A file on the Docker daemon's side of the stack's folder (the installer container's and the VM's /tmp are the same place). */
function putFile(name: string, text: string) {
  if (onHost) { const r = spawnSync("sudo", ["tee", `${stack.hostDir}/${name}`], { input: text, encoding: "utf8" }); if (r.status !== 0) throw new Error(r.stderr); return; }
  const r = docker(["run", "--rm", "-i", "-v", "/tmp:/t", "alpine", "sh", "-c", `cat > /t/${stack.id}/${name}`], text);
  if (r.status !== 0) throw new Error(r.stderr);
}
const setZone = (zone: Record<string, string>) => putFile("zone.json", JSON.stringify(zone));

// A UDP DNS server: an A record for each name in zone.json (read again at every question; "*.name" answers any one label below it), NXDOMAIN for the rest, an empty answer for other types of a name that exists.
const dnsScript = `
const dgram = require("node:dgram"), fs = require("node:fs");
const s = dgram.createSocket("udp4");
s.on("message", (m, r) => {
  let i = 12; const labels = [];
  while (m[i]) { labels.push(m.toString("latin1", i + 1, i + 1 + m[i])); i += m[i] + 1; }
  const type = m.readUInt16BE(i + 1), name = labels.join(".").toLowerCase();
  let zone = {}; try { zone = JSON.parse(fs.readFileSync("/z/zone.json", "utf8")); } catch {}
  const ip = zone[name] ?? zone["*." + labels.slice(1).join(".").toLowerCase()];
  const head = Buffer.from(m.subarray(0, 12)), question = m.subarray(12, i + 5);
  head.writeUInt16BE(0x8580 | (ip ? 0 : 3), 2); head.writeUInt16BE(1, 4); head.writeUInt16BE(ip && type === 1 ? 1 : 0, 6); head.writeUInt16BE(0, 8); head.writeUInt16BE(0, 10);
  const answer = ip && type === 1 ? Buffer.concat([Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 5, 0, 4]), Buffer.from(ip.split(".").map(Number))]) : Buffer.alloc(0);
  s.send(Buffer.concat([head, question, answer]), r.port, r.address);
});
s.bind(53);
`;

const listens = (text: string) => `FROM busybox:1.36\nRUN mkdir /www && echo "${text}" > /www/index.html\nENV PORT=8080\nEXPOSE 8080\nCMD ["sh", "-c", "exec httpd -f -p $PORT -h /www"]\n`;

const appIds = new Set<string>();
const closers: (() => void)[] = [];
function cleanUp() {
  for (const c of closers) try { c(); } catch { /* already closed */ }
  docker(["rm", "-f", names.server]); // the server first, so it cannot start a build or a container while the rest goes
  const onNets = [names.apps, `${stack.id}-build`].flatMap((n) => docker(["ps", "-aq", "--filter", `network=${n}`]).stdout.split(/\s+/).filter(Boolean));
  const byApp = [...appIds].flatMap((id) => docker(["ps", "-aq", "--filter", `label=dev.nomad-deploy.app=${id}`]).stdout.split(/\s+/).filter(Boolean));
  const all = [...new Set([...onNets, ...byApp])];
  if (all.length) docker(["rm", "-f", ...all]);
  docker(["rm", "-f", dnsName]);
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

slowDescribe("phase 11: custom domains (apex and www, a branch, self-checks, a wildcard) on one install", () => {
  let forwarder: { url: string; close: () => void } | undefined;
  const target = ["--project", "shop", "--app", "web"];
  const srcDir = join(tmp, "web");
  let cookie = "";
  const domains = async () => (doc(await ok(nd(["domains", "list", ...target, "--json"]))).items as Json[]);
  const domainOf = async (hostname: string) => (await domains()).find((d) => d.hostname === hostname)!;
  const deploy = async (text: string, extra: string[] = []) => {
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(join(srcDir, "Dockerfile"), listens(text));
    return ok(nd(["deploy", srcDir, ...target, ...extra, "--json"]));
  };
  const api = (method: string, path: string, body?: unknown) =>
    visit(serverDomain, path, { method, headers: { origin: `https://${serverDomain}`, "content-type": "application/json", ...(cookie && { cookie }) }, ...(body !== undefined && { body: JSON.stringify(body) }) });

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

  step("1. install in domain mode, a DNS server of the test's own, the owner, an app with production live", async () => {
    const first = stack.install(["--public-url", `https://${serverDomain}`, "--server-ip", publicHost], { CAMP_TLS_ISSUER: "internal" });
    expect(first.code, first.stderr.slice(-3000)).toBe(0);
    expect(first.json).toMatchObject({ mode: "domain", tlsIssuer: "internal" });
    ca = docker(["exec", names.caddy, "cat", "/data/caddy/pki/authorities/local/root.crt"]).stdout;
    expect(ca).toContain("BEGIN CERTIFICATE");

    // The DNS server, on the admin network at a fixed address, and the server container pointed at it (a compose override, applied before anything runs).
    setZone({});
    putFile("dns.js", dnsScript);
    const dns = docker(["run", "-d", "--name", dnsName, "--network", `${stack.id}_admin`, "--ip", dnsAddress, "-v", `${stack.hostDir}:/z:ro`, nodeImage, "node", "/z/dns.js"]);
    expect(dns.status, dns.stderr).toBe(0);
    putFile("compose.override.yml", `services:\n  server:\n    dns:\n      - ${dnsAddress}\n`);
    const compose = ["compose", "-p", stack.id, "--env-file", `${stack.hostDir}/opt/.env`, "-f", `${stack.hostDir}/opt/compose.yml`, "-f", `${stack.hostDir}/compose.override.yml`, "up", "-d", "--no-deps", "server"];
    const recreated = onHost ? spawnSync("sudo", ["docker", ...compose], { encoding: "utf8" })
      : docker(["run", "--rm", "-v", "/var/run/docker.sock:/var/run/docker.sock", "-v", `${stack.hostDir}:${stack.hostDir}`, "nd-install-test:ubuntu24", "docker", ...compose]);
    expect(recreated.status, recreated.stderr).toBe(0);
    await until("the server to answer again", 120, async () => (await visit(serverDomain, "/v1/health")).status === 200);

    const setup = (first.json.setupUrl as string).split("#token=")[1]!;
    const done = await api("POST", "/v1/auth/setup", { setupToken: setup, email, password });
    expect(done.status, done.body).toBe(201);
    cookie = (done.headers?.["set-cookie"] as unknown as string[]).map((c) => c.split(";")[0]).join("; ");
    const made = await api("POST", "/v1/tokens", { name: "owner-cli", scopes: ["deploy", "logs:read", "rollback", "domains"] });
    expect(made.status, made.body).toBe(201);
    forwarder = await startHttpsForwarder();
    await ok(nd(["login", forwarder.url, "--token-stdin", "--json"], { input: (JSON.parse(made.body) as Json).secret as string }));

    await ok(nd(["projects", "create", "Shop", "--json"]));
    appIds.add(doc(await ok(nd(["apps", "create", "web", "--project", "shop", "--json"]))).id as string);
    await ok(nd(["protection", "set", "--mode", "off", "--project", "shop"])); // a branch domain is protected like a preview: this test is about domains
    const live = await deploy("production one");
    expect(events(live).findLast((e) => e.event === "deployed")).toBeDefined();
  }, 40 * 60_000);

  step("2. an apex and its www are added with no DNS, stay pending, and verify themselves when the records appear", async () => {
    const added = doc(await ok(nd(["domains", "add", base, "--www", "apex-to-www", ...target, "--json"])));
    expect(added).toMatchObject({ hostname: base, status: "pending", record: { type: "A", value: publicHost }, redirect: { to: www, status: 308 } });
    expect(added.companion).toMatchObject({ hostname: www, status: "pending", redirect: null });

    // The checker looks within half a minute; DNS has nothing, so both stay pending and the check says why.
    const checked = await until("the first check of both names", 90, async () => { const l = await domains(); return l.every((d) => d.check) && l; });
    for (const d of checked) { expect(d.status).toBe("pending"); expect(d.check.passed).toBe(false); }

    // The records appear. Nothing presses Verify: the checker does, within its minute.
    setZone({ [base]: publicHost, [www]: publicHost });
    await until("both names to verify themselves", 180, async () => (await domains()).every((d) => d.status === "verified"));
    for (const d of await domains()) expect(d.check.passed).toBe(true);
    expect(sql(`select count(*) from audit_event where action = 'domain.verify' and detail->>'automatic' = 'true'`)).toBe("2");
  }, 8 * 60_000);

  step("3. the www serves the app over HTTPS and the apex is redirected by Caddy, keeping the path and the query", async () => {
    const served = await serves(www, "production one");
    expect(served.cert?.names).toBe(`DNS:${www}`);
    expect(served.cert?.issuer).toMatch(/Caddy Local Authority/);

    const r = await seen("the apex to redirect", 120, () => visit(base, "/docs/a%20b?x=1&y=two"), (a) => a.status === 308);
    expect(r.headers?.location).toBe(`https://${www}/docs/a%20b?x=1&y=two`);
    expect(r.cert?.names).toBe(`DNS:${base}`);
    expect(r.body).not.toContain("production one"); // the app was never reached

    // The redirect is changed by `domains update`: 301 now, the apex serves the app with --serve, and the redirect comes back.
    await ok(nd(["domains", "update", base, "--status", "301", ...target]));
    expect((await seen("a 301", 60, () => visit(base, "/p?q=1"), (a) => a.status === 301)).headers?.location).toBe(`https://${www}/p?q=1`);
    await ok(nd(["domains", "update", base, "--serve", ...target]));
    await serves(base, "production one", 60);
    await ok(nd(["domains", "update", base, "--redirect-to", www, ...target]));
    await seen("a 308 again", 60, () => visit(base, "/"), (a) => a.status === 308);
  }, 6 * 60_000);

  step("4. a branch domain shows the develop preview and follows each deploy of it; production is untouched", async () => {
    setZone({ [base]: publicHost, [www]: publicHost, [beta]: publicHost });
    const added = doc(await ok(nd(["domains", "add", beta, "--branch", "develop", ...target, "--json"])));
    expect(added).toMatchObject({ hostname: beta, status: "pending", branch: "develop" });
    await until("the branch domain to verify itself", 180, async () => (await domainOf(beta)).status === "verified");

    await deploy("preview one", ["--preview", "develop"]);
    expect((await serves(beta, "preview one")).cert?.names).toBe(`DNS:${beta}`);
    await deploy("preview two", ["--preview", "develop"]);
    await serves(beta, "preview two");
    expect((await visit(www, "/")).body).toContain("production one");
    expect((await domainOf(beta)).branch).toBe("develop");
  }, 15 * 60_000);

  step("5. a verified domain whose record changes is flagged, keeps serving, and clears when the record is back (one event each way)", async () => {
    const wrong = "198.51.100.7";
    const checkAgain = () => sql(`update domain set last_checked_at = now() - interval '2 hours' where hostname = '${www}'`); // a verified domain is checked hourly: ask for the next pass now
    setZone({ [base]: publicHost, [www]: wrong, [beta]: publicHost });
    checkAgain();
    const flagged = await until("the www to be flagged", 120, async () => { const d = await domainOf(www); return d.misconfiguredSince ? d : false; });
    expect(flagged).toMatchObject({ status: "verified" });
    expect(flagged.check.found).toEqual([`A ${wrong}`]);
    const listed = await ok(nd(["domains", "list", ...target]));
    expect(listed.stdout).toContain("invalid configuration");
    expect(listed.stdout).toContain("Invalid configuration:");
    expect((await visit(www, "/")).body).toContain("production one"); // the route stays
    const count = (type: string) => sql(`select count(*) from app_event where type = '${type}' and detail->>'hostname' = '${www}'`);
    expect(count("domain.misconfigured")).toBe("1");

    setZone({ [base]: publicHost, [www]: publicHost, [beta]: publicHost });
    checkAgain();
    await until("the www to be clear again", 120, async () => !(await domainOf(www)).misconfiguredSince);
    expect(count("domain.recovered")).toBe("1");
    expect(count("domain.misconfigured")).toBe("1"); // not written again while it stayed wrong
  }, 8 * 60_000);

  step("6. a wildcard serves two names one label deep, a certificate for each made on its first visit, and nothing two labels deep", async () => {
    setZone({ [base]: publicHost, [www]: publicHost, [beta]: publicHost, [wild]: publicHost });
    const added = doc(await ok(nd(["domains", "add", wild, ...target, "--json"])));
    expect(added).toMatchObject({ hostname: wild, status: "pending", record: { type: "A", name: wild, value: publicHost } });
    await until("the wildcard to verify itself (a name made up under it must resolve)", 180, async () => (await domainOf(wild)).status === "verified");

    const one = `shop.${base}`, two = `blog.${base}`;
    const a = await serves(one, "production one", 60);
    const b = await serves(two, "production one", 60);
    expect(a.cert?.names).toBe(`DNS:${one}`);
    expect(b.cert?.names).toBe(`DNS:${two}`);
    expect(a.cert?.issuer).toMatch(/Caddy Local Authority/);
    expect(a.cert?.serial).not.toBe(b.cert?.serial);
    expect((await visit(one, "/")).cert?.serial).toBe(a.cert?.serial); // the second visit uses the certificate the first made
    // A domain of its own still wins over the wildcard: beta is the develop preview, not production.
    expect((await visit(beta, "/")).body).toContain("preview two");
    // Two labels deep is not covered: the server says no to the certificate, so the handshake fails.
    expect((await visit(`x.${one}`, "/")).error).toBeDefined();
  }, 8 * 60_000);
});
