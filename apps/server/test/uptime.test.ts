import { describe, expect, it } from "vitest";
import { uptimeFigures, type Outage } from "../src/metrics/uptime.ts";

// The arithmetic of metricsUptime, without a database. The route, and reading the outages from the monitor's events, are in metrics.test.ts.

const at = (hour: number, minute = 0) => new Date(Date.UTC(2026, 11, 14, hour, minute, 0));
const outage = (start: Date, end: Date | null): Outage => ({ appId: "app_x", start, end, restarted: false });

describe("uptimeFigures", () => {
  it("is 100% with no outage, and when there is no time to measure yet", () => {
    expect(uptimeFigures([], at(0), at(10))).toEqual({ uptime: 1, incidents: 0, downSeconds: 0 });
    expect(uptimeFigures([], at(10), at(10))).toEqual({ uptime: 1, incidents: 0, downSeconds: 0 });
  });

  it("counts a finished outage, and one going on up to now", () => {
    expect(uptimeFigures([outage(at(3), at(4))], at(0), at(10))).toEqual({ uptime: 0.9, incidents: 1, downSeconds: 3600 });
    expect(uptimeFigures([outage(at(3), at(4)), outage(at(9), null)], at(0), at(10))).toEqual({ uptime: 0.8, incidents: 2, downSeconds: 7200 });
  });

  it("counts only the part of an outage after the start of what is measured", () => {
    // 01:49:28 to 15:37:33 is the grvwines outage of 14 Dec 2026; measured from 12:00 only 3h 37m 33s of it counts.
    const long = outage(new Date("2026-12-14T01:49:28.805Z"), new Date("2026-12-14T15:37:33.920Z"));
    expect(uptimeFigures([long], at(0), at(24))).toMatchObject({ incidents: 1, downSeconds: 49685 });
    expect(uptimeFigures([long], at(12), at(24))).toMatchObject({ incidents: 1, downSeconds: 3 * 3600 + 37 * 60 + 34 });
    expect(uptimeFigures([outage(at(0), at(3))], at(2), at(12))).toEqual({ uptime: 0.9, incidents: 1, downSeconds: 3600 });
  });

  it("is 0% when the outage covers everything measured, never less", () => {
    expect(uptimeFigures([outage(at(0), null)], at(2), at(12)).uptime).toBe(0);
    expect(uptimeFigures([outage(at(0), null), outage(at(1), at(5))], at(2), at(12)).uptime).toBe(0);
  });
});
