import { describe, expect, it } from "vitest";
import { createLogDedupe } from "../src/log-stream.ts";

const l = (at: number, line: string, stream: "stdout" | "stderr" | "system" = "stdout") => ({ timestamp: `2026-01-01T00:00:0${at}.000Z`, stream, line, step: null });

describe("the log dedupe shared by logs --follow and deploy", () => {
  it("drops the replay of the newest second after a reconnect, counting equal lines, and passes new ones", () => {
    const d = createLogDedupe();
    expect([l(1, "a"), l(2, "x"), l(2, "x"), l(2, "y")].map((x) => d.isRepeat(x))).toEqual([false, false, false, false]);
    expect(d.newest).toBe(l(2, "").timestamp);
    d.reopened();
    expect([l(2, "x"), l(2, "x"), l(2, "x"), l(2, "y"), l(3, "z")].map((x) => d.isRepeat(x))).toEqual([true, true, false, true, false]);
  });

  it("starts from lines already printed, tells streams apart, and does not lose its place on an older line", () => {
    const d = createLogDedupe([l(1, "a"), l(2, "x")]);
    d.reopened();
    expect(d.isRepeat(l(2, "x", "stderr"))).toBe(false); // same text on another stream is another line
    expect(d.isRepeat(l(2, "x"))).toBe(true);
    expect(d.isRepeat(l(1, "late"))).toBe(false); // older than the newest: shown, and the newest is kept
    expect(d.newest).toBe(l(2, "").timestamp);
  });
});
