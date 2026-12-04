import { describe, expect, it } from "vitest";
import { parseDotenv } from "./dotenv.ts";

describe("parseDotenv", () => {
  it("reads KEY=value lines, comments, export, quotes and a trailing comment", () => {
    const r = parseDotenv(["# a comment", "", "A=1", "export B = two", 'C="x\\ny"', "D='lit\\n'", "E=v # note"].join("\n"));
    expect(r.problems).toEqual([]);
    expect(r.variables).toEqual([{ key: "A", value: "1" }, { key: "B", value: "two" }, { key: "C", value: "x\ny" }, { key: "D", value: "lit\\n" }, { key: "E", value: "v" }]);
  });

  it("keeps the last of a repeated name and lists it", () => {
    const r = parseDotenv("A=1\nA=2");
    expect(r.variables).toEqual([{ key: "A", value: "2" }]);
    expect(r.repeated).toEqual(["A"]);
  });

  it("reports a bad line by number, never by its text", () => {
    const r = parseDotenv("A=1\nnot a line with a secret\nB='open");
    expect(r.problems.map((p) => p.line)).toEqual([2, 3]);
    expect(JSON.stringify(r.problems)).not.toContain("secret");
  });
});
