export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

export const minuteOf = (d: Date): Date => new Date(Math.floor(d.getTime() / MINUTE_MS) * MINUTE_MS);
export const hourOf = (d: Date): Date => new Date(Math.floor(d.getTime() / HOUR_MS) * HOUR_MS);

/**
 * Bytes moved since the previous reading of a running total. A total that went down means the container restarted and counts from zero
 * again, so the reading itself is what moved since then. No previous reading (first time seen): nothing is known, so 0.
 */
export function counterDelta(prev: number | undefined, current: number): number {
  if (prev === undefined) return 0;
  return current >= prev ? current - prev : current;
}

/** Share of all of the host's cores that was busy between two readings of `os.cpus()` times, 0 to 100. */
export function hostCpuPercent(prev: { idle: number; total: number } | undefined, now: { idle: number; total: number }): number {
  const idle = now.idle - (prev?.idle ?? 0);
  const total = now.total - (prev?.total ?? 0);
  return total > 0 ? Math.round(Math.min(100, Math.max(0, (1 - idle / total) * 100)) * 100) / 100 : 0;
}

/** Runs `fn` on every item, at most `limit` at once, in order of the items. A failure becomes `undefined`: one container must not stop the round. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<(R | undefined)[]> {
  const out: (R | undefined)[] = new Array<R | undefined>(items.length).fill(undefined);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      try { out[i] = await fn(items[i]!); } catch { out[i] = undefined; }
    }
  }));
  return out;
}
