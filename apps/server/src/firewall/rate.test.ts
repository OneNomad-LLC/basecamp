import { describe, expect, it } from "vitest";
import { createRateCounter } from "./rate.ts";

const limit = { requests: 3, windowSeconds: 10 };

describe("the rate counter", () => {
  it("lets a visitor make the limit's requests in a window and refuses the next, saying how long to wait", () => {
    const c = createRateCounter();
    const t0 = 1_000_000;
    expect([1, 2, 3].map((i) => c.hit("rule-a", "203.0.113.7", limit, t0 + i * 1000).allowed)).toEqual([true, true, true]);
    const over = c.hit("rule-a", "203.0.113.7", limit, t0 + 4000);
    expect(over.allowed).toBe(false);
    // The window began at the first request (t0 + 1000) and ends 10 s later: 7 s left at t0 + 4000, rounded up.
    expect(over.retryAfterSeconds).toBe(7);
  });

  it("recovers when the window is over", () => {
    const c = createRateCounter();
    for (let i = 0; i < 4; i++) c.hit("r", "1.1.1.1", limit, 0);
    expect(c.hit("r", "1.1.1.1", limit, 9_999).allowed).toBe(false);
    expect(c.hit("r", "1.1.1.1", limit, 10_000).allowed).toBe(true);
    expect(c.hit("r", "1.1.1.1", limit, 10_001).allowed).toBe(true);
  });

  it("counts each address and each rule on its own", () => {
    const c = createRateCounter();
    for (let i = 0; i < 3; i++) c.hit("r", "1.1.1.1", limit, 0);
    expect(c.hit("r", "1.1.1.1", limit, 1).allowed).toBe(false);
    expect(c.hit("r", "2.2.2.2", limit, 1).allowed).toBe(true);
    expect(c.hit("other", "1.1.1.1", limit, 1).allowed).toBe(true);
  });

  it("does not count requests it refused against the next window", () => {
    const c = createRateCounter();
    for (let i = 0; i < 50; i++) c.hit("r", "1.1.1.1", limit, 0);
    expect(c.hit("r", "1.1.1.1", limit, 10_000).allowed).toBe(true);
  });

  it("holds a bounded number of visitors: past the cap it forgets the expired, then the oldest", () => {
    const c = createRateCounter({ maxEntries: 100 });
    for (let i = 0; i < 100; i++) c.hit("r", `10.0.0.${i}`, limit, 0);
    expect(c.size()).toBe(100);
    c.hit("r", "9.9.9.9", limit, 20_000); // everything before has expired
    expect(c.size()).toBe(1);
    for (let i = 0; i < 300; i++) c.hit("r", `10.1.${i}.1`, limit, 20_000);
    expect(c.size()).toBeLessThanOrEqual(100);
  });

  it("forgets the counts of a rule that was changed or removed", () => {
    const c = createRateCounter();
    for (let i = 0; i < 3; i++) c.hit("gone", "1.1.1.1", limit, 0);
    c.hit("kept", "1.1.1.1", limit, 0);
    c.retain(new Set(["kept"]));
    expect(c.size()).toBe(1);
  });
});
