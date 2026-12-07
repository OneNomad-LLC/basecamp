import { describe, expect, it } from "vitest";
import { evenSplit, moved, parseContext, parseVariantValue, showVariantValue, splitTotal, splitValues } from "./flag-form.ts";

describe("what a person types for a flag", () => {
  it("reads a variant's value by the flag's type", () => {
    expect(parseVariantValue("string", " hi ")).toEqual({ ok: true, value: " hi " });
    expect(parseVariantValue("number", "2.5")).toEqual({ ok: true, value: 2.5 });
    expect(parseVariantValue("number", "").ok).toBe(false);
    expect(parseVariantValue("number", "ten").ok).toBe(false);
    expect(parseVariantValue("json", '{"max":5}')).toEqual({ ok: true, value: { max: 5 } });
    expect(parseVariantValue("json", "{max").ok).toBe(false);
    expect(showVariantValue("a")).toBe("a");
    expect(showVariantValue({ max: 5 })).toBe('{"max":5}');
  });

  it("splits a rule's values on commas", () => {
    expect(splitValues("pro, team ,, ")).toEqual(["pro", "team"]);
    expect(splitValues("")).toEqual([]);
  });

  it("splits a rollout evenly into whole percentages that make 100", () => {
    expect(evenSplit(["on", "off"]).map((s) => s.percent)).toEqual([50, 50]);
    const three = evenSplit(["a", "b", "c"]);
    expect(three.map((s) => s.percent)).toEqual([34, 33, 33]);
    expect(splitTotal(three)).toBe(100);
    expect(splitTotal([{ percent: 33.3 }, { percent: 33.3 }])).toBe(66.6);
  });

  it("moves a rule up or down and stops at the ends", () => {
    expect(moved(["a", "b", "c"], 1, -1)).toEqual(["b", "a", "c"]);
    expect(moved(["a", "b", "c"], 1, 1)).toEqual(["a", "c", "b"]);
    expect(moved(["a", "b"], 0, -1)).toEqual(["a", "b"]);
  });

  it("reads the tester's context", () => {
    expect(parseContext("")).toEqual({ ok: true, context: {} });
    expect(parseContext('{"userId":"u_1","beta":true,"n":3,"x":null}').ok).toBe(true);
    expect(parseContext("[1]").ok).toBe(false);
    expect(parseContext("{oops").ok).toBe(false);
    expect(parseContext('{"nested":{"a":1}}')).toEqual({ ok: false, message: '"nested" must be text, a number, true or false.' });
  });
});
