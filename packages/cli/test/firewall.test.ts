import { afterAll, afterEach, describe, expect, it } from "vitest";
import { brand } from "@onenomad/schema/brand";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { conditionOf } from "../src/commands/firewall.ts";
import { cleanTempDirs, runCli, sendJson, startFakeServer } from "../src/testing.ts";

// `camp firewall`, through the real SDK against a fake server that records every request.

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

const TOKEN = `${brand.tokenPrefix}logintokenforthecli00000001`;
const stamp = "2026-01-01T00:00:00.000Z";
const ruleId = (n: number) => `fwr_${String(n).padStart(26, "0")}`;
const ruleOf = (n: number, over: Record<string, unknown> = {}) => ({ id: ruleId(n), name: `rule ${n}`, enabled: true, position: n, action: "deny", conditions: [{ field: "country", op: "is", values: ["DE"] }], rateLimit: null, createdAt: stamp, updatedAt: stamp, ...over });
const firewall = (rules = [ruleOf(1), ruleOf(2, { action: "rate_limit", conditions: [], rateLimit: { requests: 100, windowSeconds: 60 } })], over: Record<string, unknown> = {}) =>
  ({ attackChallenge: false, rules, blocked: [{ id: newId(idPrefixes.firewallBlock), value: "203.0.113.0/24", note: "scanner", createdAt: stamp }], limits: { rules: 100, blocks: 1000 }, active: true, ...over });
const plan = { dryRun: true, summary: "Would do it.", wouldDo: [{ action: "x", target: "shop" }], warnings: [] };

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
  const cli = (argv: string[]) => runCli(argv, { env: { CAMP_SERVER: s.url, CAMP_TOKEN: TOKEN, CAMP_PROJECT: "shop" } });
  return { cli, calls };
}

describe("a condition as typed", () => {
  it("reads field, operator and comma separated values, and `is not` as is_not", () => {
    expect(conditionOf("country is NL,DE")).toEqual({ field: "country", op: "is", values: ["NL", "DE"] });
    expect(conditionOf("path starts_with /admin, /wp-")).toEqual({ field: "path", op: "starts_with", values: ["/admin", "/wp-"] });
    expect(conditionOf("user-agent contains curl")).toEqual({ field: "user_agent", op: "contains", values: ["curl"] });
    expect(conditionOf("ip is not 203.0.113.0/24")).toEqual({ field: "ip", op: "is_not", values: ["203.0.113.0/24"] });
  });
  it("refuses what is not a condition, with what to write", () => {
    for (const bad of ["country", "colour is red", "country contains NL", "path is"]) expect(() => conditionOf(bad), bad).toThrow();
  });
});

describe("firewall show", () => {
  it("lists the rules in order with what each does, the block list and the attack switch; --json is the API's answer", async () => {
    const body = firewall();
    const s = await fake(() => [200, body]);
    const r = await s.cli(["firewall", "show"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "GET", path: "/v1/projects/shop/firewall" });
    expect(r.stdout).toContain("Attack challenge mode: off");
    expect(r.stdout).toContain("country is DE");
    expect(r.stdout).toContain("rate limit 100 per 60s");
    expect(r.stdout).toContain("every request");
    expect(r.stdout).toContain("203.0.113.0/24  (scanner)");
    expect((await s.cli(["firewall", "show", "--json"])).json()).toEqual(body);
  });
});

describe("firewall rules", () => {
  it("adds a deny rule from --when conditions, a rate limit rule with its limit, and sends --position and --off", async () => {
    const s = await fake((c) => [201, ruleOf(1, (c.body as { name: string }).name === "slow" ? { name: "slow", action: "rate_limit", rateLimit: { requests: 100, windowSeconds: 60 } } : {})]);
    const r = await s.cli(["firewall", "rules", "add", "block DE", "--action", "deny", "--when", "country is DE", "--when", "path starts_with /admin", "--position", "1", "--off"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "POST", path: "/v1/projects/shop/firewall/rules", body: { name: "block DE", action: "deny", position: 1, enabled: false, conditions: [{ field: "country", op: "is", values: ["DE"] }, { field: "path", op: "starts_with", values: ["/admin"] }] } });
    const limited = await s.cli(["firewall", "rules", "add", "slow", "--action", "rate_limit", "--when", "path starts_with /api", "--requests", "100", "--window", "60"]);
    expect(limited.code, limited.stderr).toBe(0);
    expect(s.calls[1]).toMatchObject({ body: { action: "rate_limit", rateLimit: { requests: 100, windowSeconds: 60 } } });
  });

  it("refuses a bad action, a missing limit and a limit on another action before sending", async () => {
    const s = await fake(() => [201, ruleOf(1)]);
    for (const argv of [
      ["firewall", "rules", "add", "x", "--action", "ban"], ["firewall", "rules", "add", "x", "--action", "rate_limit"], ["firewall", "rules", "add", "x", "--action", "deny", "--requests", "5", "--window", "10"],
      ["firewall", "rules", "add", "x", "--action", "deny", "--when", "country contains NL"], ["firewall", "rules", "add", "x", "--action", "deny", "--position", "0"],
    ]) expect((await s.cli(argv)).code, argv.join(" ")).toBe(2);
    expect(s.calls).toEqual([]);
  });

  it("previews with --dry-run and sends dryRun", async () => {
    const s = await fake(() => [200, plan]);
    const r = await s.cli(["firewall", "rules", "add", "x", "--action", "deny", "--dry-run"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]!.query.get("dryRun")).toBe("true");
    expect(r.stdout).toContain("Would do it.");
  });

  it("changes a rule found by name or position, and switches it off", async () => {
    const s = await fake((c) => (c.method === "GET" ? [200, firewall()] : [200, ruleOf(2, { enabled: false })]));
    const r = await s.cli(["firewall", "rules", "set", "rule 2", "--disable", "--rename", "limit"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls.at(-1)).toMatchObject({ method: "PATCH", path: `/v1/projects/shop/firewall/rules/${ruleId(2)}`, body: { name: "limit", enabled: false } });
    expect((await s.cli(["firewall", "rules", "set", "1", "--when", "country is FR"])).code).toBe(0);
    expect(s.calls.at(-1)).toMatchObject({ path: `/v1/projects/shop/firewall/rules/${ruleId(1)}`, body: { conditions: [{ values: ["FR"] }] } });
    expect((await s.cli(["firewall", "rules", "set", "rule 2"])).code).toBe(2);
    expect((await s.cli(["firewall", "rules", "set", "nope", "--disable"])).code).toBe(2);
  });

  it("moves a rule by sending every id in the new order", async () => {
    const s = await fake((c) => (c.method === "GET" ? [200, firewall([ruleOf(1), ruleOf(2), ruleOf(3)])] : [200, firewall([ruleOf(3), ruleOf(1), ruleOf(2)])]));
    const r = await s.cli(["firewall", "rules", "move", "rule 3", "--to", "1"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls.at(-1)).toMatchObject({ method: "POST", path: "/v1/projects/shop/firewall/rules/order", body: { order: [ruleId(3), ruleId(1), ruleId(2)] } });
  });

  it("deletes a rule with --yes, and refuses without a terminal and without --yes", async () => {
    const s = await fake((c) => (c.method === "GET" ? [200, firewall()] : [200, { id: ruleId(1), deleted: true }]));
    expect((await s.cli(["firewall", "rules", "rm", "rule 1"])).code).toBe(2);
    expect(s.calls.filter((c) => c.method === "DELETE")).toEqual([]);
    const r = await s.cli(["firewall", "rules", "rm", "rule 1", "--yes"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls.at(-1)).toMatchObject({ method: "DELETE", path: `/v1/projects/shop/firewall/rules/${ruleId(1)}` });
  });
});

describe("firewall block, attack and traffic", () => {
  it("blocks and unblocks an address", async () => {
    const s = await fake((c) => (c.method === "POST" ? [201, { id: newId(idPrefixes.firewallBlock), value: "203.0.113.9", note: "", createdAt: stamp }] : [200, { id: newId(idPrefixes.firewallBlock), deleted: true }]));
    expect((await s.cli(["firewall", "block", "add", "203.0.113.9", "--note", "scanner"])).code).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "POST", path: "/v1/projects/shop/firewall/blocks", body: { value: "203.0.113.9", note: "scanner" } });
    expect((await s.cli(["firewall", "block", "rm", "203.0.113.0/24"])).code).toBe(0);
    expect(s.calls[1]).toMatchObject({ method: "DELETE", path: "/v1/projects/shop/firewall/blocks/203.0.113.0%2F24" });
  });

  it("switches attack challenge mode on and off, and refuses anything else", async () => {
    const s = await fake(() => [200, firewall([], { attackChallenge: true })]);
    const on = await s.cli(["firewall", "attack", "on"]);
    expect(on.code, on.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "PATCH", path: "/v1/projects/shop/firewall", body: { attackChallenge: true } });
    expect((await s.cli(["firewall", "attack", "off"])).code).toBe(0);
    expect(s.calls[1]).toMatchObject({ body: { attackChallenge: false } });
    expect((await s.cli(["firewall", "attack", "maybe"])).code).toBe(2);
  });

  it("shows the counts, naming a deleted rule", async () => {
    const counts = { deny: 3, allow: 0, challenge: 1, rateLimit: 0 };
    const s = await fake(() => [200, { range: "24h", from: stamp, to: stamp, step: "hour", series: [], totals: counts, rules: [{ ruleId: ruleId(1), name: "block DE", ...counts, total: 4 }, { ruleId: ruleId(9), name: null, ...counts, total: 4 }] }]);
    const r = await s.cli(["firewall", "traffic", "--range", "7d"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ path: "/v1/projects/shop/firewall/traffic" });
    expect(s.calls[0]!.query.get("range")).toBe("7d");
    expect(r.stdout).toContain("3 denied");
    expect(r.stdout).toContain("block DE");
    expect(r.stdout).toContain("(deleted)");
    expect((await s.cli(["firewall", "traffic", "--range", "1y"])).code).toBe(2);
  });
});
