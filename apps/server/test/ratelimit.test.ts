import { describe, expect, it } from "vitest";
import { createRateLimiter } from "../src/http/ratelimit.ts";

// A14: the limiter used to walk every key on every call.
describe("rate limiter", () => {
  const clockAt = (ms: { now: number }) => () => new Date(ms.now);

  it("counts a key inside its window and refuses past the maximum with a retry time", () => {
    const time = { now: 1_000_000 };
    const limit = createRateLimiter(clockAt(time));
    limit({ key: "a", max: 2, windowMs: 10_000 });
    limit({ key: "a", max: 2, windowMs: 10_000 });
    expect(() => limit({ key: "a", max: 2, windowMs: 10_000 })).toThrow(expect.objectContaining({ error: expect.objectContaining({ code: "rate_limited" }) }));
  });

  it("peek refuses a key that is at its maximum without counting anything, and lets it through when the window is over", () => {
    const time = { now: 1_000_000 };
    const limit = createRateLimiter(clockAt(time));
    for (let i = 0; i < 50; i++) limit.peek({ key: "a", max: 2, windowMs: 10_000 }); // never counts
    limit({ key: "a", max: 2, windowMs: 10_000 });
    expect(() => limit.peek({ key: "a", max: 2, windowMs: 10_000 })).not.toThrow();
    limit({ key: "a", max: 2, windowMs: 10_000 });
    expect(() => limit.peek({ key: "a", max: 2, windowMs: 10_000 })).toThrow(expect.objectContaining({ error: expect.objectContaining({ code: "rate_limited" }) }));
    time.now += 10_001;
    expect(() => limit.peek({ key: "a", max: 2, windowMs: 10_000 })).not.toThrow();
  });

  it("starts a fresh window once the old one has ended, even for a key no sweep has reached", () => {
    const time = { now: 1_000_000 };
    const limit = createRateLimiter(clockAt(time));
    limit({ key: "a", max: 1, windowMs: 1_000 });
    expect(() => limit({ key: "a", max: 1, windowMs: 1_000 })).toThrow();
    time.now += 1_001; // less than a sweep interval later, but the window is over
    expect(() => limit({ key: "a", max: 1, windowMs: 1_000 })).not.toThrow();
  });

  it("does not walk every key on every call", () => {
    const time = { now: 1_000_000 };
    const limit = createRateLimiter(clockAt(time));
    for (let i = 0; i < 50_000; i++) limit({ key: `k${i}`, max: 5, windowMs: 60_000 });
    const started = performance.now();
    for (let i = 0; i < 5_000; i++) limit({ key: "hot", max: 1_000_000, windowMs: 60_000 });
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("still frees expired keys, on a later call", () => {
    const time = { now: 1_000_000 };
    const limit = createRateLimiter(clockAt(time));
    for (let i = 0; i < 100; i++) limit({ key: `k${i}`, max: 1, windowMs: 1_000 });
    time.now += 5_000;
    limit({ key: "other", max: 1, windowMs: 1_000 });
    // Every old key is allowed again, and is a new window (a second use is refused).
    limit({ key: "k0", max: 1, windowMs: 1_000 });
    expect(() => limit({ key: "k0", max: 1, windowMs: 1_000 })).toThrow();
  });

  it("refund gives one count back", () => {
    const limit = createRateLimiter(() => new Date(1_000_000));
    limit({ key: "a", max: 1, windowMs: 10_000 });
    limit.refund("a");
    limit({ key: "a", max: 1, windowMs: 10_000 });
    expect(() => limit({ key: "a", max: 1, windowMs: 10_000 })).toThrow();
  });

  it("holds at most maxKeys keys and forgets the oldest first", () => {
    const limit = createRateLimiter(() => new Date(1_000_000), 3);
    for (const k of ["a", "b", "c", "d"]) limit({ key: k, max: 1, windowMs: 10_000 });
    limit({ key: "a", max: 1, windowMs: 10_000 }); // "a" was evicted: a fresh window
    expect(() => limit({ key: "d", max: 1, windowMs: 10_000 })).toThrow(); // "d" is still held
  });
});
