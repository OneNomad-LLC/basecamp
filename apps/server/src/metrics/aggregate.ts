import { addTo, mergeInto, type Hist } from "./hist.ts";
import { OTHER_ROUTE } from "./parse.ts";

export interface Cell { requests: number; bytes: number; hist: Hist }
/** One row of the minute table (or, with `at` the hour, of the hourly one). */
export interface Row extends Cell { appId: string; environmentId: string; at: number; route: string; statusClass: number }

export const rowKey = (r: Pick<Row, "appId" | "environmentId" | "at" | "route" | "statusClass">): string => `${r.at}\u0000${r.appId}\u0000${r.environmentId}\u0000${r.route}\u0000${r.statusClass}`;

/** Adds the cell to the row `base` names in `map`, making the row when it is not there. */
export function addCell(map: Map<string, Row>, base: Row, c: Cell): void {
  const k = rowKey(base);
  const row = map.get(k);
  if (!row) return void map.set(k, { appId: base.appId, environmentId: base.environmentId, at: base.at, route: base.route, statusClass: base.statusClass, requests: c.requests, bytes: c.bytes, hist: { ...c.hist } });
  row.requests += c.requests;
  row.bytes += c.bytes;
  mergeInto(row.hist, c.hist);
}

/** Past this many distinct routes for one app and environment in one minute, the rest count as `other`: a scanner trying random paths must not fill the table. */
export const MAX_ROUTES_PER_MINUTE = 100;
/** The hourly table keeps this many routes for one app and environment in one hour, the busiest; the rest count as `other`. The minute's limit does not bound an hour: 100 new paths a minute are 6,000 routes in it. */
export const MAX_ROUTES_PER_HOUR = 100;
const MINUTE_MS = 60_000;

/**
 * The minutes that are still being counted, in memory. A minute is handed over (`takeClosed`) once it is over and a few seconds have passed, because a line
 * is written when its request finishes. `safeOffset` is where in the log a restart must read from so that no open minute loses a line.
 */
export class Aggregator {
  private minutes = new Map<number, { firstOffset: number; rows: Map<string, Row>; routes: Map<string, Set<string>> }>();

  add(l: { at: number; appId: string; environmentId: string; route: string; statusClass: number; durationMs: number; bytes: number }, offset: number): void {
    const minute = Math.floor(l.at / MINUTE_MS) * MINUTE_MS;
    let m = this.minutes.get(minute);
    if (!m) { m = { firstOffset: offset, rows: new Map(), routes: new Map() }; this.minutes.set(minute, m); }
    m.firstOffset = Math.min(m.firstOffset, offset);
    const scope = `${l.appId}\u0000${l.environmentId}`;
    let seen = m.routes.get(scope);
    if (!seen) { seen = new Set(); m.routes.set(scope, seen); }
    let route = l.route;
    if (!seen.has(route)) {
      if (seen.size >= MAX_ROUTES_PER_MINUTE) route = OTHER_ROUTE;
      else seen.add(route);
    }
    const hist: Hist = {};
    addTo(hist, l.durationMs);
    addCell(m.rows, { appId: l.appId, environmentId: l.environmentId, at: minute, route, statusClass: l.statusClass, requests: 0, bytes: 0, hist: {} }, { requests: 1, bytes: l.bytes, hist });
  }

  /** The rows of every minute that ended at least `graceMs` before `now`; they are no longer held. */
  takeClosed(now: number, graceMs: number): Row[] {
    const out: Row[] = [];
    for (const [minute, m] of this.minutes) {
      if (minute + MINUTE_MS + graceMs > now) continue;
      out.push(...m.rows.values());
      this.minutes.delete(minute);
    }
    return out;
  }

  /** Every open minute: the log was rotated, and nothing of the old file is read again. A minute split in two this way is added up when it is written. */
  takeAll(): Row[] {
    const out = [...this.minutes.values()].flatMap((m) => [...m.rows.values()]);
    this.minutes.clear();
    return out;
  }

  /** The byte offset to start from after a restart: the first line of the oldest minute still open, else `readTo`. */
  safeOffset(readTo: number): number {
    let o = readTo;
    for (const m of this.minutes.values()) o = Math.min(o, m.firstOffset);
    return o;
  }

  get open(): number { return this.minutes.size; }
}
