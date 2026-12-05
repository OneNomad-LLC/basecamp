import { describe, expect, it } from "vitest";
import { blankDraft, conditionsOf, describeConditions, opFor, reordered, usesCountry, valuesOf } from "./firewall-form.ts";

describe("firewall form", () => {
  it("splits the values at commas and new lines", () => {
    expect(valuesOf(" NL, DE\nFR ,, ")).toEqual(["NL", "DE", "FR"]);
  });

  it("builds conditions, and says what is wrong in the schema's words", () => {
    expect(conditionsOf([{ field: "country", op: "is", values: "nl, de" }])).toEqual({ ok: true, conditions: [{ field: "country", op: "is", values: ["nl", "de"] }] });
    expect(conditionsOf([blankDraft()])).toEqual({ ok: false, message: "Condition 1: give at least one value." });
    const bad = conditionsOf([{ field: "path", op: "is", values: "/a" }, { field: "ip", op: "is", values: "nope" }]);
    expect(bad).toEqual({ ok: false, message: "Condition 2: nope is not an IP address or a range such as 203.0.113.0/24." });
  });

  it("keeps an operator the new field takes and swaps one it does not", () => {
    expect(opFor("host", "ends_with")).toBe("ends_with");
    expect(opFor("country", "starts_with")).toBe("is");
  });

  it("describes a rule's conditions", () => {
    expect(describeConditions({ conditions: [] })).toBe("Every request");
    expect(describeConditions({ conditions: [{ field: "path", op: "starts_with", values: ["/api"] }, { field: "method", op: "is", values: ["POST"] }] })).toBe("path starts with /api and method is POST");
    expect(usesCountry([{ conditions: [{ field: "country", op: "is", values: ["NL"] }] }])).toBe(true);
    expect(usesCountry([{ conditions: [] }])).toBe(false);
  });

  it("moves a rule one place or to a position, and refuses a move that goes nowhere", () => {
    expect(reordered(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"]);
    expect(reordered(["a", "b", "c"], 0, 1)).toEqual(["b", "a", "c"]);
    expect(reordered(["a", "b"], 0, 0)).toBeNull();
    expect(reordered(["a", "b"], 0, 2)).toBeNull();
  });
});
