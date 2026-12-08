import { describe, expect, it } from "vitest";
import { alertStep, minFreeForBuild, tooFullToBuild } from "./disk.ts";

const GB = 1024 ** 3;

describe("the build guard", () => {
  it("wants 10 GB free, or a tenth of a disk smaller than 100 GB", () => {
    expect(minFreeForBuild(154 * GB)).toBe(10 * GB);
    expect(minFreeForBuild(40 * GB)).toBe(4 * GB);
    expect(tooFullToBuild({ freeBytes: 3 * GB, totalBytes: 154 * GB })).toBe(true);
    expect(tooFullToBuild({ freeBytes: 11 * GB, totalBytes: 154 * GB })).toBe(false);
    expect(tooFullToBuild({ freeBytes: 5 * GB, totalBytes: 40 * GB })).toBe(false);
  });
});

describe("the disk alert", () => {
  it("fires once at 85%, stays quiet until the use has dropped below 80%, then fires again", () => {
    let s = { alerted: false, send: false };
    const feed = (used: number) => { s = alertStep(s.alerted, used); return s.send; };
    expect([0.7, 0.84, 0.85, 0.9, 0.97, 0.82, 0.86].map(feed)).toEqual([false, false, true, false, false, false, false]);
    expect([0.79, 0.84, 0.85].map(feed)).toEqual([false, false, true]);
  });
});
