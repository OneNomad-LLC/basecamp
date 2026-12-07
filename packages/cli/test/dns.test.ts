import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { brand } from "@onenomad/schema/brand";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { dnsConnectionListSchema } from "@onenomad/schema/entities/dns";
import { cleanTempDirs, makeTempDir, runCli, sendJson, startFakeServer } from "../src/testing.ts";

// `camp dns`, through the real SDK against a fake server that records every request.

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

const TOKEN = `${brand.tokenPrefix}logintokenforthecli00000001`;
const stamp = "2026-01-01T00:00:00.000Z";
const dns = newId(idPrefixes.dnsConnection);
const connection = (over: Record<string, unknown> = {}) => ({
  id: dns, name: "droplet", provider: "digitalocean", zones: [{ name: "example.com", writable: true, note: null }], zonesCheckedAt: stamp, lastError: null, createdAt: stamp, updatedAt: stamp, ...over,
});
const plan = { dryRun: true, summary: "Would do it.", wouldDo: [{ action: "x", target: "droplet" }], warnings: [] };

interface Call { method: string; path: string; query: URLSearchParams; body: unknown }
async function fake(handler: (c: Call) => [number, unknown]) {
  const calls: Call[] = [];
  const s = await startFakeServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += String(c);
    const u = new URL(req.url ?? "/", "http://x");
    const call: Call = { method: req.method ?? "", path: u.pathname, query: u.searchParams, body: raw ? JSON.parse(raw) : undefined };
    calls.push(call);
    const [status, body] = handler(call);
    sendJson(res, status, body);
  });
  closers.push(s.close);
  const cli = (argv: string[], opts: Omit<NonNullable<Parameters<typeof runCli>[1]>, "env"> = {}) => runCli(argv, { env: { CAMP_SERVER: s.url, CAMP_TOKEN: TOKEN }, ...opts });
  return { cli, calls };
}

describe("dns connect", () => {
  it("reads the token from standard input, sends it as the provider's credentials, and never prints it", async () => {
    const s = await fake(() => [201, connection()]);
    const r = await s.cli(["dns", "connect", "droplet", "--provider", "digitalocean", "--token-stdin"], { stdinText: "dop_v1_secret_token_value\n" });
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "POST", path: "/v1/dns/connections", body: { name: "droplet", credentials: { provider: "digitalocean", token: "dop_v1_secret_token_value" } } });
    expect(r.stdout).toContain("Connected DigitalOcean as droplet: 1 zone (example.com).");
    expect(r.stdout + r.stderr).not.toContain("dop_v1_secret_token_value");
  });

  it("takes Porkbun's key and secret as two lines, and says which zones are read-only", async () => {
    const s = await fake(() => [201, connection({ provider: "porkbun", name: "pb", zones: [{ name: "wines.com", writable: true, note: null }, { name: "closed.org", writable: false, note: "API access is off for this domain at Porkbun." }] })]);
    const r = await s.cli(["dns", "connect", "pb", "--provider", "porkbun", "--token-stdin"], { stdinText: "pk1_key_value_1234\nsk1_secret_value_1234\n" });
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]!.body).toMatchObject({ credentials: { provider: "porkbun", apiKey: "pk1_key_value_1234", secretKey: "sk1_secret_value_1234" } });
    expect(r.stdout).toContain("closed.org (read-only)");
    expect(r.stdout).toContain("API access is off for this domain at Porkbun.");
    expect(r.stdout + r.stderr).not.toMatch(/pk1_key_value|sk1_secret_value/);
  });

  it("refuses a token on the command line, a missing source, the wrong number of lines and an unknown provider before asking the server", async () => {
    const s = await fake(() => [201, connection()]);
    for (const [argv, stdinText] of [
      [["dns", "connect", "x", "--provider", "cloudflare", "--token", "abc"], ""],
      [["dns", "connect", "x", "--provider", "cloudflare"], ""],
      [["dns", "connect", "x", "--provider", "cloudflare", "--token-stdin"], ""],
      [["dns", "connect", "x", "--provider", "porkbun", "--token-stdin"], "only-one-line-here\n"],
      [["dns", "connect", "x", "--provider", "route53", "--token-stdin"], "tok-12345678\n"],
    ] as const) expect((await s.cli([...argv], { stdinText })).code, argv.join(" ")).toBe(2);
    expect(s.calls).toHaveLength(0);
  });

  it("shows the provider's reason when it refuses the token, and plans with --dry-run", async () => {
    const refused = await fake(() => [400, { code: "validation_failed", message: "DigitalOcean did not accept the token: Unable to authenticate you", hint: "Check the token.", status: 400, detail: { reason: "invalid_request", issues: [{ in: "body", path: "credentials", message: "DigitalOcean did not accept the token: Unable to authenticate you" }] } }]);
    const r = await refused.cli(["dns", "connect", "droplet", "--provider", "digitalocean", "--token-stdin"], { stdinText: "dop_v1_bad_token_value\n" });
    expect(r.code).toBe(6);
    expect(r.stderr).toContain("Unable to authenticate you");
    expect(r.stderr).not.toContain("dop_v1_bad_token_value");
    const dry = await fake(() => [200, plan]);
    const d = await dry.cli(["dns", "connect", "droplet", "--provider", "cloudflare", "--token-stdin", "--dry-run"], { stdinText: "cf-token-12345678" });
    expect(d.code, d.stderr).toBe(0);
    expect(dry.calls[0]!.query.get("dryRun")).toBe("true");
  });
});

describe("dns connections, zones, test, update and disconnect", () => {
  it("lists connections with their zones and state, and says how to connect when there are none", async () => {
    const body = { items: [connection(), connection({ id: newId(idPrefixes.dnsConnection), name: "cf", provider: "cloudflare", zones: [], lastError: "Cloudflare did not accept the token: Invalid access token" })] };
    const s = await fake(() => [200, body]);
    const r = await s.cli(["dns", "connections"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "GET", path: "/v1/dns/connections" });
    expect(r.stdout).toMatch(/NAME\s+PROVIDER\s+ZONES\s+STATE/);
    expect(r.stdout).toContain("DigitalOcean");
    expect(r.stdout).toContain("Invalid access token");
    expect((await s.cli(["dns", "connections", "--json"])).json()).toEqual(dnsConnectionListSchema.parse(body)); // zones stored before servedElsewhere existed read as null
    const none = await fake(() => [200, { items: [] }]);
    expect((await none.cli(["dns", "connections"])).stdout).toContain("dns connect");
  });

  it("lists zones across connections, and names a connection it could not ask", async () => {
    const s = await fake(() => [200, { items: [{ name: "example.com", provider: "digitalocean", connection: { id: dns, name: "droplet" }, writable: true, note: null }], problems: [{ connection: "cf", error: "Cloudflare did not accept the token: Invalid access token" }] }]);
    const r = await s.cli(["dns", "zones"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/ZONE\s+PROVIDER\s+CONNECTION\s+ACCESS/);
    expect(r.stdout).toContain("example.com");
    expect(r.stdout).toContain("cf: Cloudflare did not accept the token");
  });

  it("tests: exit 0 with its zones, the operation-failed code with the provider's reason when not", async () => {
    const ok = await fake(() => [200, { ok: true, error: null, zones: [{ name: "example.com", writable: true, note: null }] }]);
    const r = await ok.cli(["dns", "test", "droplet"]);
    expect(r.code, r.stderr).toBe(0);
    expect(ok.calls[0]).toMatchObject({ method: "POST", path: "/v1/dns/connections/droplet/test" });
    expect(r.stdout).toContain("1 zone (example.com)");
    const bad = await fake(() => [200, { ok: false, error: "DigitalOcean did not accept the token: Unable to authenticate you", zones: [] }]);
    const f = await bad.cli(["dns", "test", "droplet"]);
    expect(f.code).toBe(7);
    expect(f.stderr).toContain("Unable to authenticate you");
  });

  it("renames, and replaces a token for the connection's own provider", async () => {
    const s = await fake((c) => (c.method === "GET" ? [200, { items: [connection({ provider: "cloudflare" })] }] : [200, connection()]));
    const rename = await s.cli(["dns", "update", "droplet", "--rename", "main"]);
    expect(rename.code, rename.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "PATCH", path: "/v1/dns/connections/droplet", body: { name: "main" } });
    const token = await s.cli(["dns", "update", "droplet", "--token-stdin"], { stdinText: "cf-new-token-12345" });
    expect(token.code, token.stderr).toBe(0);
    expect(s.calls.at(-1)).toMatchObject({ method: "PATCH", body: { credentials: { provider: "cloudflare", token: "cf-new-token-12345" } } });
    expect((await s.cli(["dns", "update", "droplet"])).code).toBe(2);
  });

  it("disconnects with --yes, and plans with --dry-run", async () => {
    const s = await fake((c) => (c.query.get("dryRun") ? [200, plan] : [200, { id: dns, deleted: true }]));
    const rm = await s.cli(["dns", "disconnect", "droplet", "--yes"]);
    expect(rm.code, rm.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "DELETE", path: "/v1/dns/connections/droplet" });
    expect(rm.stdout).toContain("still at the provider");
    expect((await s.cli(["dns", "disconnect", "droplet", "--dry-run"])).code).toBe(0);
    expect(s.calls[1]!.query.get("dryRun")).toBe("true");
  });
});

const zone = { name: "example.com", provider: "digitalocean", connection: { id: dns, name: "droplet" }, writable: true, note: null };
const rec = (over: Record<string, unknown> = {}) => ({ id: "1001", name: "www", type: "A", value: "203.0.113.10", ttl: 300, priority: null, proxied: null, editable: true, readOnlyReason: null, usedBy: null, ...over });

describe("dns records", () => {
  it("lists a zone's records with the app that uses a name and which are read only", async () => {
    const s = await fake(() => [200, { zone, items: [rec({ usedBy: { hostname: "www.example.com", project: { slug: "p", name: "Shop" }, app: { slug: "web", name: "Web" } } }), rec({ id: "7", name: "@", type: "NS", value: "ns1.example.net", editable: false, readOnlyReason: "x" })] }]);
    const r = await s.cli(["dns", "records", "example.com"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "GET", path: "/v1/dns/zones/example.com/records" });
    expect(r.stdout).toContain("Web (Shop)");
    expect(r.stdout).toContain("read only");
    expect(r.stdout).toContain("203.0.113.10");
  });

  it("adds, changes and removes a record, sends the flags as numbers, and plans with --dry-run", async () => {
    const s = await fake((c) => (c.method === "DELETE" ? [200, { id: "1001", deleted: true }] : [c.method === "POST" ? 201 : 200, rec({ type: "MX", priority: 10 })]));
    const added = await s.cli(["dns", "add", "example.com", "@", "mx", "mail.example.com", "--priority", "10", "--ttl", "3600"]);
    expect(added.code, added.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "POST", path: "/v1/dns/zones/example.com/records", body: { name: "@", type: "MX", value: "mail.example.com", priority: 10, ttl: 3600 } });
    expect(added.stdout).toContain("Added MX www -> 203.0.113.10 (priority 10)");
    const changed = await s.cli(["dns", "change", "example.com", "1001", "--value", "mail2.example.com", "--ttl", "auto"]);
    expect(changed.code, changed.stderr).toBe(0);
    expect(s.calls[1]).toMatchObject({ method: "PATCH", path: "/v1/dns/zones/example.com/records/1001", body: { value: "mail2.example.com", ttl: null } });
    const removed = await s.cli(["dns", "remove", "example.com", "1001", "--yes"]);
    expect(removed.code, removed.stderr).toBe(0);
    expect(s.calls[2]).toMatchObject({ method: "DELETE", path: "/v1/dns/zones/example.com/records/1001" });

    const dry = await fake(() => [200, plan]);
    for (const argv of [["dns", "add", "example.com", "x", "A", "203.0.113.1", "--dry-run"], ["dns", "change", "example.com", "1", "--ttl", "60", "--dry-run"], ["dns", "remove", "example.com", "1", "--dry-run"]]) {
      expect((await dry.cli(argv)).code, argv.join(" ")).toBe(0);
    }
    expect(dry.calls.map((c) => c.query.get("dryRun"))).toEqual(["true", "true", "true"]);
  });

  it("refuses a bad --ttl, --priority or an empty change before asking the server, and shows the server's refusal", async () => {
    const s = await fake(() => [409, { code: "conflict", message: "www.example.com already has A records, and a CNAME cannot sit beside other records.", hint: "Nothing was sent to the provider.", status: 409, detail: { reason: "dns_record_clash" } }]);
    for (const argv of [["dns", "add", "example.com", "x", "A", "203.0.113.1", "--ttl", "soon"], ["dns", "add", "example.com", "x", "MX", "m.example.com", "--priority", "-1"], ["dns", "change", "example.com", "1"]]) {
      expect((await s.cli(argv)).code, argv.join(" ")).toBe(2);
    }
    expect(s.calls).toHaveLength(0);
    const r = await s.cli(["dns", "add", "example.com", "www", "CNAME", "other.example.net"]);
    expect(r.code).toBe(11);
    expect(r.stderr).toContain("a CNAME cannot sit beside other records");
  });

  it("exports a zone file to standard output, to a file with --output, and the answer with --json", async () => {
    const answer = { zone: "example.com", provider: "porkbun", connection: { id: dns, name: "porkbun" }, exportedAt: stamp, records: 1, zoneFile: "; example.com\n$ORIGIN example.com.\n$TTL 3600\n@\t600\tIN\tALIAS\tuixie.porkbun.com.\n" };
    const s = await fake(() => [200, answer]);
    const out = await s.cli(["dns", "export", "example.com"]);
    expect(out.code, out.stderr).toBe(0);
    expect(out.stdout).toBe(answer.zoneFile);
    expect(s.calls[0]).toMatchObject({ method: "GET", path: "/v1/dns/zones/example.com/export" });
    const dir = makeTempDir();
    const written = await s.cli(["dns", "export", "example.com", "--output", "example.com.zone"], { cwd: dir });
    expect(written.code, written.stderr).toBe(0);
    expect(written.stdout).toBe("Wrote 1 record of example.com to example.com.zone.\n");
    expect(readFileSync(join(dir, "example.com.zone"), "utf8")).toBe(answer.zoneFile);
    expect((await s.cli(["dns", "export", "example.com", "--json"])).json()).toEqual(answer);
  });
});

describe("moving a domain's DNS", () => {
  const pb = { id: newId(idPrefixes.dnsConnection), name: "porkbun" };
  const droplet = { id: dns, name: "droplet" };
  const PB_NS = ["curitiba.ns.porkbun.com", "fortaleza.ns.porkbun.com"];
  const DO_NS = ["ns1.digitalocean.com", "ns2.digitalocean.com", "ns3.digitalocean.com"];
  const asked = (text: string) => { const p = new PassThrough(); p.end(text); return Object.assign(p, { isTTY: true }); };
  const notSeen = { answeredBy: "kelly.ns.cloudflare.com", connection: pb, provider: "porkbun", canSwitch: true, message: "wines.com is answered by kelly.ns.cloudflare.com, not Porkbun, so this change is not seen yet." };
  const nsPlan = { dryRun: true, summary: "Would set the nameservers of wines.com at Porkbun (porkbun).", wouldDo: [{ action: "set nameservers", target: "wines.com" }], warnings: ["TXT @ v=spf1 -all is answered now and missing at Porkbun (porkbun)."] };
  const change = (over: Record<string, unknown> = {}) => ({ zone: "wines.com", registrar: pb, before: PB_NS, nameservers: DO_NS, changed: true, to: { connection: droplet, provider: "digitalocean" }, missing: [], ...over });
  const state = (over: { holdsZone?: boolean; dnssec?: boolean } = {}) => ({
    zone: "wines.com", registrar: { connection: pb, provider: "porkbun", nameservers: PB_NS, dnssec: over.dnssec ?? false, error: null }, answering: PB_NS,
    providers: [{ connection: pb, provider: "porkbun", holdsZone: true, nameservers: PB_NS, answering: true, error: null }, { connection: droplet, provider: "digitalocean", holdsZone: over.holdsZone ?? false, nameservers: DO_NS, answering: false, error: null }],
  });
  const copied = { zone: "wines.com", from: { connection: pb, provider: "porkbun" }, to: { connection: droplet, provider: "digitalocean" }, created: true, added: 1, changed: 0, left: 0, failed: 0,
    results: [{ line: 1, action: "add", name: "www", type: "CNAME", value: "wines.com", ok: true, error: null, note: null }], skipped: [], converted: [{ name: "@", type: "ALIAS", value: "pixie.porkbun.com", records: ["A 44.227.65.245"], note: "Resolved when copied." }], notSeen: null };
  const nsRoute = (c: Call): [number, unknown] => (c.method === "GET" ? [200, state()] : c.query.get("dryRun") === "true" ? [200, nsPlan] : [200, change()]);
  const sent = (calls: Call[]) => calls.map((c) => `${c.method} ${c.path} ${c.query.get("dryRun") ?? ""}`.trim());

  it("after a record written where other nameservers answer, asks at a terminal (no unless y), and elsewhere prints the command", async () => {
    const s = await fake((c) => (c.path.endsWith("/records") ? [201, rec({ notSeen })] : nsRoute(c)));
    const argv = ["dns", "add", "wines.com", "www", "A", "203.0.113.10"];
    const kept = await s.cli(argv, { tty: true, stdin: asked("\n") });
    expect(kept.code, kept.stderr).toBe(0);
    expect(kept.stderr).toContain("not seen yet");
    expect(kept.stderr).toContain("TXT @ v=spf1 -all is answered now and missing");
    expect(kept.stderr).toContain("Switch the nameservers of wines.com to Porkbun (porkbun)? [y/N]");
    expect(kept.stderr).toContain("Kept them as they are. Switch later with `camp dns nameservers wines.com --to porkbun`");
    expect(sent(s.calls)).toEqual(["POST /v1/dns/zones/wines.com/records", "PATCH /v1/dns/zones/wines.com/nameservers true"]);

    const switched = await s.cli(argv, { tty: true, stdin: asked("y\n") });
    expect(switched.code, switched.stderr).toBe(0);
    expect(sent(s.calls.slice(2))).toEqual(["POST /v1/dns/zones/wines.com/records", "PATCH /v1/dns/zones/wines.com/nameservers true", "PATCH /v1/dns/zones/wines.com/nameservers"]);
    expect(s.calls.at(-1)!.body).toEqual({ to: "porkbun" });
    expect(switched.stderr).toContain("Set the nameservers of wines.com at porkbun to ns1.digitalocean.com");

    const piped = await s.cli(argv);
    expect(piped.code, piped.stderr).toBe(0);
    expect(piped.stderr).toContain("To switch them: `camp dns nameservers wines.com --to porkbun`");
    expect(s.calls).toHaveLength(6);
  });

  it("makes a zone and copies one, with the dry run sent as such", async () => {
    const zoneMade = { name: "wines.com", provider: "digitalocean", connection: droplet, writable: true, note: null, servedElsewhere: PB_NS.join(", ") };
    const s = await fake((c) => (c.path.endsWith("/copy") ? (c.query.get("dryRun") === "true" ? [200, plan] : [200, copied]) : [201, zoneMade]));
    const made = await s.cli(["dns", "zones", "create", "wines.com", "--connection", "droplet"]);
    expect(made.code, made.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "POST", path: "/v1/dns/connections/droplet/zones", body: { name: "wines.com" } });
    expect(made.stdout).toContain("It answers nothing until the nameservers point there");
    const c = await s.cli(["dns", "copy", "wines.com", "--to", "droplet"]);
    expect(c.code, c.stderr).toBe(0);
    expect(s.calls[1]).toMatchObject({ method: "POST", path: "/v1/dns/zones/wines.com/copy", body: { to: "droplet" } });
    expect(c.stdout).toContain("Copied wines.com from porkbun to droplet (made the zone there first): 1 added");
    expect(c.stdout).toContain("ALIAS @ -> pixie.porkbun.com became A 44.227.65.245.");
    expect((await s.cli(["dns", "copy", "wines.com", "--to", "droplet", "--from", "porkbun", "--dry-run"])).code).toBe(0);
    expect(s.calls[2]).toMatchObject({ body: { to: "droplet", from: "porkbun" } });
    expect(s.calls[2]!.query.get("dryRun")).toBe("true");
  });

  it("shows the nameservers, and switches them only with --yes or a y at a terminal", async () => {
    const s = await fake(nsRoute);
    const shown = await s.cli(["dns", "nameservers", "wines.com"]);
    expect(shown.code, shown.stderr).toBe(0);
    expect(shown.stdout).toContain("At the registrar, Porkbun (porkbun): curitiba.ns.porkbun.com, fortaleza.ns.porkbun.com; DNSSEC off.");
    expect(shown.stdout).toMatch(/droplet\s+DigitalOcean\s+no\s+ns1\.digitalocean\.com/);
    expect((await s.cli(["dns", "nameservers", "wines.com", "--to", "droplet"])).code).toBe(2); // no terminal and no --yes
    expect((await s.cli(["dns", "nameservers", "wines.com", "--to", "droplet", "--set", "a.example.net,b.example.net"])).code).toBe(2);
    expect(s.calls).toHaveLength(1);
    const set = await s.cli(["dns", "nameservers", "wines.com", "--set", "a.example.net, b.example.net", "--yes"]);
    expect(set.code, set.stderr).toBe(0);
    expect(s.calls[1]).toMatchObject({ method: "PATCH", path: "/v1/dns/zones/wines.com/nameservers", body: { nameservers: ["a.example.net", "b.example.net"] } });
    expect(s.calls[1]!.query.get("dryRun")).toBeNull();
    const declined = await s.cli(["dns", "nameservers", "wines.com", "--to", "droplet"], { tty: true, stdin: asked("n\n") });
    expect(declined.code, declined.stderr).toBe(0);
    expect(declined.stderr).toContain("nothing was changed");
    expect(s.calls.slice(2).map((c) => c.query.get("dryRun"))).toEqual(["true"]);
  });

  it("moves: refuses DNSSEC before copying, plans the whole move with --dry-run, and copies then switches with --yes", async () => {
    const signed = await fake(() => [200, state({ dnssec: true })]);
    const refused = await signed.cli(["dns", "move", "wines.com", "--to", "droplet", "--yes"]);
    expect(refused.code).toBe(11);
    expect(refused.stderr).toContain("DNSSEC is on for wines.com");
    expect(signed.calls).toHaveLength(1);

    const s = await fake((c) => (c.path.endsWith("/copy") ? (c.query.get("dryRun") === "true" ? [200, plan] : [200, copied]) : nsRoute(c)));
    const dry = await s.cli(["dns", "move", "wines.com", "--to", "droplet", "--dry-run"]);
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.stdout).toContain("Then would set the nameservers of wines.com at porkbun from curitiba.ns.porkbun.com, fortaleza.ns.porkbun.com to ns1.digitalocean.com, ns2.digitalocean.com, ns3.digitalocean.com.");
    expect(sent(s.calls)).toEqual(["GET /v1/dns/zones/wines.com/nameservers", "POST /v1/dns/zones/wines.com/copy true"]);

    const moved = await s.cli(["dns", "move", "wines.com", "--to", "droplet", "--yes", "--json"]);
    expect(moved.code, moved.stderr).toBe(0);
    expect(sent(s.calls.slice(2))).toEqual(["GET /v1/dns/zones/wines.com/nameservers", "POST /v1/dns/zones/wines.com/copy", "PATCH /v1/dns/zones/wines.com/nameservers"]);
    expect(moved.json<{ copy: { added: number }; nameservers: { changed: boolean } }>()).toMatchObject({ copy: { added: 1 }, nameservers: { changed: true } });

    const declined = await s.cli(["dns", "move", "wines.com", "--to", "droplet"], { tty: true, stdin: asked("\n") });
    expect(declined.code, declined.stderr).toBe(0);
    expect(declined.stderr).toContain("droplet will answer for wines.com with:\n  CNAME www -> wines.com");
    expect(declined.stdout).toContain("the nameservers were kept as they are");
    expect(sent(s.calls.slice(5))).toEqual(["GET /v1/dns/zones/wines.com/nameservers", "POST /v1/dns/zones/wines.com/copy", "PATCH /v1/dns/zones/wines.com/nameservers true"]);
    expect((await s.cli(["dns", "move", "wines.com", "--to", "droplet"])).code).toBe(2);

    const forced = await s.cli(["dns", "move", "wines.com", "--to", "droplet", "--yes", "--force"]);
    expect(forced.code, forced.stderr).toBe(0);
    expect(s.calls.at(-1)!.body).toEqual({ to: "droplet", force: true });
    expect((await s.cli(["dns", "nameservers", "wines.com", "--set", "a.example.net,b.example.net", "--yes", "--force"])).code).toBe(0);
    expect(s.calls.at(-1)!.body).toEqual({ nameservers: ["a.example.net", "b.example.net"], force: true });
  });

  it("move stops at a refused copy, before anything is switched", async () => {
    const stale = { code: "conflict", message: "kelly.ns.cloudflare.com answer for wines.com, not Porkbun (porkbun), so the records at porkbun are not the live ones.", hint: "Connect the provider that answers, or pass `from`.", status: 409, detail: { reason: "dns_zone_not_live" } };
    const s = await fake((c) => (c.path.endsWith("/copy") ? [409, stale] : nsRoute(c)));
    const r = await s.cli(["dns", "move", "wines.com", "--to", "droplet", "--yes"]);
    expect(r.code).toBe(11);
    expect(r.stderr).toContain("are not the live ones");
    expect(sent(s.calls)).toEqual(["GET /v1/dns/zones/wines.com/nameservers", "POST /v1/dns/zones/wines.com/copy"]);
  });
});
