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
  url: "http://shop.example.com", verifiedAt: null, createdAt: stamp, ...over,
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
  const cli = (argv: string[], options: { tty?: boolean } = {}) =>
    runCli(["--project", "site", ...argv], { env: { CAMP_SERVER: s.url, CAMP_TOKEN: TOKEN }, ...(options.tty !== undefined && { tty: options.tty }) });
  return { cli, calls };
}

const base = "/v1/projects/site/apps/web/domains";

describe("domains add", () => {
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
    for (const name of ["*.example.com", "203.0.113.5", "localhost"]) {
      const r = await s.cli(["domains", "add", name, "--app", "web"]);
      expect(r.code, name).toBe(2);
      expect(r.stderr).toContain("nothing was sent");
    }
    expect(s.calls).toHaveLength(0);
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
    expect(r.stdout.split("\n")[0]).toMatch(/^NAME\s+STATUS\s+RECORD\s+URL$/);
    expect(r.stdout).toMatch(/shop\.example\.com\s+verified\s+A 203\.0\.113\.10\s+https:\/\/shop\.example\.com/);
    expect(r.stdout).toContain("1 not verified yet");
    expect(s.calls[0]).toMatchObject({ method: "GET", path: base });
  });

  it("says how to add the first one", async () => {
    const s = await fake(() => [200, { items: [] }]);
    expect((await s.cli(["domains", "list", "--app", "web"])).stdout).toContain(`${nd} domains add`);
  });
});

describe("domains rm", () => {
  const gone = { id: newId(idPrefixes.domain), deleted: true };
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
    const item = { id: newId(idPrefixes.domain), hostname: "shop.example.com", project: { id: newId(idPrefixes.project), slug: "site", name: "Site" }, app: { id: appId, slug: "web", name: "Web" }, environment: "production", status: "pending", certificate: "pending", url: "http://shop.example.com", verifiedAt: null, createdAt: stamp };
    const s = await fake(() => [200, { items: [item] }]);
    const r = await s.cli(["domains", "ls"]);
    expect(r.stdout.split("\n")[0]).toMatch(/^NAME\s+PROJECT\s+APP\s+ENV\s+DNS\s+CERTIFICATE\s+ADDED$/);
    expect(r.stdout).toMatch(/shop\.example\.com\s+site\s+web\s+production\s+pending\s+pending\s+2026-01-01/);
    expect(s.calls[0]).toMatchObject({ method: "GET", path: "/v1/domains" });
    expect(s.calls[0]!.query.get("project")).toBe("site"); // the fake always passes --project site
  });
});
