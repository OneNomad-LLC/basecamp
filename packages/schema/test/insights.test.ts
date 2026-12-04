import { describe, expect, it } from "vitest";
import { insightsReportSchema } from "@onenomad/schema/entities/insights";
import { collectorSource } from "@onenomad/schema/insights/collector";
import { p75Of, ratingOf, realExperienceScore, scoreRating, vitals, vitalScore, weights } from "@onenomad/schema/insights/score";

// Task 9.3: the 75th percentile and the Real Experience Score on values worked out by hand (the formula is in docs/guides/speed-insights.md).

describe("the 75th percentile", () => {
  it("is the nearest rank: the smallest value with 75% of the samples at or below it", () => {
    expect(p75Of([])).toBeNull();
    expect(p75Of([7])).toBe(7);
    expect(p75Of([10, 20, 30, 40])).toBe(30); // rank ceil(0.75 * 4) = 3
    expect(p75Of(Array.from({ length: 10 }, (_, i) => 10 - i))).toBe(8); // ten samples, unsorted: rank 8
    expect(p75Of([1, 1, 1, 1, 1, 1, 1, 100])).toBe(1); // one slow visit in eight does not move it
    expect(p75Of([1, 1, 1, 1, 1, 100, 100, 100])).toBe(100); // three in eight does
  });
});

describe("one vital's score", () => {
  it("is 100 at zero, 90 at the good limit, 50 at the poor limit and 0 at twice the poor limit", () => {
    expect(vitalScore("lcp", 0)).toBe(100);
    expect(vitalScore("lcp", 2500)).toBe(90);
    expect(vitalScore("lcp", 3250)).toBe(70); // half way from 2500 to 4000
    expect(vitalScore("lcp", 4000)).toBe(50);
    expect(vitalScore("lcp", 6000)).toBe(25);
    expect(vitalScore("lcp", 8000)).toBe(0);
    expect(vitalScore("lcp", 30_000)).toBe(0);
    expect(vitalScore("cls", 0.1)).toBeCloseTo(90);
    expect(vitalScore("cls", 0.25)).toBeCloseTo(50);
    expect(vitalScore("inp", 350)).toBeCloseTo(70);
  });

  it("rates a value with Google's limits: at the good limit is still good, past the poor limit is poor", () => {
    expect(ratingOf("lcp", 2500)).toBe("good");
    expect(ratingOf("lcp", 2501)).toBe("needs-improvement");
    expect(ratingOf("lcp", 4000)).toBe("needs-improvement");
    expect(ratingOf("lcp", 4001)).toBe("poor");
    expect(ratingOf("cls", 0.1)).toBe("good");
    expect(ratingOf("cls", 0.26)).toBe("poor");
    expect(ratingOf("inp", 200)).toBe("good");
    expect(ratingOf("ttfb", 1801)).toBe("poor");
    expect(ratingOf("fcp", 1800)).toBe("good");
  });
});

describe("the Real Experience Score", () => {
  it("weights add up to 100", () => {
    expect(vitals.reduce((s, v) => s + weights[v], 0)).toBe(100);
  });

  it("is 90 when every vital is exactly at its good limit, and 50 at every poor limit", () => {
    expect(realExperienceScore({ lcp: 2500, inp: 200, cls: 0.1, fcp: 1800, ttfb: 800 })).toBe(90);
    expect(realExperienceScore({ lcp: 4000, inp: 500, cls: 0.25, fcp: 3000, ttfb: 1800 })).toBe(50);
    expect(realExperienceScore({ lcp: 0, inp: 0, cls: 0, fcp: 0, ttfb: 0 })).toBe(100);
    expect(realExperienceScore({ lcp: 9000, inp: 1200, cls: 1, fcp: 7000, ttfb: 4000 })).toBe(0);
  });

  it("is the weighted mean: LCP half way through needs improvement, the rest perfect, is (30 * 70 + 70 * 100) / 100", () => {
    expect(realExperienceScore({ lcp: 3250, inp: 0, cls: 0, fcp: 0, ttfb: 0 })).toBe(91);
  });

  it("leaves out a vital with no value and scales the others: no INP is (30 * 70 + 45 * 100) / 75", () => {
    expect(realExperienceScore({ lcp: 3250, inp: null, cls: 0, fcp: 0, ttfb: 0 })).toBe(88);
    expect(realExperienceScore({ lcp: 3250, cls: 0, fcp: 0, ttfb: 0 })).toBe(88);
  });

  it("is null with nothing measured", () => {
    expect(realExperienceScore({})).toBeNull();
    expect(realExperienceScore({ lcp: null, inp: null })).toBeNull();
  });

  it("is rated with the bands 90 and 50", () => {
    expect([scoreRating(100), scoreRating(90), scoreRating(89), scoreRating(50), scoreRating(49)]).toEqual(["good", "good", "needs-improvement", "needs-improvement", "poor"]);
  });
});

describe("a report", () => {
  const ok = { route: "/pricing", device: "mobile", lcp: 1800.5, cls: 0.02 };

  it("takes a route, a device and at least one measurement in range", () => {
    expect(insightsReportSchema.safeParse(ok).success).toBe(true);
    expect(insightsReportSchema.safeParse({ route: "/", device: "desktop", inp: 0 }).success).toBe(true);
  });

  it("refuses what is out of bounds, of the wrong kind or missing", () => {
    for (const bad of [
      { ...ok, lcp: -1 }, { ...ok, lcp: 600_001 }, { ...ok, lcp: "1800" }, { ...ok, lcp: Number.NaN }, { ...ok, cls: 101 }, { ...ok, device: "tablet" },
      { ...ok, route: "" }, { ...ok, route: "/" + "a".repeat(200) }, { route: "/", device: "mobile" }, { device: "mobile", lcp: 1 }, "lcp=1", null,
    ]) expect(insightsReportSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
});

describe("the script", () => {
  it("is a few kilobytes, sets no cookie, uses no storage and reads no identifying property", () => {
    expect(collectorSource.length).toBeLessThan(3500);
    for (const forbidden of ["cookie", "localStorage", "sessionStorage", "userAgent", "indexedDB", "eval(", "new Function"]) expect(collectorSource, forbidden).not.toContain(forbidden);
  });

  it("is plain JavaScript that parses, and is one self-calling function", () => {
    expect(() => new Function(collectorSource)).not.toThrow();
    expect(collectorSource.trimStart().startsWith("(function")).toBe(true);
  });
});
