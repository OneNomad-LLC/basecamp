import { afterAll, afterEach, describe, expect, it } from "vitest";
import { brand } from "@onenomad/schema/brand";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { dnsConnectionListSchema } from "@onenomad/schema/entities/dns";
import { cleanTempDirs, runCli, sendJson, startFakeServer } from "../src/testing.ts";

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
  const cli = (argv: string[], opts: { stdinText?: string } = {}) => runCli(argv, { env: { CAMP_SERVER: s.url, CAMP_TOKEN: TOKEN }, ...opts });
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
});
