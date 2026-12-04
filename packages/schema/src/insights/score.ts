// Speed Insights (task 9.3): how a visitor's page load is rated, from Google's published Core Web Vitals thresholds
// (https://web.dev/articles/vitals). Pure functions: the server uses them for the Real Experience Score, and tests pin them on known values.

export const vitals = ["lcp", "inp", "cls", "fcp", "ttfb"] as const;
export type Vital = (typeof vitals)[number];

/** `good` is the most that still counts as good, `poor` the least that counts as poor; in between "needs improvement". LCP, INP, FCP and TTFB are milliseconds; CLS has no unit. */
export const thresholds: Record<Vital, { good: number; poor: number }> = {
  lcp: { good: 2500, poor: 4000 },
  inp: { good: 200, poor: 500 },
  cls: { good: 0.1, poor: 0.25 },
  fcp: { good: 1800, poor: 3000 },
  ttfb: { good: 800, poor: 1800 },
};

/** How much each vital counts toward the Real Experience Score (they add to 100). The three Core Web Vitals carry 80. */
export const weights: Record<Vital, number> = { lcp: 30, inp: 25, cls: 25, fcp: 10, ttfb: 10 };

export type Rating = "good" | "needs-improvement" | "poor";

export const ratingOf = (vital: Vital, value: number): Rating => {
  const t = thresholds[vital];
  return value <= t.good ? "good" : value <= t.poor ? "needs-improvement" : "poor";
};

/**
 * One vital's score, 0 to 100, continuous so that a small change in the value is a small change in the score:
 * 100 at a value of 0 falling to 90 at the good limit, 90 falling to 50 at the poor limit, 50 falling to 0 at twice the poor limit.
 * So 90 and up is "good", 50 to 90 "needs improvement" and below 50 "poor", the bands Lighthouse draws.
 */
export function vitalScore(vital: Vital, value: number): number {
  const { good, poor } = thresholds[vital];
  const v = Math.max(0, value);
  const s = v <= good ? 100 - (10 * v) / good : v <= poor ? 90 - (40 * (v - good)) / (poor - good) : 50 - (50 * (v - poor)) / poor;
  return Math.max(0, s);
}

export type VitalValues = Partial<Record<Vital, number | null>>;

/**
 * The Real Experience Score: the weighted mean of the vitals' scores, whole number 0 to 100. A vital that has no value (INP is only measured
 * when the visitor interacted) is left out and the weights of the others are scaled to fill its place. Null when no vital has a value.
 */
export function realExperienceScore(p75: VitalValues): number | null {
  let sum = 0;
  let weight = 0;
  for (const v of vitals) {
    const x = p75[v];
    if (x === null || x === undefined || !Number.isFinite(x)) continue;
    sum += weights[v] * vitalScore(v, x);
    weight += weights[v];
  }
  return weight === 0 ? null : Math.round(sum / weight);
}

export const scoreRating = (score: number): Rating => (score >= 90 ? "good" : score >= 50 ? "needs-improvement" : "poor");

/** The 75th percentile by nearest rank (the smallest value with at least 75% of the samples at or below it). Null for no samples. The server's SQL `percentile_disc(0.75)` gives the same. */
export function p75Of(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(0.75 * sorted.length) - 1]!;
}
