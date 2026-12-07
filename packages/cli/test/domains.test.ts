import { PassThrough } from "node:stream";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { apiError } from "@onenomad/schema/errors";
import { brand } from "@onenomad/schema/brand";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { cleanTempDirs, runCli, sendJson, startFakeServer } from "../src/testing.ts";

// `camp domains`, through the real SDK against a fake server that records every request.

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

const nd = brand.cliCommand;
const TOKEN = `${brand.tokenPrefix}logintokenforthecli00000001`;
const stamp = "2026-01-01T00:00:00.000Z";
const appId = newId(idPrefixes.app);

const domainOf = (over: Record<string, unknown> = {}) => ({
  id: newId(idPrefixes.domain), appId, hostname: "shop.example.com", status: "pending",
  record: { type: "A", name: "shop.example.com", value: "203.0.113.10" }, alternative: null,
  url: "http://shop.example.com", branch: null, redirect: null, check: null, misconfiguredSince: null, dns: null, dnsRecords: null, companion: null, warning: null, verifiedAt: null, createdAt: stamp, ...over,
});
const cname = { type: "CNAME", name: "shop.example.com", value: "web-site.apps.example.net" };
const plan = { dryRun: true, summary: "Would add shop.example.com.", wouldDo: [{ action: "add domain", target: "site/web shop.example.com" }], warnings: [] };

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
  const cli = (argv: string[], options: { tty?: boolean; stdin?: PassThrough } = {}) =>
    runCli(["--project", "site", ...argv], { env: { CAMP_SERVER: s.url, CAMP_TOKEN: TOKEN }, ...(options.tty !== undefined && { tty: options.tty }), ...(options.stdin && { stdin: options.stdin }) });
  return { cli, calls };
}

const base = "/v1/projects/site/apps/web/domains";

describe("domains add", () => {
  it("sends the DNS flags, and says what the provider got instead of printing the record to create", async () => {
    const rec = { name: "shop.example.com", type: "A", value: "203.0.113.10" };
    const dnsRecords = { zone: "example.com", provider: "digitalocean", created: [rec], kept: [], replaced: [], conflicts: [{ name: "www.example.com", type: "A", value: "203.0.113.10", found: ["CNAME web.example.net"] }], warning: null };
    const s = await fake(() => [201, domainOf({ dnsRecords })]);
    const r = await s.cli(["domains", "add", "shop.example.com", "--app", "web", "--replace-dns-record"]);
    expect(s.calls[0]!.body).toMatchObject({ hostname: "shop.example.com", replaceDnsRecord: true });
    expect(r.stdout).toContain("Created A shop.example.com -> 203.0.113.10 at your DNS provider (zone example.com).");
    expect(r.stdout).toContain("Did not create A www.example.com -> 203.0.113.10: www.example.com already has CNAME web.example.net.");
    expect(r.stdout).not.toMatch(/TYPE\s+NAME\s+VALUE/);
    await s.cli(["domains", "add", "shop.example.com", "--app", "web", "--no-dns-record"]);
    expect(s.calls[1]!.body).toMatchObject({ dnsRecord: false });
    await s.cli(["domains", "add", "shop.example.com", "--app", "web"]);
    expect(s.calls[2]!.body).not.toHaveProperty("dnsRecord");
  });

  it("sends the name lowercased and prints the DNS record to create, then the next command", async () => {
    const s = await fake(() => [201, domainOf()]);
    const r = await s.cli(["domains", "add", "Shop.Example.COM", "--app", "web"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "POST", path: base, body: { hostname: "shop.example.com" } });
    expect(r.stdout).toContain("Added shop.example.com (pending).");
    expect(r.stdout).toMatch(/TYPE\s+NAME\s+VALUE/);
    expect(r.stdout).toMatch(/A\s+shop\.example\.com\s+203\.0\.113\.10/);
    expect(r.stdout).toContain(`${nd} domains verify shop.example.com`);
    expect(r.stdout).not.toContain("CNAME");
  });

  it("shows the CNAME alternative when the server gives one, and the whole answer with --json", async () => {
    const body = domainOf({ alternative: cname });
    const s = await fake(() => [201, body]);
    const r = await s.cli(["domains", "add", "shop.example.com", "--app", "web"]);
    expect(r.stdout).toMatch(/CNAME\s+shop\.example\.com\s+web-site\.apps\.example\.net/);
    expect((await s.cli(["domains", "add", "shop.example.com", "--app", "web", "--json"])).json()).toEqual(body);
  });

  it("refuses a name that can never work before sending anything", async () => {
    const s = await fake(() => [201, domainOf()]);
    for (const name of ["*", "*.com", "203.0.113.5", "localhost"]) {
      const r = await s.cli(["domains", "add", name, "--app", "web"]);
      expect(r.code, name).toBe(2);
      expect(r.stderr).toContain("nothing was sent");
    }
    expect(s.calls).toHaveLength(0);
  });

  it("sends a wildcard and says it needs a wildcard DNS record", async () => {
    const s = await fake(() => [201, domainOf({ hostname: "*.example.com", record: { type: "A", name: "*.example.com", value: "203.0.113.10" } })]);
    const r = await s.cli(["domains", "add", "*.Example.com", "--app", "web"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ body: { hostname: "*.example.com" } });
    expect(r.stdout).toMatch(/A\s+\*\.example\.com\s+203\.0\.113\.10/);
    expect(r.stdout).toContain("*.example.com needs a wildcard DNS record");
  });

  it("--dry-run shows the plan; a name another app has is exit 11", async () => {
    const s = await fake((c) => (c.query.get("dryRun") ? [200, plan] : [409, apiError("conflict", { reason: "domain_taken" })]));
    const d = await s.cli(["domains", "add", "shop.example.com", "--app", "web", "--dry-run"]);
    expect(d.code).toBe(0);
    expect(d.stdout).toContain("Would add shop.example.com");
    expect(s.calls[0]!.query.get("dryRun")).toBe("true");
    expect((await s.cli(["domains", "add", "shop.example.com", "--app", "web"])).code).toBe(11);
  });

  it("with no app named, no link and no terminal, does not guess", async () => {
    const s = await fake(() => [200, { items: [{ id: appId, organisationId: newId(idPrefixes.organisation), projectId: newId(idPrefixes.project), serverId: newId(idPrefixes.server), name: "Web", slug: "web", source: { type: "upload" }, buildSettings: { builder: "auto", rootDirectory: ".", installCommand: null, buildCommand: null, startCommand: null, buildMemoryLimitMb: null, buildTimeoutMinutes: null }, port: 3000, healthCheckPath: "/", cpuLimit: 1, memoryLimitMb: 512, url: null, rollbackVersionsKept: 10, createdAt: stamp }], nextCursor: null }]);
    const r = await s.cli(["domains", "add", "shop.example.com"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("web");
    expect(s.calls.every((c) => c.method === "GET")).toBe(true);
  });
});

describe("domains add with a redirect or the www pair", () => {
  const www = domainOf({ hostname: "www.example.com", record: { type: "A", name: "www.example.com", value: "203.0.113.10" }, redirect: { to: "example.com", status: 301 } });

  it("--redirect-to and --status are sent, and the answer says where it redirects", async () => {
    const s = await fake(() => [201, www]);
    const r = await s.cli(["domains", "add", "WWW.example.com", "--redirect-to", "Example.com", "--status", "301", "--app", "web"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ body: { hostname: "www.example.com", redirectTo: "example.com", redirectStatus: 301 } });
    expect(r.stdout).toContain("Added www.example.com (pending), redirecting to example.com with 301.");
  });

  it("--www adds both halves in one call and shows both records", async () => {
    const apex = domainOf({ hostname: "example.com", record: { type: "A", name: "example.com", value: "203.0.113.10" }, redirect: { to: "www.example.com", status: 308 }, companion: domainOf({ hostname: "www.example.com", record: { type: "A", name: "www.example.com", value: "203.0.113.10" } }) });
    const s = await fake(() => [201, apex]);
    const r = await s.cli(["domains", "add", "example.com", "--www", "apex-to-www", "--app", "web"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ body: { hostname: "example.com", pair: "apex-to-www" } });
    expect(r.stdout).toContain("Added example.com (pending), redirecting to www.example.com with 308.");
    expect(r.stdout).toContain("Added www.example.com (pending).");
    expect(r.stdout).toContain(`${nd} domains verify example.com\` and \`${nd} domains verify www.example.com`);
  });

  it("alone, an apex says its www is not added; at a terminal it asks which half redirects", async () => {
    const s = await fake(() => [201, domainOf({ hostname: "example.com" })]);
    expect((await s.cli(["domains", "add", "example.com", "--app", "web"])).stdout).toContain("--www apex-to-www");
    expect(s.calls[0]!.body).toEqual({ hostname: "example.com" });
    const stdin = Object.assign(new PassThrough(), { isTTY: true });
    stdin.end("www-to-apex\n");
    const asked = await s.cli(["domains", "add", "example.com", "--app", "web"], { tty: true, stdin });
    expect(asked.code, asked.stderr).toBe(0);
    expect(s.calls.at(-1)!.body).toEqual({ hostname: "example.com", pair: "www-to-apex" });
  });

  it("at a terminal, shows what is at a managed name and replaces it only on yes", async () => {
    const item = { hostname: "shop.example.com", state: "conflict", zone: "example.com", provider: "digitalocean", connection: "droplet", record: { type: "A", name: "shop.example.com", value: "203.0.113.10" }, found: ["CNAME old.example.net"], note: null };
    const s = await fake((c) => c.path.endsWith("/dns-check") ? [200, { items: [item], checkedAt: stamp }] : [201, domainOf()]);
    const run = async (answer: string) => {
      const stdin = Object.assign(new PassThrough(), { isTTY: true });
      stdin.end(answer);
      const r = await s.cli(["domains", "add", "shop.example.com", "--app", "web"], { tty: true, stdin });
      expect(r.code, r.stderr).toBe(0);
      return r;
    };
    const yes = await run("yes\n");
    expect(yes.stderr + yes.stdout).toContain("it has CNAME old.example.net. Replacing makes A shop.example.com -> 203.0.113.10");
    expect(s.calls.find((c) => c.path.endsWith("/dns-check"))!.query.get("hostname")).toBe("shop.example.com");
    expect(s.calls.at(-1)!.body).toEqual({ hostname: "shop.example.com", replaceDnsRecord: true });
    await run("\n");
    expect(s.calls.at(-1)!.body).toEqual({ hostname: "shop.example.com" });
  });

  it("refuses a bad status, a bad mode, both flags together and a name with no www pair, before sending", async () => {
    const s = await fake(() => [201, www]);
    for (const argv of [["--redirect-to", "example.com", "--status", "302x"], ["--www", "sideways"], ["--www", "both", "--redirect-to", "example.com"], ["--www", "both"]]) {
      const r = await s.cli(["domains", "add", argv.includes("--redirect-to") && !argv.includes("--www") ? "www.example.com" : "shop.example.com", ...argv, "--app", "web"]);
      expect(r.code, argv.join(" ")).toBe(2);
    }
    expect(s.calls).toHaveLength(0);
  });
});

describe("domains for a git branch", () => {
  it("add --branch sends it and says which preview the domain is for; an empty name sends nothing", async () => {
    const s = await fake((c) => [201, domainOf({ hostname: "beta.example.com", branch: (c.body as { branch: string }).branch })]);
    const r = await s.cli(["domains", "add", "beta.example.com", "--branch", "develop", "--app", "web"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]!.body).toEqual({ hostname: "beta.example.com", branch: "develop" });
    expect(r.stdout).toContain("Added beta.example.com (pending), for the develop preview.");
    expect((await s.cli(["domains", "add", "beta.example.com", "--branch", " ", "--app", "web"])).code).toBe(2);
    expect(s.calls).toHaveLength(1);
  });

  it("update --branch and --production send the branch or null, and say what the domain serves", async () => {
    const s = await fake((c) => [200, domainOf({ branch: (c.body as { branch: string | null }).branch })]);
    const r = await s.cli(["domains", "update", "shop.example.com", "--branch", "develop", "--app", "web"]);
    expect(s.calls[0]!.body).toEqual({ branch: "develop" });
    expect(r.stdout).toContain("shop.example.com serves the develop preview.");
    const back = await s.cli(["domains", "update", "shop.example.com", "--production", "--app", "web"]);
    expect(s.calls[1]!.body).toEqual({ branch: null });
    expect(back.stdout).toContain("shop.example.com serves the app.");
    expect((await s.cli(["domains", "update", "shop.example.com", "--branch", "x", "--production", "--app", "web"])).code).toBe(2);
    expect(s.calls).toHaveLength(2);
  });

  it("prints the answer's warning about a branch GitHub does not have, for add and update", async () => {
    const warning = "fake-user/shop has no branch \"nope\" and the app has no preview of it.";
    const s = await fake(() => [200, domainOf({ branch: "nope", warning })]);
    const added = await s.cli(["domains", "add", "beta.example.com", "--branch", "nope", "--app", "web"]);
    expect(added.stdout).toContain(`Warning: ${warning}`);
    const changed = await s.cli(["domains", "update", "beta.example.com", "--branch", "nope", "--app", "web"]);
    expect(changed.stdout).toContain(`Warning: ${warning}`);
  });

  it("the lists show the environment", async () => {
    const s = await fake(() => [200, { items: [domainOf({ branch: "develop" })] }]);
    expect((await s.cli(["domains", "list", "--app", "web"])).stdout).toMatch(/shop\.example\.com\s+preview:develop\s+pending/);
  });
});

describe("domains update", () => {
  it("sends the redirect and prints it; --serve sends null and says it serves the app", async () => {
    const s = await fake((c) => [200, domainOf({ hostname: "www.example.com", redirect: (c.body as { redirectTo: string | null }).redirectTo ? { to: "example.com", status: 308 } : null })]);
    const r = await s.cli(["domains", "update", "www.example.com", "--redirect-to", "example.com", "--app", "web"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "PATCH", path: `${base}/www.example.com`, body: { redirectTo: "example.com" } });
    expect(r.stdout).toContain("www.example.com now redirects to example.com with 308.");
    const back = await s.cli(["domains", "update", "www.example.com", "--serve", "--app", "web"]);
    expect(s.calls[1]!.body).toEqual({ redirectTo: null });
    expect(back.stdout).toContain("www.example.com serves the app.");
    await s.cli(["domains", "update", "www.example.com", "--status", "307", "--app", "web"]);
    expect(s.calls[2]!.body).toEqual({ redirectStatus: 307 });
  });

  it("with nothing to change, or --serve together with a redirect, sends nothing", async () => {
    const s = await fake(() => [200, domainOf()]);
    expect((await s.cli(["domains", "update", "www.example.com", "--app", "web"])).code).toBe(2);
    expect((await s.cli(["domains", "update", "www.example.com", "--serve", "--redirect-to", "example.com", "--app", "web"])).code).toBe(2);
    expect(s.calls).toHaveLength(0);
  });

  it("--dry-run shows the plan, and a refused target is exit 6", async () => {
    const s = await fake((c) => (c.query.get("dryRun") ? [200, { ...plan, summary: "Would make www.example.com redirect to example.com with 308." }] : [400, apiError("validation_failed", { reason: "invalid_request", issues: [{ in: "body", path: "redirectTo", message: "x" }] })]));
    const d = await s.cli(["domains", "update", "www.example.com", "--redirect-to", "example.com", "--app", "web", "--dry-run"]);
    expect(d.stdout).toContain("Would make www.example.com redirect");
    expect((await s.cli(["domains", "update", "www.example.com", "--redirect-to", "example.com", "--app", "web"])).code).toBe(6);
  });
});

describe("domains verify", () => {
  it("on a pass says it is verified and where it answers", async () => {
    const s = await fake(() => [200, { domain: domainOf({ status: "verified", url: "https://shop.example.com" }), check: { passed: true, expected: "x", found: ["A 203.0.113.10"], message: "shop.example.com points at this server." } }]);
    const r = await s.cli(["domains", "verify", "shop.example.com", "--app", "web"]);
    expect(r.code).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "POST", path: `${base}/shop.example.com/verify` });
    expect(r.stdout).toContain("Verified shop.example.com");
    expect(r.stdout).toContain("https://shop.example.com");
  });

  it("on a miss says what was found against what was expected, repeats the record, and exits 0 with passed=false in --json", async () => {
    const answer = { domain: domainOf(), check: { passed: false, expected: "an A record pointing to 203.0.113.10", found: ["A 198.51.100.7"], message: "shop.example.com points to 198.51.100.7, not to this server." } };
    const s = await fake(() => [200, answer]);
    const r = await s.cli(["domains", "verify", "shop.example.com", "--app", "web"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Not verified yet");
    expect(r.stdout).toMatch(/Expected:\s+an A record pointing to 203\.0\.113\.10/);
    expect(r.stdout).toMatch(/Found:\s+A 198\.51\.100\.7/);
    expect(r.stdout).toMatch(/A\s+shop\.example\.com\s+203\.0\.113\.10/);
    expect((await s.cli(["domains", "verify", "shop.example.com", "--app", "web", "--json"])).json<typeof answer>().check.passed).toBe(false);
  });

  it("says 'nothing' when DNS had no answer, and maps a missing scope to exit 4", async () => {
    const s = await fake(() => [200, { domain: domainOf(), check: { passed: false, expected: "x", found: [], message: "No DNS record was found." } }]);
    expect((await s.cli(["domains", "verify", "shop.example.com", "--app", "web"])).stdout).toMatch(/Found:\s+nothing/);
    const f = await fake(() => [403, apiError("missing_scope", { scope: "domains" })]);
    expect((await f.cli(["domains", "verify", "shop.example.com", "--app", "web"])).code).toBe(4);
  });
});

describe("domains list", () => {
  it("lists name, status, record and address, and says which are not verified", async () => {
    const s = await fake(() => [200, { items: [domainOf({ status: "verified", url: "https://shop.example.com" }), domainOf({ hostname: "b.example.com", record: { type: "A", name: "b.example.com", value: "203.0.113.10" } })] }]);
    const r = await s.cli(["domains", "list", "--app", "web"]);
    expect(r.stdout.split("\n")[0]).toMatch(/^NAME\s+ENV\s+STATUS\s+LAST CHECK\s+RECORD\s+REDIRECT\s+URL$/);
    expect(r.stdout).toMatch(/shop\.example\.com\s+production\s+verified\s+-\s+A 203\.0\.113\.10\s+-\s+https:\/\/shop\.example\.com/);
    expect(r.stdout).toContain("1 not verified yet");
    expect(s.calls[0]).toMatchObject({ method: "GET", path: base });
  });

  it("shows where a domain redirects", async () => {
    const s = await fake(() => [200, { items: [domainOf({ hostname: "www.example.com", redirect: { to: "example.com", status: 301 } })] }]);
    expect((await s.cli(["domains", "list", "--app", "web"])).stdout).toMatch(/www\.example\.com\s+production\s+pending\s+-\s+A 203\.0\.113\.10\s+301 -> example\.com/);
  });

  it("says how to add the first one", async () => {
    const s = await fake(() => [200, { items: [] }]);
    expect((await s.cli(["domains", "list", "--app", "web"])).stdout).toContain(`${nd} domains add`);
  });
});

describe("domains rm", () => {
  const gone = { id: newId(idPrefixes.domain), deleted: true, dns: null };
  const handler = (c: Call): [number, unknown] => [200, c.query.get("dryRun") ? { ...plan, summary: "Would remove the domain." } : gone];

  it("needs --yes without a terminal and calls nothing without it", async () => {
    const s = await fake(handler);
    const r = await s.cli(["domains", "rm", "shop.example.com", "--app", "web"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--yes");
    expect(s.calls).toHaveLength(0);
  });

  it("removes with --yes and says the automatic address stays", async () => {
    const s = await fake(handler);
    const r = await s.cli(["domains", "rm", "shop.example.com", "--yes", "--app", "web"]);
    expect(r.code).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "DELETE", path: `${base}/shop.example.com` });
    expect(r.stdout).toContain("Removed shop.example.com");
    expect((await s.cli(["domains", "rm", "shop.example.com", "--yes", "--app", "web", "--json"])).json()).toMatchObject({ deleted: true, hostname: "shop.example.com" });
  });

  it("--keep-dns-records sends dnsRecords=false, and the records it deleted or left are said", async () => {
    const s = await fake(() => [200, { ...gone, dns: { removed: [{ name: "shop.example.com", type: "A", value: "203.0.113.10" }], left: [{ name: "www.example.com", type: "A", value: "203.0.113.10", why: "It was changed at the provider since." }] } }]);
    const r = await s.cli(["domains", "rm", "shop.example.com", "--yes", "--app", "web", "--keep-dns-records"]);
    expect(s.calls[0]!.query.get("dnsRecords")).toBe("false");
    expect(r.stdout).toContain("Deleted A shop.example.com -> 203.0.113.10 at your DNS provider.");
    expect(r.stdout).toContain("Left A www.example.com -> 203.0.113.10 at your DNS provider: It was changed at the provider since.");
  });

  it("--dry-run shows the plan without asking, and an unknown name is exit 5", async () => {
    const s = await fake(handler);
    const d = await s.cli(["domains", "rm", "shop.example.com", "--app", "web", "--dry-run"]);
    expect(d.code).toBe(0);
    expect(s.calls[0]!.query.get("dryRun")).toBe("true");
    const f = await fake(() => [404, apiError("not_found")]);
    expect((await f.cli(["domains", "rm", "nope.example.com", "--yes", "--app", "web"])).code).toBe(5);
  });
});

describe("domains list across projects", () => {
  it("with no app lists every domain on the projects you can see, narrowed by --project, one row each", async () => {
    const item = { id: newId(idPrefixes.domain), hostname: "shop.example.com", project: { id: newId(idPrefixes.project), slug: "site", name: "Site" }, app: { id: appId, slug: "web", name: "Web" }, environment: "production", branch: null, status: "pending", certificate: "pending", redirect: { to: "example.com", status: 308 }, url: "http://shop.example.com", check: null, misconfiguredSince: null, dns: null, verifiedAt: null, createdAt: stamp };
    const moved = { ...item, hostname: "old.example.com", status: "verified", certificate: "managed", redirect: null, misconfiguredSince: stamp, check: { at: "2026-01-02T03:04:05.000Z", passed: false, found: ["A 198.51.100.7"], message: "old.example.com points to 198.51.100.7, not to this server (203.0.113.10)." } };
    const s = await fake(() => [200, { items: [item, moved] }]);
    const r = await s.cli(["domains", "ls"]);
    expect(r.stdout.split("\n")[0]).toMatch(/^NAME\s+PROJECT\s+APP\s+ENV\s+DNS\s+LAST CHECK\s+CERTIFICATE\s+REDIRECT\s+ADDED$/);
    expect(r.stdout).toMatch(/shop\.example\.com\s+site\s+web\s+production\s+pending\s+-\s+pending\s+308 -> example\.com\s+2026-01-01/);
    expect(r.stdout).toMatch(/old\.example\.com\s+site\s+web\s+production\s+invalid configuration\s+2026-01-02 03:04 not pointing here/);
    expect(r.stdout).toContain("Invalid configuration: old.example.com keeps serving, but old.example.com points to 198.51.100.7, not to this server (203.0.113.10).");
    expect(s.calls[0]).toMatchObject({ method: "GET", path: "/v1/domains" });
    expect(s.calls[0]!.query.get("project")).toBe("site"); // the fake always passes --project site
  });
});

describe("domains dns-check and dns-record", () => {
  it("prints where each name stands, and makes an added domain's record with --replace", async () => {
    const want = { type: "A", name: "example.com", value: "203.0.113.10" };
    const items = [
      { hostname: "example.com", state: "missing", zone: "example.com", provider: "digitalocean", connection: "droplet", record: want, found: [], note: null },
      { hostname: "www.example.com", state: "unmanaged", zone: null, provider: null, connection: null, record: { ...want, name: "www.example.com" }, found: [], note: "None of the connected DNS providers holds this name's zone." },
    ];
    const rec = { name: "shop.example.com", type: "A", value: "203.0.113.10" };
    const s = await fake((c) => c.path.endsWith("/dns-check") ? [200, { items, checkedAt: stamp }] : [200, { domain: domainOf(), dnsRecords: { zone: "example.com", provider: "digitalocean", created: [rec], kept: [], replaced: [{ ...rec, was: ["CNAME old.example.net"] }], conflicts: [], warning: null } }]);
    const c = await s.cli(["domains", "dns-check", "example.com", "--www", "--app", "web"]);
    expect(c.code, c.stderr).toBe(0);
    expect(s.calls[0]!.query.get("pair")).toBe("true");
    expect(c.stdout).toContain("example.com: managed here (zone example.com, connection droplet). Basecamp can create A example.com -> 203.0.113.10.");
    expect(c.stdout).toContain("www.example.com: not managed here. None of the connected DNS providers holds this name's zone.");
    const r = await s.cli(["domains", "dns-record", "shop.example.com", "--replace", "--app", "web"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[1]).toMatchObject({ method: "POST", path: `${base}/shop.example.com/dns-record`, body: { replace: true } });
    expect(r.stdout).toContain("Created A shop.example.com -> 203.0.113.10 at your DNS provider (zone example.com). It replaced CNAME old.example.net.");
  });
});
