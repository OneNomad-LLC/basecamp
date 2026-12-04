import { describe, expect, it } from "vitest";
import { countRuns, isValidTimeZone, nextRun, parseSchedule, scheduleNext, ScheduleError } from "./schedule.ts";

const at = (iso: string) => new Date(iso);
const next = (expr: string, tz: string, after: string) => nextRun(expr, tz, at(after))?.toISOString() ?? null;

describe("parsing", () => {
  it("reads numbers, ranges, steps, lists and stars", () => {
    const s = parseSchedule("0,30 8-10 */10 1,6 1-5");
    expect(s.minutes).toEqual([0, 30]);
    expect(s.hours).toEqual([8, 9, 10]);
    expect([...s.daysOfMonth].sort((a, b) => a - b)).toEqual([1, 11, 21, 31]);
    expect([...s.months].sort((a, b) => a - b)).toEqual([1, 6]);
    expect([...s.daysOfWeek].sort()).toEqual([1, 2, 3, 4, 5]);
    expect(parseSchedule("*/20 * * * *").minutes).toEqual([0, 20, 40]);
    expect(parseSchedule("10-40/15 * * * *").minutes).toEqual([10, 25, 40]);
    expect(parseSchedule("5/20 * * * *").minutes).toEqual([5, 25, 45]);
  });

  it("reads month and day names in any case, and 7 as Sunday", () => {
    const s = parseSchedule("0 0 * JAN,jul-Sep MON-fri");
    expect([...s.months].sort((a, b) => a - b)).toEqual([1, 7, 8, 9]);
    expect([...s.daysOfWeek].sort()).toEqual([1, 2, 3, 4, 5]);
    expect([...parseSchedule("0 0 * * 7").daysOfWeek]).toEqual([0]);
    expect([...parseSchedule("0 0 * * sun").daysOfWeek]).toEqual([0]);
  });

  it("expands the five macros and nothing else", () => {
    expect(parseSchedule("@hourly").minutes).toEqual([0]);
    expect(next("@daily", "UTC", "2026-12-03T10:00:00Z")).toBe("2026-12-04T00:00:00.000Z");
    expect(next("@weekly", "UTC", "2026-12-03T10:00:00Z")).toBe("2026-12-06T00:00:00.000Z"); // a Sunday
    expect(next("@monthly", "UTC", "2026-12-03T10:00:00Z")).toBe("2027-01-01T00:00:00.000Z");
    expect(next("@yearly", "UTC", "2026-12-03T10:00:00Z")).toBe("2027-01-01T00:00:00.000Z");
    expect(() => parseSchedule("@reboot")).toThrow(ScheduleError);
    expect(() => parseSchedule("@every 5m")).toThrow(ScheduleError);
  });

  it.each([
    ["a seconds field", "*/5 * * * * *", /seconds/],
    ["four fields", "* * * *", /five fields/],
    ["an empty schedule", "", /five fields/],
    ["a minute of 60", "60 * * * *", /from 0 to 59/],
    ["an hour of 24", "0 24 * * *", /from 0 to 23/],
    ["a day of month of 0", "0 0 0 * *", /from 1 to 31/],
    ["a month of 13", "0 0 1 13 *", /from 1 to 12/],
    ["a day of week of 8", "0 0 * * 8", /from 0 to 7/],
    ["a zero step", "*/0 * * * *", /step/],
    ["a backwards range", "5-1 * * * *", /backwards/],
    ["a question mark", "0 0 ? * *", /not a valid/],
    ["an L", "0 0 L * *", /not a valid/],
    ["a hash", "0 0 * * 1#2", /not a valid/],
    ["a name that is not one", "0 0 * foo *", /not a valid/],
    ["an empty list item", "1,,2 * * * *", /not a valid/],
  ])("refuses %s", (_what, expr, message) => {
    expect(() => parseSchedule(expr)).toThrow(message);
  });

  it("knows which zones exist", () => {
    expect(isValidTimeZone("UTC")).toBe(true);
    expect(isValidTimeZone("Europe/London")).toBe(true);
    expect(isValidTimeZone("Mars/Olympus")).toBe(false);
    expect(() => nextRun("* * * * *", "Mars/Olympus", new Date())).toThrow(/time zone/);
  });
});

describe("the next run in UTC", () => {
  it("is strictly after the moment given", () => {
    expect(next("*/15 * * * *", "UTC", "2026-12-03T10:07:00Z")).toBe("2026-12-03T10:15:00.000Z");
    expect(next("*/15 * * * *", "UTC", "2026-12-03T10:15:00Z")).toBe("2026-12-03T10:30:00.000Z");
    expect(next("*/15 * * * *", "UTC", "2026-12-03T10:14:59.999Z")).toBe("2026-12-03T10:15:00.000Z");
    expect(next("* * * * *", "UTC", "2026-12-03T10:00:30Z")).toBe("2026-12-03T10:01:00.000Z");
  });

  it("rolls over the hour, the day, the month and the year", () => {
    expect(next("0 0 * * *", "UTC", "2026-12-03T23:59:59Z")).toBe("2026-12-04T00:00:00.000Z");
    expect(next("30 8 * * *", "UTC", "2026-12-31T09:00:00Z")).toBe("2027-01-01T08:30:00.000Z");
    expect(next("0 0 1 1 *", "UTC", "2026-12-31T23:59:59Z")).toBe("2027-01-01T00:00:00.000Z");
  });

  it("goes to the weekdays and skips the weekend", () => {
    // 2026-12-04 is a Friday
    expect(next("0 9 * * 1-5", "UTC", "2026-12-04T09:00:00Z")).toBe("2026-12-07T09:00:00.000Z");
    expect(next("0 9 * * 6,0", "UTC", "2026-12-04T09:00:00Z")).toBe("2026-12-05T09:00:00.000Z");
  });

  it("skips a day of the month the month does not have", () => {
    expect(next("0 0 31 * *", "UTC", "2026-04-01T00:00:00Z")).toBe("2026-05-31T00:00:00.000Z");
    expect(next("0 0 31 * *", "UTC", "2026-01-31T00:00:00Z")).toBe("2026-03-31T00:00:00.000Z");
    expect(next("0 0 30 * *", "UTC", "2026-01-30T00:00:00Z")).toBe("2026-03-30T00:00:00.000Z"); // no 30 February
  });

  it("finds a 29 February, even across a century year that is not a leap year", () => {
    expect(next("0 0 29 2 *", "UTC", "2026-01-01T00:00:00Z")).toBe("2028-02-29T00:00:00.000Z");
    expect(next("0 0 29 2 *", "UTC", "2096-03-01T00:00:00Z")).toBe("2104-02-29T00:00:00.000Z");
  });

  it("returns null for a schedule that can never run", () => {
    expect(nextRun("0 0 31 2 *", "UTC", at("2026-01-01T00:00:00Z"))).toBeNull();
    expect(nextRun("0 0 31 4,6,9,11 *", "UTC", at("2026-01-01T00:00:00Z"))).toBeNull();
  });
});

describe("day of month and day of week", () => {
  // 2026-12-03 is a Thursday.
  it("match on either when both are restricted", () => {
    expect(next("0 0 13 * 5", "UTC", "2026-12-03T00:00:00Z")).toBe("2026-12-04T00:00:00.000Z"); // a Friday, not the 13th
    expect(next("0 0 13 * 5", "UTC", "2026-12-04T00:00:00Z")).toBe("2026-12-11T00:00:00.000Z");
    expect(next("0 0 13 * 5", "UTC", "2026-12-11T00:00:00Z")).toBe("2026-12-13T00:00:00.000Z"); // the 13th, a Sunday
  });

  it("need both to match when one is a star", () => {
    expect(next("0 0 13 * *", "UTC", "2026-12-03T00:00:00Z")).toBe("2026-12-13T00:00:00.000Z");
    expect(next("0 0 * * 5", "UTC", "2026-12-03T00:00:00Z")).toBe("2026-12-04T00:00:00.000Z");
    // `*/2` begins with a star: odd days AND Mondays. 2026-12-07 is a Monday and odd.
    expect(next("0 0 */2 * 1", "UTC", "2026-12-03T00:00:00Z")).toBe("2026-12-07T00:00:00.000Z");
    expect(next("0 0 */2 * 1", "UTC", "2026-12-07T00:00:00Z")).toBe("2026-12-21T00:00:00.000Z"); // the 14th is even
  });
});

describe("other zones", () => {
  it("reads the schedule on the wall clock of the zone", () => {
    expect(next("0 9 * * *", "Asia/Kolkata", "2026-12-03T00:00:00Z")).toBe("2026-12-03T03:30:00.000Z");
    expect(next("0 9 * * *", "America/New_York", "2026-12-03T00:00:00Z")).toBe("2026-12-03T14:00:00.000Z"); // EST, UTC-5
    expect(next("0 9 * * *", "America/New_York", "2026-07-03T00:00:00Z")).toBe("2026-07-03T13:00:00.000Z"); // EDT, UTC-4
    expect(next("0 0 * * *", "Pacific/Auckland", "2026-12-03T00:00:00Z")).toBe("2026-12-03T11:00:00.000Z"); // NZDT, UTC+13
  });

  it("takes the date from the zone, not from UTC", () => {
    // 23:30 on 3 December in New York is already the 4th in UTC.
    expect(next("0 0 4 12 *", "America/New_York", "2026-12-03T23:30:00Z")).toBe("2026-12-04T05:00:00.000Z");
    expect(next("0 8 * * 1", "Asia/Tokyo", "2026-12-06T15:30:00Z")).toBe("2026-12-06T23:00:00.000Z"); // Monday 08:00 in Tokyo is Sunday 23:00 UTC; it is already Monday there at 15:30Z
  });
});

describe("daylight saving: the clock jumps forward", () => {
  // New York, 8 March 2026: 02:00 EST becomes 03:00 EDT, at 07:00Z.
  it("runs a time that does not exist once, when the clock jumps", () => {
    expect(next("30 2 * * *", "America/New_York", "2026-03-07T12:00:00Z")).toBe("2026-03-08T07:00:00.000Z");
    expect(next("30 2 * * *", "America/New_York", "2026-03-08T07:00:00Z")).toBe("2026-03-09T06:30:00.000Z"); // the next day is normal, EDT
  });

  it("does not run it twice when a real time is there too", () => {
    expect(next("*/30 * * * *", "America/New_York", "2026-03-08T06:30:00Z")).toBe("2026-03-08T07:00:00.000Z"); // 02:00 and 02:30 do not exist, 03:00 does
    expect(next("*/30 * * * *", "America/New_York", "2026-03-08T07:00:00Z")).toBe("2026-03-08T07:30:00.000Z");
    expect(next("0 3 * * *", "America/New_York", "2026-03-08T06:59:00Z")).toBe("2026-03-08T07:00:00.000Z");
  });

  it("keeps the times either side of the jump", () => {
    expect(next("0 1 * * *", "America/New_York", "2026-03-07T12:00:00Z")).toBe("2026-03-08T06:00:00.000Z"); // 01:00 EST
    expect(next("0 4 * * *", "America/New_York", "2026-03-07T12:00:00Z")).toBe("2026-03-08T08:00:00.000Z"); // 04:00 EDT
  });

  it("works for London, 29 March 2026: 01:00 GMT becomes 02:00 BST", () => {
    expect(next("30 1 * * *", "Europe/London", "2026-03-28T12:00:00Z")).toBe("2026-03-29T01:00:00.000Z");
    expect(next("30 1 * * *", "Europe/London", "2026-03-29T01:00:00Z")).toBe("2026-03-30T00:30:00.000Z"); // 01:30 BST
    expect(next("0 0 * * *", "Europe/London", "2026-03-28T12:00:00Z")).toBe("2026-03-29T00:00:00.000Z");
    expect(next("0 0 * * *", "Europe/London", "2026-03-29T00:00:00Z")).toBe("2026-03-29T23:00:00.000Z"); // 00:00 BST on the 30th
  });
});

describe("daylight saving: the clock goes back", () => {
  // New York, 1 November 2026: 02:00 EDT becomes 01:00 EST, at 06:00Z. 01:00 to 01:59 happens twice.
  it("runs a repeated time once, the first time", () => {
    expect(next("30 1 * * *", "America/New_York", "2026-11-01T04:00:00Z")).toBe("2026-11-01T05:30:00.000Z"); // 01:30 EDT
    expect(next("30 1 * * *", "America/New_York", "2026-11-01T05:30:00Z")).toBe("2026-11-02T06:30:00.000Z"); // not 06:30Z the same day (01:30 EST)
  });

  it("does not run the repeated hour a second time", () => {
    expect(next("0 * * * *", "America/New_York", "2026-11-01T05:00:00Z")).toBe("2026-11-01T07:00:00.000Z"); // 01:00 EDT, then 02:00 EST
    expect(next("*/20 * * * *", "America/New_York", "2026-11-01T05:40:00Z")).toBe("2026-11-01T07:00:00.000Z");
  });

  it("starts correctly from inside the repeated hour", () => {
    // 01:40 EST, the second time round: the next 01:xx matches were already used, so the next is 02:00 EST.
    expect(next("*/20 * * * *", "America/New_York", "2026-11-01T06:40:00Z")).toBe("2026-11-01T07:00:00.000Z");
  });

  it("works for London, 25 October 2026: 02:00 BST becomes 01:00 GMT", () => {
    expect(next("30 1 * * *", "Europe/London", "2026-10-24T12:00:00Z")).toBe("2026-10-25T00:30:00.000Z"); // 01:30 BST
    expect(next("30 1 * * *", "Europe/London", "2026-10-25T00:30:00Z")).toBe("2026-10-26T01:30:00.000Z"); // 01:30 GMT the next day
    expect(next("0 2 * * *", "Europe/London", "2026-10-24T12:00:00Z")).toBe("2026-10-25T02:00:00.000Z"); // 02:00 GMT
  });
});

describe("helpers", () => {
  it("scheduleNext takes a job's schedule and zone", () => {
    expect(scheduleNext({ schedule: "0 9 * * *", timeZone: "Asia/Kolkata" }, at("2026-12-03T00:00:00Z"))?.toISOString()).toBe("2026-12-03T03:30:00.000Z");
  });

  it("counts the runs in a stretch of time, up to a cap", () => {
    expect(countRuns("*/10 * * * *", "UTC", at("2026-12-03T10:00:00Z"), at("2026-12-03T11:00:00Z"))).toBe(6);
    expect(countRuns("* * * * *", "UTC", at("2026-12-03T10:00:00Z"), at("2026-12-04T10:00:00Z"), 50)).toBe(50);
    expect(countRuns("0 0 * * *", "UTC", at("2026-12-03T10:00:00Z"), at("2026-12-03T11:00:00Z"))).toBe(0);
  });
});
