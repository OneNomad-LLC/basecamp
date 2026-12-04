import { describe, expect, it } from "vitest";
import { keepIds, type Candidate } from "./retention.ts";

const at = (iso: string, id = iso): Candidate => ({ id, startedAt: new Date(iso) });
/** One backup a day at 03:00 UTC, `n` days ending on 2026-12-31. */
const daily = (n: number): Candidate[] => Array.from({ length: n }, (_, i) => at(new Date(Date.UTC(2026, 11, 31 - i, 3)).toISOString()));
const ids = (s: Set<string>) => [...s].sort();

describe("keepIds", () => {
  it("keeps nothing for nothing", () => {
    expect(keepIds([], 7, 4).size).toBe(0);
  });

  it("keeps everything while there are fewer than the daily count", () => {
    const rows = daily(5);
    expect(ids(keepIds(rows, 7, 4))).toEqual(ids(new Set(rows.map((r) => r.id))));
  });

  it("keeps the last 7 days and then the newest of each of the next 4 weeks, and drops the rest", () => {
    const rows = daily(60); // 2 Nov .. 31 Dec
    const keep = keepIds(rows, 7, 4);
    expect(keep.size).toBe(11);
    // the seven newest days
    for (let d = 25; d <= 31; d++) expect(keep.has(`2026-12-${d}T03:00:00.000Z`)).toBe(true);
    // beyond them, the newest left of each week (weeks start on Mondays: 21 Dec, 14 Dec, 7 Dec, 30 Nov)
    expect(rows.filter((r) => keep.has(r.id) && r.startedAt < new Date("2026-12-25T00:00:00Z")).map((r) => r.id).sort()).toEqual([
      "2026-12-06T03:00:00.000Z", "2026-12-13T03:00:00.000Z", "2026-12-20T03:00:00.000Z", "2026-12-24T03:00:00.000Z",
    ]);
  });

  it("keeps the newest backup of a day when there are several, and drops the others", () => {
    const rows = [at("2026-12-04T03:00:00Z", "a"), at("2026-12-04T09:00:00Z", "b"), at("2026-12-04T15:00:00Z", "c")];
    expect(ids(keepIds(rows, 7, 0))).toEqual(["c"]);
    expect(ids(keepIds(rows, 7, 4))).toEqual(["b", "c"]); // the next one down stands for its week

  });

  it("always keeps the newest, even with a daily count of zero days of room", () => {
    const keep = keepIds([at("2026-01-01T00:00:00Z", "old"), at("2026-12-01T00:00:00Z", "new")], 1, 0);
    expect(ids(keep)).toEqual(["new"]);
  });

  it("with no weeklies it is just the days", () => {
    expect(keepIds(daily(30), 3, 0).size).toBe(3);
  });

  it("does not depend on the order it is given", () => {
    const rows = daily(40);
    expect(ids(keepIds([...rows].reverse(), 7, 4))).toEqual(ids(keepIds(rows, 7, 4)));
  });
});
