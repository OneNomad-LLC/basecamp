import { describe, expect, it } from "vitest";
import type { FirewallCondition, FirewallRateLimit } from "@onenomad/schema/entities/firewall";
import { compilePolicy, decide, type Verdict } from "./engine.ts";
import type { Facts } from "./match.ts";
import { createRateCounter } from "./rate.ts";

const f: Facts = { clientIp: "203.0.113.7", country: "NL", path: "/admin", method: "GET", host: "a.test", userAgent: "curl/8" };
const is = (field: FirewallCondition["field"], ...values: string[]): FirewallCondition => ({ field, op: "is", values });
let n = 0;
const rule = (action: string, conditions: FirewallCondition[] = [], extra: { enabled?: boolean; rateLimit?: FirewallRateLimit } = {}) =>
  ({ id: `fwr_${++n}`, name: `rule ${n}`, enabled: extra.enabled ?? true, action, conditions, rateLimit: extra.rateLimit ?? null }) as never;
const policy = (rules: unknown[], o: { blocked?: string[]; attackChallenge?: boolean } = {}) => compilePolicy({ projectId: "prj_1", rules: rules as never, blocked: o.blocked ?? [], attackChallenge: o.attackChallenge ?? false });
const run = (p: ReturnType<typeof policy>, facts: Partial<Facts> = {}, o: { pass?: boolean; at?: number; counter?: ReturnType<typeof createRateCounter> } = {}): Verdict =>
  decide(p, { ...f, ...facts }, o.pass ?? false, o.counter ?? createRateCounter(), o.at ?? 0);

describe("the firewall's decision", () => {
  it("passes a request when nothing matches", () => {
    expect(run(policy([rule("deny", [is("country", "DE")])]))).toEqual({ kind: "pass" });
    expect(run(policy([]))).toEqual({ kind: "pass" });
  });

  it("denies on a deny rule, and says which", () => {
    const r = rule("deny", [is("path", "/admin")]);
    expect(run(policy([r]))).toEqual({ kind: "deny", by: (r as { id: string }).id });
  });

  it("goes by the first rule that matches: a rule above beats a rule below", () => {
    const allow = rule("allow", [is("ip", "203.0.113.7")]);
    const deny = rule("deny", [is("path", "/admin")]);
    expect(run(policy([allow, deny])).kind).toBe("allow");
    expect(run(policy([deny, allow])).kind).toBe("deny");
  });

  it("an allow rule lets the request through attack challenge mode and the rules after it, but not the block list", () => {
    const allow = rule("allow", [is("ip", "203.0.113.7")]);
    expect(run(policy([allow, rule("challenge")], { attackChallenge: true })).kind).toBe("allow");
    expect(run(policy([allow], { blocked: ["203.0.113.0/24"] })).kind).toBe("deny");
  });

  it("skips a rule that is switched off", () => {
    expect(run(policy([rule("deny", [], { enabled: false })]))).toEqual({ kind: "pass" });
  });

  it("denies an address on the block list before any rule, naming the list", () => {
    expect(run(policy([rule("allow")], { blocked: ["203.0.113.0/24"] }))).toEqual({ kind: "deny", by: "block_list" });
    expect(run(policy([], { blocked: ["198.51.100.1"] }))).toEqual({ kind: "pass" });
  });

  it("challenges on a challenge rule until the visitor holds a pass, then goes on to the rules below", () => {
    const c = rule("challenge", [is("path", "/admin")]);
    const d = rule("deny", [is("country", "NL")]);
    expect(run(policy([c, d])).kind).toBe("challenge");
    expect(run(policy([c, d]), {}, { pass: true }).kind).toBe("deny");
    expect(run(policy([c]), {}, { pass: true })).toEqual({ kind: "pass" });
  });

  it("challenges every visitor without a pass in attack challenge mode, after the rules", () => {
    expect(run(policy([], { attackChallenge: true }))).toEqual({ kind: "challenge", by: "attack_mode" });
    expect(run(policy([], { attackChallenge: true }), {}, { pass: true })).toEqual({ kind: "pass" });
    expect(run(policy([rule("deny", [is("path", "/admin")])], { attackChallenge: true })).kind).toBe("deny");
  });

  it("each condition decides a rule: ip, country, path, method, host, user agent", () => {
    const hit = (c: FirewallCondition) => run(policy([rule("deny", [c])])).kind === "deny";
    expect(hit(is("ip", "203.0.113.0/24"))).toBe(true);
    expect(hit(is("country", "NL"))).toBe(true);
    expect(hit(is("path", "/admin"))).toBe(true);
    expect(hit(is("method", "GET"))).toBe(true);
    expect(hit(is("host", "a.test"))).toBe(true);
    expect(hit({ field: "user_agent", op: "contains", values: ["curl"] })).toBe(true);
    expect(hit(is("ip", "198.51.100.0/24"))).toBe(false);
    expect(hit(is("country", "DE"))).toBe(false);
    expect(hit(is("path", "/"))).toBe(false);
    expect(hit(is("method", "POST"))).toBe(false);
    expect(hit(is("host", "b.test"))).toBe(false);
    expect(hit({ field: "user_agent", op: "contains", values: ["firefox"] })).toBe(false);
  });
});

describe("a rate limit rule", () => {
  const limited = () => rule("rate_limit", [{ field: "path", op: "starts_with", values: ["/api"] }], { rateLimit: { requests: 2, windowSeconds: 60 } });

  it("lets the limit's requests through, refuses the next with the wait, and recovers after the window", () => {
    const p = policy([limited()]);
    const counter = createRateCounter();
    const go = (at: number) => run(p, { path: "/api/x" }, { counter, at });
    expect(go(0)).toEqual({ kind: "pass" });
    expect(go(1000)).toEqual({ kind: "pass" });
    expect(go(2000)).toMatchObject({ kind: "rate_limit", retryAfterSeconds: 58 });
    expect(go(59_999)).toMatchObject({ kind: "rate_limit", retryAfterSeconds: 1 });
    expect(go(60_000)).toEqual({ kind: "pass" });
  });

  it("does not count a request the rule does not match, and counts each address on its own", () => {
    const p = policy([limited()]);
    const counter = createRateCounter();
    for (let i = 0; i < 5; i++) expect(run(p, { path: "/home" }, { counter }).kind).toBe("pass");
    run(p, { path: "/api/a" }, { counter }); run(p, { path: "/api/a" }, { counter });
    expect(run(p, { path: "/api/a" }, { counter }).kind).toBe("rate_limit");
    expect(run(p, { path: "/api/a", clientIp: "198.51.100.9" }, { counter }).kind).toBe("pass");
  });

  it("goes on to the rules below while the visitor is under the limit", () => {
    const p = policy([limited(), rule("deny", [is("path", "/api/secret")])]);
    expect(run(p, { path: "/api/secret" }).kind).toBe("deny");
  });
});
