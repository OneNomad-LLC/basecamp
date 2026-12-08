import { ApiException, apiError } from "@onenomad/schema/errors";

// A small fixed-window limiter, one per server. In memory: it resets on restart and is per process,
// which is right for one server and sign-in protection. Upgrade when the API runs as several processes.
const SWEEP_INTERVAL_MS = 1_000;
const MAX_KEYS = 100_000;

export interface RateLimitOptions { key: string; max: number; windowMs: number }

export function createRateLimiter(clock: () => Date, maxKeys = MAX_KEYS) {
  const windows = new Map<string, { resetAt: number; count: number }>();
  let nextSweep = 0;
  const limited = (resetAt: number, now: number) => new ApiException(apiError("rate_limited", { retryAfterSeconds: Math.max(1, Math.ceil((resetAt - now) / 1000)) }));
  const count = (o: RateLimitOptions): void => {
    const now = clock().getTime();
    // Free ended windows at most once a second: walking every key on every call made each request cost the size of the map.
    if (now >= nextSweep) {
      nextSweep = now + SWEEP_INTERVAL_MS;
      for (const [k, w] of windows) if (w.resetAt <= now) windows.delete(k);
    }
    const found = windows.get(o.key);
    const w = found && found.resetAt > now ? found : { resetAt: now + o.windowMs, count: 0 }; // an ended window not yet swept starts over
    if (!windows.has(o.key)) for (const k of windows.keys()) { if (windows.size < maxKeys) break; windows.delete(k); } // a flood of keys: forget the oldest first (a Map keeps insertion order)
    windows.set(o.key, w);
    if (++w.count > o.max) throw limited(w.resetAt, now);
  };
  /** Throws when the key already has `max` counts in its window, and counts nothing: for a limit on failures, which are counted by calling the limiter itself. */
  const peek = (o: RateLimitOptions): void => {
    const now = clock().getTime();
    const w = windows.get(o.key);
    if (w && w.resetAt > now && w.count >= o.max) throw limited(w.resetAt, now);
  };
  /** Gives back one count (for a limit counted before the work, when the work turned out fine). */
  const refund = (key: string): void => {
    const w = windows.get(key);
    if (w && w.count > 0) w.count--;
  };
  return Object.assign(count, { peek, refund });
}
