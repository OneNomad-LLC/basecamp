import { describe, expect, it } from "vitest";
import { lineSplitter } from "./lines.ts";

function collect(max?: number) {
  const lines: string[] = [];
  const s = lineSplitter((l) => lines.push(l), max);
  return { lines, ...s };
}

describe("lineSplitter (B11)", () => {
  it("splits on newlines across chunks and drops a carriage return", () => {
    const c = collect();
    c.write(Buffer.from("one\r\ntw"));
    c.write(Buffer.from("o\nthree"));
    c.flush();
    expect(c.lines).toEqual(["one", "two", "three"]);
  });

  it("hands on a line with no newline in pieces, so it never grows without end", () => {
    const c = collect(1000);
    for (let i = 0; i < 100; i++) c.write(Buffer.alloc(10_000, "x"));
    expect(c.lines.length).toBe(1000);
    expect(c.lines.every((l) => l.length <= 1000)).toBe(true);
    c.flush();
    expect(c.lines.join("").length).toBe(1_000_000);
  });

  it("keeps a multi-byte character that is split between two chunks whole", () => {
    const c = collect();
    const bytes = Buffer.from("é\n日本\n");
    for (const b of bytes) c.write(Buffer.from([b]));
    c.flush();
    expect(c.lines).toEqual(["é", "日本"]);
  });
});
