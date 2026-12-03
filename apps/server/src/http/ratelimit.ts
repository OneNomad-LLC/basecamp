import { ApiException, apiError } from "@nomad-deploy/schema/errors";

// A small fixed-window limiter, one per server. In memory: it resets on restart and is per process,
// which is right for one server and sign-in protection. Upgrade when the API runs as several processes.
export interface RateLimitOptions { key: string; max: number; windowMs: number }

export function createRateLimiter(clock: () => Date) {
  const windows = new Map<string, { resetAt: number; count: number }>();
  return (o: RateLimitOptions): void => {
    const now = clock().getTime();
    for (const [k, w] of windows) if (w.resetAt <= now) windows.delete(k);
    const w = windows.get(o.key) ?? { resetAt: now + o.windowMs, count: 0 };
    windows.set(o.key, w);
    if (++w.count > o.max) {
      throw new ApiException(apiError("rate_limited", { retryAfterSeconds: Math.max(1, Math.ceil((w.resetAt - now) / 1000)) }));
    }
  };
}
