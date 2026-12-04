// Durations are kept as a histogram on a log scale, so that the figures of two minutes (or of any number of minutes) can be added and a percentile
// read from the sum. Bucket i holds durations up to LOW_MS * RATIO^(i+1) milliseconds: 0.1 ms to about 160 s in 64 steps of 25%, so a percentile is
// right within about 12% (it is reported at the middle of its bucket). A duration past the last bucket counts in the last one.

export const BUCKETS = 64;
const LOW_MS = 0.1;
const RATIO = 1.25;
const LN_RATIO = Math.log(RATIO);

/** A sparse histogram: bucket index to count. This is also what is stored. */
export type Hist = Record<string, number>;

export const bucketOf = (ms: number): number => (ms <= LOW_MS ? 0 : Math.min(BUCKETS - 1, Math.floor(Math.log(ms / LOW_MS) / LN_RATIO)));

/** The middle (geometric) of a bucket, in milliseconds. */
const middleOf = (i: number): number => LOW_MS * RATIO ** (i + 0.5);

export function addTo(h: Hist, ms: number, n = 1): void {
  const k = String(bucketOf(ms));
  h[k] = (h[k] ?? 0) + n;
}

export function mergeInto(into: Hist, from: Hist): void {
  for (const [k, n] of Object.entries(from)) into[k] = (into[k] ?? 0) + n;
}

/** The `p` (0 to 1) percentile of what the histogram holds, in milliseconds to a tenth; null when it holds nothing. */
export function percentile(h: Hist, p: number): number | null {
  const entries = Object.entries(h).map(([k, n]) => [Number(k), n] as const).sort((a, b) => a[0] - b[0]);
  const total = entries.reduce((s, [, n]) => s + n, 0);
  if (total === 0) return null;
  const rank = Math.max(1, Math.ceil(p * total));
  let seen = 0;
  for (const [i, n] of entries) {
    seen += n;
    if (seen >= rank) return Math.round(middleOf(i) * 10) / 10;
  }
  return null;
}
