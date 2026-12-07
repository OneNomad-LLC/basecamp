import type { FirewallRateLimit } from "@onenomad/schema/entities/firewall";
import { visitorKey } from "./address.ts";

// The firewall's rate counter (task 10.3, Q-27: in the server's memory, one server). A fixed window per rule and address: the window opens at the first request and
// closes `windowSeconds` later. A request past the limit is refused and does not count, so a visitor who keeps trying gets in as soon as the window is over.
// An IPv6 visitor is counted by its /64 (address.ts), an IPv4 one by its address.
// shortcut: a restart forgets every count, and a visitor can make twice the limit across a window's edge; upgrade to a sliding window or a shared store if either matters.

export interface RateHit {
  allowed: boolean;
  /** Whole seconds until the window is over; only for a refused request. */
  retryAfterSeconds: number;
}

export interface RateCounter {
  /** Counts one request by this address under this rule, at `now` (milliseconds). */
  hit(ruleKey: string, ip: string, limit: FirewallRateLimit, now: number): RateHit;
  /** Drops the counts of every rule not in `keys` (a rule that was changed or deleted starts from nothing). */
  retain(keys: ReadonlySet<string>): void;
  size(): number;
}

interface Window { start: number; end: number; count: number; rule: string }

export function createRateCounter(o: { maxEntries?: number } = {}): RateCounter {
  const max = o.maxEntries ?? 200_000;
  const windows = new Map<string, Window>();

  function make(now: number): void {
    for (const [k, w] of windows) if (w.end <= now) windows.delete(k);
    // Still full: a flood of addresses. Forget the oldest windows (a Map keeps insertion order), which gives those visitors a fresh window rather than failing the gate.
    for (const k of windows.keys()) { if (windows.size < max) break; windows.delete(k); }
  }

  return {
    hit(ruleKey, ip, limit, now) {
      const key = `${ruleKey}\u0000${visitorKey(ip)}`;
      let w = windows.get(key);
      if (!w || w.end <= now) {
        if (!w && windows.size >= max) make(now);
        w = { start: now, end: now + limit.windowSeconds * 1000, count: 0, rule: ruleKey };
        windows.delete(key);
        windows.set(key, w);
      }
      if (w.count >= limit.requests) return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((w.end - now) / 1000)) };
      w.count++;
      return { allowed: true, retryAfterSeconds: 0 };
    },
    retain(keys) {
      for (const [k, w] of windows) if (!keys.has(w.rule)) windows.delete(k);
    },
    size: () => windows.size,
  };
}
