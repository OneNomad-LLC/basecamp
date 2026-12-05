import { describe, expect, it } from "vitest";
import { serialised } from "./caddy.ts";

// Writes to Caddy's one config document run one at a time, in the order they were asked, and a failed one does not stop those behind it.

describe("serialised", () => {
  it("never runs two jobs at once and keeps their order", async () => {
    const log: string[] = [];
    let active = 0;
    const job = (name: string, ms: number, fail = false) => serialised(async () => {
      active++;
      expect(active).toBe(1);
      log.push(`${name} start`);
      await new Promise((r) => setTimeout(r, ms));
      log.push(`${name} end`);
      active--;
      if (fail) throw new Error(name);
      return name;
    });
    const results = await Promise.allSettled([job("a", 20), job("b", 1, true), job("c", 1)]);
    expect(log).toEqual(["a start", "a end", "b start", "b end", "c start", "c end"]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
  });
});
