import { inArray, lt, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { firewallCount, project } from "../db/schema.ts";
import type { Logger } from "../logger.ts";

// What the firewall did, by minute (task 10.3): counted in memory as requests are decided, written to `firewall_count` every few seconds, kept 7 days. A request that passes with
// nothing deciding it is not counted (that is the app's own traffic, in the request metrics).

export const COUNT_RETENTION_MS = 7 * 24 * 3600_000;
const MINUTE = 60_000;

export interface CountRow { projectId: string; at: number; decidedBy: string; action: string; count: number }

export interface Counts {
  add(projectId: string, decidedBy: string, action: string, now: number): void;
  /** Everything counted since the last take, emptied. */
  take(): CountRow[];
  /** Puts rows back (a write failed), added to what has been counted since. */
  restore(rows: readonly CountRow[]): void;
}

const keyOf = (r: Omit<CountRow, "count">): string => `${r.projectId}\u0000${r.at}\u0000${r.decidedBy}\u0000${r.action}`;

export function createCounts(): Counts {
  let rows = new Map<string, CountRow>();
  const put = (r: CountRow): void => { const k = keyOf(r); const had = rows.get(k); if (had) had.count += r.count; else rows.set(k, { ...r }); };
  return {
    add: (projectId, decidedBy, action, now) => put({ projectId, at: Math.floor(now / MINUTE) * MINUTE, decidedBy, action, count: 1 }),
    take() { const out = [...rows.values()]; rows = new Map(); return out; },
    restore(back) { for (const r of back) put(r); },
  };
}

/** The one counter the gate check writes to and the writer below empties. */
export const firewallCounts = createCounts();

/** Adds the rows to `firewall_count`. A project deleted since is skipped (its counts go with it). */
export async function writeCounts(db: Db, rows: readonly CountRow[]): Promise<void> {
  if (rows.length === 0) return;
  const live = new Set((await db.select({ id: project.id }).from(project).where(inArray(project.id, [...new Set(rows.map((r) => r.projectId))]))).map((p) => p.id));
  const values = rows.filter((r) => live.has(r.projectId)).map((r) => ({ projectId: r.projectId, at: new Date(r.at), decidedBy: r.decidedBy, action: r.action, count: r.count }));
  for (let i = 0; i < values.length; i += 500) {
    await db.insert(firewallCount).values(values.slice(i, i + 500)).onConflictDoUpdate({
      target: [firewallCount.projectId, firewallCount.at, firewallCount.decidedBy, firewallCount.action],
      set: { count: sql`${firewallCount.count} + excluded.count` },
    });
  }
}

/** Deletes counts older than a week. */
export async function pruneCounts(db: Db, now: number): Promise<void> {
  await db.delete(firewallCount).where(lt(firewallCount.at, new Date(now - COUNT_RETENTION_MS)));
}

/** Writes the counts every `everyMs` and prunes about once an hour; `stop` writes what is left. A failed write puts the counts back for the next one. */
export function startFirewallCounts(o: { db: Db; clock: () => Date; log?: Logger; counts?: Counts; everyMs?: number }): { stop(): Promise<void>; flush(): Promise<void> } {
  const counts = o.counts ?? firewallCounts;
  let lastPrune = 0;
  const flush = async (): Promise<void> => {
    const rows = counts.take();
    try {
      await writeCounts(o.db, rows);
      const now = o.clock().getTime();
      if (now - lastPrune > 3600_000) { lastPrune = now; await pruneCounts(o.db, now); }
    } catch (e) {
      counts.restore(rows);
      o.log?.warn({ reason: e instanceof Error ? e.message : String(e) }, "Could not write the firewall's counts; they are kept and tried again.");
    }
  };
  const timer = setInterval(() => void flush(), o.everyMs ?? 15_000);
  timer.unref();
  return { flush, stop: async () => { clearInterval(timer); await flush(); } };
}
