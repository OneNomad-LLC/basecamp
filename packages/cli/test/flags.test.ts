import { afterAll, afterEach, describe, expect, it } from "vitest";
import { brand } from "@onenomad/schema/brand";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { cleanTempDirs, runCli, sendJson, startFakeServer } from "../src/testing.ts";

// `camp flags`, through the real SDK against a fake server that records every request.

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

const nd = brand.cliCommand;
const TOKEN = `${brand.tokenPrefix}logintokenforthecli00000001`;
const stamp = "2026-01-01T00:00:00.000Z";
const plan = { dryRun: true, summary: "Would do it.", wouldDo: [{ action: "x", target: "site/new-checkout" }], warnings: [] };

const envOf = (environment: string, over: Record<string, unknown> = {}) => ({ environment, enabled: false, offVariant: "off", fallthrough: "on", rules: [], rollout: null, updatedAt: stamp, ...over });
const flagOf = (over: Record<string, unknown> = {}) => ({
  id: newId(idPrefixes.flag), organisationId: newId(idPrefixes.organisation), projectId: newId(idPrefixes.project), slug: "new-checkout", description: "", type: "boolean",
  variants: [{ name: "off", value: false }, { name: "on", value: true }], environments: [envOf("production"), envOf("preview")], archivedAt: null, createdAt: stamp, updatedAt: stamp, ...over,
});
const rule = (over: Record<string, unknown> = {}) => ({ id: "r_aaaa1111", attribute: "plan", operator: "is", values: ["pro"], variant: "on", ...over });

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the fake server records whatever the CLI sent; each test reads the part it expects
interface Call { method: string; path: string; query: URLSearchParams; body: any }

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
  const cli = (argv: string[]) => runCli(["--project", "site", ...argv], { env: { CAMP_SERVER: s.url, CAMP_TOKEN: TOKEN } });
  return { cli, calls };
}

const base = "/v1/projects/site/flags";

describe("flags ls", () => {
  it("shows what each flag does in each environment, and --json is the API's list", async () => {
    const body = { items: [flagOf({ environments: [envOf("production", { enabled: true, rules: [rule()], rollout: { by: "userId", split: [{ variant: "on", percent: 30 }, { variant: "off", percent: 70 }] } }), envOf("preview")] })], limit: 200 };
    const s = await fake(() => [200, body]);
    const r = await s.cli(["flags", "ls"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "GET", path: base });
    expect(r.stdout).toMatch(/SLUG\s+TYPE\s+PRODUCTION\s+PREVIEW/);
    expect(r.stdout).toContain("on, 1 rule, rollout 30% on, 70% off by userId");
    expect(r.stdout).toContain("off (serves off)");
    expect(JSON.parse((await s.cli(["flags", "ls", "--json"])).stdout)).toEqual(body);
  });

  it("asks for archived ones with --archived, and says how to make the first", async () => {
    const s = await fake(() => [200, { items: [], limit: 200 }]);
    const r = await s.cli(["flags", "ls", "--archived"]);
    expect(s.calls[0]!.query.get("archived")).toBe("true");
    expect(r.stdout).toContain(`${nd} flags create`);
  });
});

describe("flags create", () => {
  it("makes a boolean flag by default", async () => {
    const s = await fake(() => [201, flagOf()]);
    const r = await s.cli(["flags", "create", "new-checkout", "--description", "The new flow"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "POST", path: base, body: { slug: "new-checkout", type: "boolean", description: "The new flow" } });
    expect(s.calls[0]!.body.variants).toBeUndefined();
    expect(r.stdout).toContain("Created new-checkout");
  });

  it("reads each variant's value as the flag's type", async () => {
    const s = await fake(() => [201, flagOf({ type: "number", variants: [{ name: "small", value: 10 }, { name: "large", value: 100 }] })]);
    await s.cli(["flags", "create", "plan-limit", "--type", "number", "--variant", "small=10", "--variant", "large=100", "--fallthrough", "large"]);
    expect(s.calls[0]!.body).toMatchObject({ type: "number", variants: [{ name: "small", value: 10 }, { name: "large", value: 100 }], fallthrough: "large" });
    const j = await fake(() => [201, flagOf({ type: "json" })]);
    await j.cli(["flags", "create", "limits", "--type", "json", "--variant", `a={"max":5}`]);
    expect(j.calls[0]!.body.variants).toEqual([{ name: "a", value: { max: 5 } }]);
  });

  it("refuses what cannot work, before sending anything", async () => {
    const s = await fake(() => [201, flagOf()]);
    for (const argv of [
      ["flags", "create", "x", "--type", "string"],
      ["flags", "create", "x", "--type", "number", "--variant", "a=ten"],
      ["flags", "create", "x", "--type", "colour"],
      ["flags", "create", "x", "--type", "string", "--variant", "novalue"],
    ]) expect((await s.cli(argv)).code, argv.join(" ")).toBe(2);
    expect(s.calls).toEqual([]);
  });

  it("--dry-run asks for a dry run and prints the plan", async () => {
    const s = await fake(() => [200, plan]);
    const r = await s.cli(["flags", "create", "x", "--dry-run"]);
    expect(s.calls[0]!.query.get("dryRun")).toBe("true");
    expect(r.stdout).toContain("Would do it.");
  });
});

describe("flags get and set", () => {
  it("shows variants, rules and the rollout", async () => {
    const f = flagOf({ environments: [envOf("production", { enabled: true, rules: [rule()], rollout: { by: "orgId", split: [{ variant: "on", percent: 25 }, { variant: "off", percent: 75 }] } }), envOf("preview")] });
    const s = await fake(() => [200, f]);
    const r = await s.cli(["flags", "get", "new-checkout"]);
    expect(s.calls[0]).toMatchObject({ method: "GET", path: `${base}/new-checkout` });
    expect(r.stdout).toContain("on = true");
    expect(r.stdout).toContain("rule 1 [r_aaaa1111]: plan is pro -> on");
    expect(r.stdout).toContain("rollout by orgId: 25% on, 75% off");
  });

  it("turns an environment on or off, and needs --env", async () => {
    const s = await fake(() => [200, flagOf({ environments: [envOf("production", { enabled: true }), envOf("preview")] })]);
    const r = await s.cli(["flags", "set", "new-checkout", "--env", "production", "--on", "--fallthrough", "on"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "PATCH", path: `${base}/new-checkout/environments/production`, body: { enabled: true, fallthrough: "on" } });
    expect(r.stdout).toContain("nothing is redeployed");
    expect((await s.cli(["flags", "set", "new-checkout", "--on"])).code).toBe(2);
    expect((await s.cli(["flags", "set", "new-checkout", "--env", "staging", "--on"])).code).toBe(2);
    expect((await s.cli(["flags", "set", "new-checkout", "--env", "production"])).code).toBe(2);
    expect((await s.cli(["flags", "set", "new-checkout", "--env", "production", "--on", "--off"])).code).toBe(2);
    expect(s.calls).toHaveLength(1);
  });
});

describe("flags rule", () => {
  it("adds a rule at the end or at a position, keeping the others in order", async () => {
    const existing = rule({ id: "r_first" });
    const s = await fake((c) => c.method === "GET" ? [200, flagOf({ environments: [envOf("production", { rules: [existing] }), envOf("preview")] })] : [200, flagOf({ environments: [envOf("production", { rules: [rule()] }), envOf("preview")] })]);
    const r = await s.cli(["flags", "rule", "add", "new-checkout", "--env", "production", "--attribute", "appVersion", "--operator", "semver_greater", "--value", "2.0.0", "--variant", "on", "--id", "beta"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls.map((c) => c.method)).toEqual(["GET", "PATCH"]);
    expect(s.calls[1]!.body.rules).toEqual([existing, { id: "beta", attribute: "appVersion", operator: "semver_greater", values: ["2.0.0"], variant: "on" }]);
    await s.cli(["flags", "rule", "add", "new-checkout", "--env", "production", "--attribute", "plan", "--operator", "one_of", "--value", "pro", "--value", "team", "--variant", "on", "--position", "1"]);
    expect(s.calls[3]!.body.rules.map((x: { attribute: string }) => x.attribute)).toEqual(["plan", "plan"]);
    expect(s.calls[3]!.body.rules[0]).toMatchObject({ values: ["pro", "team"] });
    expect(s.calls[3]!.body.rules[0].id).toBeUndefined();
  });

  it("removes a rule by id, and says when there is none", async () => {
    const s = await fake((c) => c.method === "GET" ? [200, flagOf({ environments: [envOf("production", { rules: [rule({ id: "r_a" }), rule({ id: "r_b" })] }), envOf("preview")] })] : [200, flagOf()]);
    const r = await s.cli(["flags", "rule", "rm", "new-checkout", "r_a", "--env", "production"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[1]!.body.rules.map((x: { id: string }) => x.id)).toEqual(["r_b"]);
    const none = await s.cli(["flags", "rule", "rm", "new-checkout", "r_zzz", "--env", "production"]);
    expect(none.code).toBe(2);
    expect(s.calls).toHaveLength(3); // the second try read the flag and stopped
  });

  it("refuses an unknown operator or no value, before sending anything", async () => {
    const s = await fake(() => [200, flagOf()]);
    expect((await s.cli(["flags", "rule", "add", "x", "--env", "production", "--attribute", "a", "--operator", "like", "--value", "v", "--variant", "on"])).code).toBe(2);
    expect((await s.cli(["flags", "rule", "add", "x", "--env", "production", "--attribute", "a", "--operator", "is", "--variant", "on"])).code).toBe(2);
    expect(s.calls).toEqual([]);
  });
});

describe("flags rollout, archive and eval", () => {
  it("sets a split, with the key if given, and clears it", async () => {
    const s = await fake(() => [200, flagOf()]);
    await s.cli(["flags", "rollout", "new-checkout", "--env", "production", "--split", "on=10,off=90", "--by", "orgId"]);
    expect(s.calls[0]).toMatchObject({ method: "PATCH", path: `${base}/new-checkout/environments/production`, body: { rollout: { by: "orgId", split: [{ variant: "on", percent: 10 }, { variant: "off", percent: 90 }] } } });
    await s.cli(["flags", "rollout", "new-checkout", "--env", "preview", "--clear"]);
    expect(s.calls[1]!.body).toEqual({ rollout: null });
    expect((await s.cli(["flags", "rollout", "new-checkout", "--env", "production"])).code).toBe(2);
    expect((await s.cli(["flags", "rollout", "new-checkout", "--env", "production", "--split", "on"])).code).toBe(2);
    expect(s.calls).toHaveLength(2);
  });

  it("archives and brings back", async () => {
    const s = await fake(() => [200, flagOf()]);
    const a = await s.cli(["flags", "archive", "new-checkout"]);
    expect(s.calls[0]).toMatchObject({ method: "POST", path: `${base}/new-checkout/archive` });
    expect(a.stdout).toContain("Archived new-checkout");
    await s.cli(["flags", "archive", "new-checkout", "--undo"]);
    expect(s.calls[1]).toMatchObject({ method: "POST", path: `${base}/new-checkout/unarchive` });
  });

  it("evaluates a context and shows why", async () => {
    const results = [
      { slug: "new-checkout", value: true, variant: "on", reason: "rule", ruleId: "r_aaaa1111" },
      { slug: "banner", value: "50% off", variant: "sale", reason: "fallthrough" },
      { slug: "gone", value: null, variant: null, reason: "error", error: "The project has no flag." },
    ];
    const s = await fake(() => [200, { environment: "production", results }]);
    const r = await s.cli(["flags", "eval", "--context", "userId=u_1", "--context", "plan=pro"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "POST", path: "/v1/flags/evaluate", body: { project: "site", environment: "production", context: { userId: "u_1", plan: "pro" } } });
    expect(s.calls[0]!.body.flags).toBeUndefined();
    expect(r.stdout).toContain("rule r_aaaa1111");
    expect(r.stdout).toContain(`"50% off"`);
    expect(r.stdout).toContain("error: The project has no flag.");
    await s.cli(["flags", "eval", "banner", "--env", "preview"]);
    expect(s.calls[1]!.body).toMatchObject({ environment: "preview", flags: ["banner"], context: {} });
    expect((await s.cli(["flags", "eval", "--context", "nonsense"])).code).toBe(2);
  });
});
