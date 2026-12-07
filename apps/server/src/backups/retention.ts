// Which backups of one target to keep: the newest of each of the last `keepDaily` days that have one, then, from what is left, the newest of each of
// the last `keepWeekly` weeks. The newest backup is always kept. Days and weeks are UTC (Monday starts a week), so the answer does not depend on the
// server's time zone. Pure: the caller passes the target's succeeded backups and removes the rest.

export interface Candidate { id: string; startedAt: Date }

const dayOf = (d: Date): string => d.toISOString().slice(0, 10);
function weekOf(d: Date): string {
  const monday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  return dayOf(monday);
}

export function keepIds(rows: readonly Candidate[], keepDaily: number, keepWeekly: number): Set<string> {
  const newestFirst = [...rows].sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime() || (a.id < b.id ? 1 : -1));
  const keep = new Set<string>();
  if (newestFirst.length === 0) return keep;
  keep.add(newestFirst[0]!.id);
  const days = new Set<string>();
  for (const r of newestFirst) {
    const day = dayOf(r.startedAt);
    if (!days.has(day) && days.size < keepDaily) { days.add(day); keep.add(r.id); }
  }
  const weeks = new Set<string>();
  for (const r of newestFirst) {
    if (keep.has(r.id)) continue;
    const week = weekOf(r.startedAt);
    if (!weeks.has(week) && weeks.size < keepWeekly) { weeks.add(week); keep.add(r.id); }
  }
  return keep;
}
