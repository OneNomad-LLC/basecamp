import { describe, expect, it } from "vitest";
import { bucketOf, compareSemver, definitionIssues, evaluateFlag, murmur3, ruleMatches, type FlagDefinition } from "@onenomad/schema/flags/evaluate";

const flag = (over: Partial<FlagDefinition> = {}): FlagDefinition => ({
  slug: "new-checkout", type: "boolean", variants: [{ name: "on", value: true }, { name: "off", value: false }],
  enabled: true, offVariant: "off", fallthrough: "off", rules: [], rollout: null, ...over,
});

describe("evaluateFlag", () => {
  it("serves the off variant while the flag is off, whatever the rules say", () => {
    const f = flag({ enabled: false, rules: [{ id: "r1", attribute: "plan", operator: "is", values: ["pro"], variant: "on" }], fallthrough: "on" });
    expect(evaluateFlag(f, { plan: "pro" })).toMatchObject({ value: false, variant: "off", reason: "off" });
  });

  it("takes the first rule that matches, in order, and says which", () => {
    const f = flag({
      rules: [
        { id: "first", attribute: "plan", operator: "is", values: ["pro"], variant: "on" },
        { id: "second", attribute: "plan", operator: "one_of", values: ["pro", "team"], variant: "off" },
      ],
    });
    expect(evaluateFlag(f, { plan: "pro" })).toMatchObject({ variant: "on", reason: "rule", ruleId: "first" });
    expect(evaluateFlag(f, { plan: "team" })).toMatchObject({ variant: "off", reason: "rule", ruleId: "second" });
    expect(evaluateFlag(f, { plan: "free" })).toMatchObject({ variant: "off", reason: "fallthrough" });
  });

  it("falls through when the rollout's key is missing from the context", () => {
    const f = flag({ fallthrough: "on", rollout: { by: "userId", split: [{ variant: "on", percent: 0 }, { variant: "off", percent: 100 }] } });
    expect(evaluateFlag(f, {})).toMatchObject({ variant: "on", reason: "fallthrough" });
    expect(evaluateFlag(f, { userId: "u1" })).toMatchObject({ variant: "off", reason: "rollout" });
  });

  it("splits a 30% rollout within 2% over 10,000 keys, and gives a key the same answer every time", () => {
    const f = flag({ rollout: { by: "userId", split: [{ variant: "on", percent: 30 }, { variant: "off", percent: 70 }] } });
    let on = 0;
    for (let i = 0; i < 10_000; i++) {
      const a = evaluateFlag(f, { userId: `user-${i}` });
      if (a.variant === "on") on++;
      expect(evaluateFlag(f, { userId: `user-${i}` })).toEqual(a);
    }
    expect(Math.abs(on / 100 - 30)).toBeLessThan(2);
  });

  it("splits three ways, and a different flag shuffles the same keys", () => {
    const three = (slug: string) => flag({
      slug, type: "string", variants: [{ name: "a", value: "A" }, { name: "b", value: "B" }, { name: "c", value: "C" }], offVariant: "a", fallthrough: "a",
      rollout: { by: "orgId", split: [{ variant: "a", percent: 50 }, { variant: "b", percent: 25 }, { variant: "c", percent: 25 }] },
    });
    const counts: Record<string, number> = { a: 0, b: 0, c: 0 };
    let same = 0;
    for (let i = 0; i < 10_000; i++) {
      const v = evaluateFlag(three("flag-one"), { orgId: i }).variant!;
      counts[v]!++;
      if (evaluateFlag(three("flag-two"), { orgId: i }).variant === v) same++;
    }
    expect(Math.abs(counts.a! / 100 - 50)).toBeLessThan(2);
    expect(Math.abs(counts.b! / 100 - 25)).toBeLessThan(2);
    expect(Math.abs(counts.c! / 100 - 25)).toBeLessThan(2);
    expect(same / 10_000).toBeLessThan(0.5 + 0.05); // two independent 50/25/25 splits agree about 37% of the time
  });

  it("a rule beats the rollout", () => {
    const f = flag({ rules: [{ id: "staff", attribute: "email", operator: "contains", values: ["@example.com"], variant: "on" }], rollout: { by: "userId", split: [{ variant: "off", percent: 100 }] } });
    expect(evaluateFlag(f, { email: "a@example.com", userId: "u" })).toMatchObject({ variant: "on", reason: "rule" });
  });

  it("checks the type: a variant whose value is the wrong type answers with an error and no value", () => {
    const f = flag({ type: "number", variants: [{ name: "one", value: 1 }, { name: "bad", value: "2" }], offVariant: "one", fallthrough: "bad" });
    expect(evaluateFlag(f, {})).toMatchObject({ reason: "error", value: null, variant: null });
    expect(evaluateFlag(flag({ fallthrough: "missing" }), {})).toMatchObject({ reason: "error" });
    expect(evaluateFlag({ ...f, fallthrough: "one" }, {})).toMatchObject({ value: 1, reason: "fallthrough" });
  });

  it("serves json values as they are", () => {
    const f = flag({ type: "json", variants: [{ name: "a", value: { limit: 5, tags: ["x"] } }], offVariant: "a", fallthrough: "a" });
    expect(evaluateFlag(f, {}).value).toEqual({ limit: 5, tags: ["x"] });
  });
});

describe("rule operators", () => {
  const r = (operator: Parameters<typeof ruleMatches>[0]["operator"], ...values: (string | number | boolean)[]) => ({ attribute: "x", operator, values });
  it("compares as text, and a missing attribute only satisfies is_not", () => {
    expect(ruleMatches(r("is", "true"), { x: true })).toBe(true);
    expect(ruleMatches(r("is", 5), { x: "5" })).toBe(true);
    expect(ruleMatches(r("is_not", "a"), { x: "b" })).toBe(true);
    expect(ruleMatches(r("is_not", "a"), {})).toBe(true);
    expect(ruleMatches(r("is", "a"), {})).toBe(false);
    expect(ruleMatches(r("one_of", "a"), { x: null })).toBe(false);
    expect(ruleMatches(r("one_of", "a", "b"), { x: "b" })).toBe(true);
    expect(ruleMatches(r("contains", "ro"), { x: "pro" })).toBe(true);
    expect(ruleMatches(r("starts_with", "pr"), { x: "pro" })).toBe(true);
    expect(ruleMatches(r("starts_with", "ro"), { x: "pro" })).toBe(false);
  });
  it("compares numbers, and a value that is not a number never matches", () => {
    expect(ruleMatches(r("greater_than", 10), { x: 11 })).toBe(true);
    expect(ruleMatches(r("greater_than", 10), { x: "11" })).toBe(true);
    expect(ruleMatches(r("greater_than", 10), { x: 10 })).toBe(false);
    expect(ruleMatches(r("less_than", 10), { x: 9.5 })).toBe(true);
    expect(ruleMatches(r("less_than", 10), { x: "abc" })).toBe(false);
    expect(ruleMatches(r("less_than", 10), { x: "" })).toBe(false);
  });
  it("compares versions the way semver does", () => {
    expect(ruleMatches(r("semver_greater", "1.9.0"), { x: "1.10.0" })).toBe(true);
    expect(ruleMatches(r("semver_less", "2.0.0"), { x: "2.0.0-beta.1" })).toBe(true);
    expect(ruleMatches(r("semver_equal", "1.2.3"), { x: "v1.2.3" })).toBe(true);
    expect(ruleMatches(r("semver_greater", "1.0.0"), { x: "not-a-version" })).toBe(false);
    expect(compareSemver("1.0.0-alpha", "1.0.0-alpha.1")).toBeLessThan(0);
    expect(compareSemver("1.0.0-alpha.2", "1.0.0-alpha.10")).toBeLessThan(0);
    expect(compareSemver("1.0.0-1", "1.0.0-a")).toBeLessThan(0);
  });
});

describe("bucketing", () => {
  it("is murmur3 (known vectors) and lands in 0 to 100", () => {
    expect(murmur3("")).toBe(0);
    expect(murmur3("hello")).toBe(613153351);
    expect(murmur3("The quick brown fox jumps over the lazy dog")).toBe(776992547);
    for (let i = 0; i < 1000; i++) {
      const b = bucketOf("f", `k${i}`);
      expect(b).toBeGreaterThanOrEqual(0);
      expect(b).toBeLessThan(100);
    }
  });
});

describe("definitionIssues", () => {
  it("passes a sound definition and names what is wrong in an unsound one", () => {
    expect(definitionIssues(flag())).toEqual([]);
    const bad = flag({
      variants: [{ name: "on", value: true }, { name: "on", value: "yes" }],
      offVariant: "nope",
      rules: [{ id: "a", attribute: "v", operator: "semver_greater", values: ["x"], variant: "on" }, { id: "a", attribute: "n", operator: "greater_than", values: ["abc"], variant: "gone" }],
      rollout: { by: "userId", split: [{ variant: "on", percent: 60 }, { variant: "on", percent: 30 }] },
    });
    const paths = definitionIssues(bad).map((i) => i.path);
    expect(paths).toEqual(expect.arrayContaining(["variants.1.name", "variants.1.value", "offVariant", "rules.1.id", "rules.0.values", "rules.1.values", "rules.1.variant", "rollout.split"]));
  });
});
