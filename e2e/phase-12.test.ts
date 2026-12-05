import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { fakeCloudflare, fakeDigitalOcean, fakePorkbun, type FakeProvider } from "../apps/server/test/dns-fakes.ts";
import { slowDescribe } from "../apps/server/test/slow.ts";
import { docker, newStack, publicHost, sleep, until, viaHttps, type SecureAnswer } from "../apps/server/test/stack.ts";
import { vercelExport } from "../apps/server/test/zone-fixtures.ts";

// The end-to-end test of phase 12 (task 12.5): DNS in the app, on one real install made by the real installer in domain mode, with the real `camp`:
//   Connect: DigitalOcean, Porkbun and Cloudflare each with a token read from standard input; the zones of each are listed (a Porkbun zone without API Access as read only); the token is
//     never in an answer; a zone in two connections is refused.
//   Edit: a record is added, changed and removed with `camp dns add/change/remove` and each lands at the provider; an invalid value is refused before any call to it.
//   A domain that gets its record: `camp domains add www.<zone>` in a managed zone makes its A record at the provider, the domain verifies itself once DNS has the record, and removing the domain
//     removes that record and no other.
//   Import: a Vercel zone export (grvwines.com) is imported into a Porkbun zone: a dry run changes nothing, the real run puts every record in place and leaves the apex SOA and NS alone.
//   Disconnect: the records stay at the provider.
// Slow (an install): CAMP_SLOW_TESTS=1 pnpm exec vitest run --no-file-parallelism e2e/phase-12.test.ts
//
// Where the test stands in for something real:
//   - The three providers: local fakes (apps/server/test/dns-fakes.ts) in this process, bound to every interface so the server container reaches them as host.docker.internal, and the server is told
//     to call them instead of the real APIs (CAMP_DNS_API_URL_*, set in a compose override, which is not part of the product). No test reaches a real provider.
//   - DNS: the server's checker resolves with the machine's resolver, so the test runs a small DNS server of its own (a node container on the stack's admin network, answering from a JSON file) and gives
//     the server container `dns:` through the same override. A provider's fake does not answer DNS; the test copies the A records the fake holds into that file, as a real provider would publish them.
//   - TLS: Caddy's own authority (CAMP_TLS_ISSUER=internal), because a test has no public DNS and must not ask a real authority for anything.
//   - `camp` reaches the server through a local forwarder that speaks https to Caddy (it cannot set a Host header or trust the test authority).
//   - Not covered: a real provider account (none of the three adapters has run against one), Cloudflare's proxy, a nameserver change (done at the registrar, not by Basecamp).

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const onHost = process.env.CAMP_E2E_ON_HOST === "1";
const stack = newStack(root, onHost);
const { names } = stack;
const tmp = mkdtempSync(join(tmpdir(), "nd-e2e12-"));
const configDir = join(tmp, "nd-config");
const email = "owner@example.test";
const password = "correct horse battery staple";
const nodeImage = "node:24.23.0-bookworm-slim";
const dnsName = `${stack.id}-dns`;
const dnsAddress = `${stack.adminNet}.4`;
const serverDomain = `${stack.id}.example.test`;
const doZone = `${stack.id}-site.net`; // at DigitalOcean: the customer's domain, whose www gets its record
const cfZone = `${stack.id}-edit.dev`; // at Cloudflare: records edited by hand
const pbZone = "grvwines.com"; // at Porkbun: the zone a Vercel export is imported into
const pbLocked = `${stack.id}-locked.org`; // at Porkbun without API Access
const www = `www.${doZone}`;
const doToken = "do-token-for-the-test";
const cfToken = "cf-token-for-the-test";
const pbKeys = { apiKey: "pk1_test_key", secretKey: "sk1_test_secret" };

interface Ran { code: number | null; stdout: string; stderr: string }
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
const doc = (r: Ran) => JSON.parse(r.stdout) as Json;
const why = (r: Ran) => `exit ${r.code}\n--- stdout (tail)\n${r.stdout.slice(-1500)}\n--- stderr\n${r.stderr.slice(-1500)}`;
const ok = async (p: Promise<Ran>): Promise<Ran> => { const r = await p; expect(r.code, why(r)).toBe(0); return r; };
const sql = (q: string) => docker(["exec", names.postgres, "psql", "-U", "nomad", "-d", "nomad", "-tAc", q]).stdout.trim();

function nd(args: string[], o: { input?: string } = {}): Promise<Ran> {
  const env = { ...process.env, NO_COLOR: "1", CAMP_CONFIG_DIR: configDir } as Record<string, string | undefined>;
  for (const k of ["CAMP_SERVER", "CAMP_TOKEN", "CAMP_PROJECT", "CAMP_DEBUG"]) delete env[k];
  return new Promise((done) => {
    const child = spawn(process.execPath, [join(root, "packages/cli/bin/camp.js"), ...args], { cwd: tmp, env });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d));
    child.stderr.on("data", (d: Buffer) => (stderr += d));
    const timer = setTimeout(() => child.kill(), 10 * 60_000);
    child.on("close", (code) => { clearTimeout(timer); done({ code, stdout, stderr }); });
    child.stdin.end(o.input ?? "");
  });
}

let ca = "";
async function visit(host: string, path: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<SecureAnswer> {
  let a: SecureAnswer = { body: "" };
  for (let i = 0; i < 4; i++) {
    a = await viaHttps(stack.httpsPort, host, path, ca, o);
    if (!a.error || !["ECONNRESET", "ECONNREFUSED", "EPIPE"].includes(a.error)) return a;
    await sleep(500);
  }
  return a;
}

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

// A UDP DNS server: an A record for each name in zone.json (read again at every question), NXDOMAIN for the rest, an empty answer for other types of a name that exists.
const dnsScript = `
const dgram = require("node:dgram"), fs = require("node:fs");
const s = dgram.createSocket("udp4");
s.on("message", (m, r) => {
  let i = 12; const labels = [];
  while (m[i]) { labels.push(m.toString("latin1", i + 1, i + 1 + m[i])); i += m[i] + 1; }
  const type = m.readUInt16BE(i + 1), name = labels.join(".").toLowerCase();
  let zone = {}; try { zone = JSON.parse(fs.readFileSync("/z/zone.json", "utf8")); } catch {}
  const ip = zone[name];
  const head = Buffer.from(m.subarray(0, 12)), question = m.subarray(12, i + 5);
  head.writeUInt16BE(0x8580 | (ip ? 0 : 3), 2); head.writeUInt16BE(1, 4); head.writeUInt16BE(ip && type === 1 ? 1 : 0, 6); head.writeUInt16BE(0, 8); head.writeUInt16BE(0, 10);
  const answer = ip && type === 1 ? Buffer.concat([Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 5, 0, 4]), Buffer.from(ip.split(".").map(Number))]) : Buffer.alloc(0);
  s.send(Buffer.concat([head, question, answer]), r.port, r.address);
});
s.bind(53);
`;

const closers: (() => void)[] = [];
const fakes: FakeProvider[] = [];
function cleanUp() {
  for (const c of closers) try { c(); } catch { /* already closed */ }
  for (const f of fakes.splice(0)) void f.close();
  docker(["rm", "-f", names.server]); // the server first, so nothing else is started while the rest goes
  docker(["rm", "-f", dnsName]);
  stack.removeStack();
}

let brokenAt = "";
function step(name: string, fn: () => Promise<void>, timeoutMs: number) {
  it(name, async () => {
    if (brokenAt) throw new Error(`Not run: the step "${brokenAt}" failed first.`);
    try { await fn(); } catch (e) { brokenAt = name; throw e; }
  }, timeoutMs);
}

slowDescribe("phase 12: DNS (three providers, records, a domain's own record, a zone import) on one install", () => {
  let forwarder: { url: string; close: () => void } | undefined;
  const target = ["--project", "shop", "--app", "web"];
  let cookie = "";
  let digitalocean!: Awaited<ReturnType<typeof fakeDigitalOcean>>;
  let porkbun!: Awaited<ReturnType<typeof fakePorkbun>>;
  let cloudflare!: Awaited<ReturnType<typeof fakeCloudflare>>;
  const api = (method: string, path: string, body?: unknown) =>
    visit(serverDomain, path, { method, headers: { origin: `https://${serverDomain}`, "content-type": "application/json", ...(cookie && { cookie }) }, ...(body !== undefined && { body: JSON.stringify(body) }) });
  const domains = async () => (doc(await ok(nd(["domains", "list", ...target, "--json"]))).items as Json[]);
  const cfRecords = async () => (doc(await ok(nd(["dns", "records", cfZone, "--json"]))).items as Json[]);
  /** What a provider would publish: every A record the DigitalOcean fake holds, as the name resolves. */
  const publishDigitalOcean = () => setZone(Object.fromEntries((digitalocean.zones.get(doZone) ?? []).filter((r) => r.type === "A").map((r) => [r.name === "@" ? doZone : `${r.name}.${doZone}`, r.data])));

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

  step("1. install in domain mode with fake provider APIs and a DNS server of the test's own, the owner, an app", async () => {
    // The three fake providers, reachable from the server container (bound to every interface; the container calls them as host.docker.internal).
    process.env.CAMP_FAKE_BIND = "0.0.0.0";
    digitalocean = await fakeDigitalOcean(doToken, { [doZone]: [{ type: "A", name: "@", data: "198.51.100.20", ttl: 1800 }, { type: "MX", name: "@", data: "mail.example.net.", priority: 10, ttl: 1800 }, { type: "TXT", name: "mail", data: "keep me", ttl: 1800 }] });
    porkbun = await fakePorkbun(pbKeys, { [pbZone]: { apiAccess: true, records: [{ name: pbZone, type: "A", content: "198.51.100.1", ttl: "600" }] }, [pbLocked]: { apiAccess: false, records: [] } });
    cloudflare = await fakeCloudflare(cfToken, { [cfZone]: [{ type: "A", name: cfZone, content: "198.51.100.30", ttl: 300 }] });
    fakes.push(digitalocean, porkbun, cloudflare);
    const via = (f: FakeProvider) => `http://host.docker.internal:${new URL(f.url).port}`;

    const first = stack.install(["--public-url", `https://${serverDomain}`, "--server-ip", publicHost], { CAMP_TLS_ISSUER: "internal" });
    expect(first.code, first.stderr.slice(-3000)).toBe(0);
    ca = docker(["exec", names.caddy, "cat", "/data/caddy/pki/authorities/local/root.crt"]).stdout;
    expect(ca).toContain("BEGIN CERTIFICATE");

    setZone({});
    putFile("dns.js", dnsScript);
    const dns = docker(["run", "-d", "--name", dnsName, "--network", `${stack.id}_admin`, "--ip", dnsAddress, "-v", `${stack.hostDir}:/z:ro`, nodeImage, "node", "/z/dns.js"]);
    expect(dns.status, dns.stderr).toBe(0);
    putFile("compose.override.yml", [
      "services:", "  server:", "    dns:", `      - ${dnsAddress}`, "    extra_hosts:", '      - "host.docker.internal:host-gateway"', "    environment:",
      `      CAMP_DNS_API_URL_DIGITALOCEAN: ${via(digitalocean)}`, `      CAMP_DNS_API_URL_PORKBUN: ${via(porkbun)}`, `      CAMP_DNS_API_URL_CLOUDFLARE: ${via(cloudflare)}`, "",
    ].join("\n"));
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
    await ok(nd(["apps", "create", "web", "--project", "shop", "--json"]));
  }, 40 * 60_000);

  step("2. each provider is connected with a token from standard input, its zones are listed, and a token is never shown", async () => {
    const connected = [
      doc(await ok(nd(["dns", "connect", "droplet", "--provider", "digitalocean", "--token-stdin", "--json"], { input: doToken }))),
      doc(await ok(nd(["dns", "connect", "pork", "--provider", "porkbun", "--token-stdin", "--json"], { input: `${pbKeys.apiKey}\n${pbKeys.secretKey}\n` }))),
      doc(await ok(nd(["dns", "connect", "cf", "--provider", "cloudflare", "--token-stdin", "--json"], { input: cfToken }))),
    ];
    expect(connected.map((c) => c.provider)).toEqual(["digitalocean", "porkbun", "cloudflare"]);
    expect(connected[0]!.zones.map((z: Json) => z.name)).toEqual([doZone]);
    expect(connected[2]!.zones.map((z: Json) => z.name)).toEqual([cfZone]);

    const zones = doc(await ok(nd(["dns", "zones", "--json"]))).items as Json[];
    expect(zones.map((z) => [z.name, z.provider, z.writable]).sort()).toEqual([
      [cfZone, "cloudflare", true], [doZone, "digitalocean", true], [pbZone, "porkbun", true], [pbLocked, "porkbun", false],
    ].sort());
    const connections = (await ok(nd(["dns", "connections", "--json"]))).stdout;
    for (const secret of [doToken, cfToken, pbKeys.apiKey, pbKeys.secretKey]) expect(connections).not.toContain(secret);
    expect(sql(`select count(*) from audit_event where detail::text like '%${doToken}%' or detail::text like '%${cfToken}%' or detail::text like '%${pbKeys.secretKey}%'`)).toBe("0");

    // A bad token is refused with the provider's reason, and a zone already in a connection cannot be in a second.
    const bad = await nd(["dns", "connect", "again", "--provider", "cloudflare", "--token-stdin", "--json"], { input: "wrong-token" });
    expect(bad.code).not.toBe(0);
    const twice = await nd(["dns", "connect", "droplet2", "--provider", "digitalocean", "--token-stdin", "--json"], { input: doToken });
    expect(twice.code, why(twice)).not.toBe(0);
    expect(doc(await ok(nd(["dns", "connections", "--json"]))).items).toHaveLength(3);
  }, 5 * 60_000);

  step("3. records are added, changed and removed with the CLI and each lands at the provider; a bad value is refused before any call", async () => {
    const added = doc(await ok(nd(["dns", "add", cfZone, "www", "A", "203.0.113.50", "--ttl", "300", "--json"])));
    expect(cloudflare.zones.get(cloudflare.ids.get(cfZone)!)!.some((r) => r.name === `www.${cfZone}` && r.content === "203.0.113.50")).toBe(true);
    await ok(nd(["dns", "change", cfZone, added.id as string, "--value", "203.0.113.51"]));
    expect(cloudflare.zones.get(cloudflare.ids.get(cfZone)!)!.find((r) => r.id === added.id)?.content).toBe("203.0.113.51");

    // Refused before anything is written (the CNAME check reads the zone).
    const calls = cloudflare.seen.filter((s) => s.method !== "GET").length;
    expect((await nd(["dns", "add", cfZone, "www", "A", "not-an-ip"])).code).not.toBe(0);
    expect((await nd(["dns", "add", cfZone, "www", "CNAME", "elsewhere.example.com"])).code).not.toBe(0); // a CNAME beside the A record
    expect(cloudflare.seen.filter((s) => s.method !== "GET").length).toBe(calls); // reads only

    const dry = await ok(nd(["dns", "remove", cfZone, added.id as string, "--dry-run"]));
    expect(dry.code).toBe(0);
    expect((await cfRecords()).some((r) => r.id === added.id)).toBe(true);
    await ok(nd(["dns", "remove", cfZone, added.id as string, "--yes"]));
    expect(cloudflare.zones.get(cloudflare.ids.get(cfZone)!)!.some((r) => r.id === added.id)).toBe(false);
    expect((await cfRecords()).some((r) => r.id === added.id)).toBe(false);

    // The apex of a zone is listed first and the apex SOA and NS are never editable; here the apex A is.
    const apex = (await cfRecords()).find((r) => r.name === "@" && r.type === "A")!;
    expect(apex).toMatchObject({ value: "198.51.100.30", editable: true });
    expect(sql(`select count(*) from audit_event where action like 'dns.record%'`)).toBe("3");
  }, 5 * 60_000);

  step("4. a domain added in a managed zone gets its A record at the provider (and no AAAA) and verifies itself; removing it removes that record only", async () => {
    const added = doc(await ok(nd(["domains", "add", www, ...target, "--json"])));
    expect(added.dnsRecords).toMatchObject({ zone: doZone, provider: "digitalocean", conflicts: [], warning: null });
    expect(added.dnsRecords.created).toHaveLength(1);
    const stored = digitalocean.zones.get(doZone)!;
    expect(stored.filter((r) => r.name === "www").map((r) => [r.type, r.data])).toEqual([["A", publicHost]]); // an A record to this server, and no AAAA
    expect(stored.some((r) => r.type === "TXT" && r.name === "mail")).toBe(true);

    // The domain is pending until DNS has the record. The test publishes what the provider now holds; nothing presses Verify.
    publishDigitalOcean();
    await until("the domain to verify itself", 180, async () => (await domains()).find((d) => d.hostname === www)?.status === "verified");
    expect(sql(`select count(*) from audit_event where action = 'domain.verify' and detail->>'automatic' = 'true'`)).toBe("1");

    const records = (doc(await ok(nd(["dns", "records", doZone, "--json"]))).items as Json[]).find((r) => r.name === "www")!;
    expect(records.usedBy).toMatchObject({ hostname: www, app: { slug: "web" } });

    const removed = doc(await ok(nd(["domains", "rm", www, ...target, "--yes", "--json"])));
    expect(removed.dns.removed).toHaveLength(1);
    const after = digitalocean.zones.get(doZone)!;
    expect(after.some((r) => r.name === "www")).toBe(false);
    expect(after.map((r) => r.type).sort()).toEqual(["A", "MX", "TXT"]); // the records that were there before are all still there
  }, 8 * 60_000);

  step("5. a Vercel export is imported into a Porkbun zone: a dry run changes nothing, then every record is in place", async () => {
    const file = join(tmp, "grvwines.com.zone");
    writeFileSync(file, vercelExport);
    const before = JSON.stringify(porkbun.zones.get(pbZone));
    const calls = porkbun.seen.length;
    await ok(nd(["dns", "import", pbZone, file, "--dry-run"]));
    expect(JSON.stringify(porkbun.zones.get(pbZone))).toBe(before);
    expect(porkbun.seen.slice(calls).every((s) => s.path.includes("/retrieve/"))).toBe(true); // it only read

    const res = doc(await ok(nd(["dns", "import", pbZone, file, "--json"])));
    expect(res).toMatchObject({ zone: pbZone, failed: 0 });
    expect(res.added).toBeGreaterThan(5);
    expect(res.changed).toBe(1); // the apex A, from the parking address to Vercel's
    expect(res.skipped.map((s: Json) => s.why).join("\n")).toMatch(/SOA/i);

    const held = porkbun.zones.get(pbZone)!;
    const has = (name: string, type: string, content: string) => held.some((r) => r.name === name && r.type === type && r.content === content);
    expect(has(pbZone, "A", "76.76.21.21")).toBe(true);
    expect(has(`www.${pbZone}`, "CNAME", "cname.vercel-dns.com")).toBe(true);
    expect(has(pbZone, "MX", "aspmx.l.google.com")).toBe(true);
    expect(held.find((r) => r.type === "MX" && r.content === "alt1.aspmx.l.google.com")?.prio).toBe("20");
    expect(has(`mail.${pbZone}`, "AAAA", "2001:db8::25")).toBe(true);
    expect(has(`old.${pbZone}`, "A", "203.0.113.9")).toBe(true);
    expect(held.every((r) => Number(r.ttl) >= 600)).toBe(true); // Porkbun's lowest TTL: Vercel's 60 seconds were raised

    // A second import finds everything there.
    const again = doc(await ok(nd(["dns", "import", pbZone, file, "--json"])));
    expect(again).toMatchObject({ added: 0, changed: 0, failed: 0 });
    expect(again.left).toBeGreaterThan(5);
    expect(porkbun.zones.get(pbZone)!.length).toBe(held.length);

    // A bad line is refused with its number before anything is written.
    const bad = join(tmp, "bad.zone");
    writeFileSync(bad, "$ORIGIN grvwines.com.\n@ 60 IN A 76.76.21.21\nwww 60 IN A not-an-address\n");
    const refused = await nd(["dns", "import", pbZone, bad]);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr + refused.stdout).toMatch(/line 3/i);
    expect(porkbun.zones.get(pbZone)!.length).toBe(held.length);
  }, 5 * 60_000);

  step("6. disconnecting a provider forgets its token and leaves every record where it is", async () => {
    const count = digitalocean.zones.get(doZone)!.length;
    await ok(nd(["dns", "disconnect", "droplet", "--yes"]));
    expect(digitalocean.zones.get(doZone)!.length).toBe(count);
    const left = doc(await ok(nd(["dns", "connections", "--json"]))).items as Json[];
    expect(left.map((c) => c.name).sort()).toEqual(["cf", "pork"]);
    // The domain flow no longer sees the zone: a name under it is added with the record to create by hand.
    const added = doc(await ok(nd(["domains", "add", `shop.${doZone}`, ...target, "--json"])));
    expect(added.dnsRecords).toBeNull();
    expect(digitalocean.zones.get(doZone)!.length).toBe(count);
  }, 5 * 60_000);
});
