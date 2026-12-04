import { describe, expect, it } from "vitest";
import { hostPointSchema, usageLimits, usagePointSchema, usageSeriesSchema } from "@onenomad/schema/entities/usage";
import { routes } from "@onenomad/schema/routes/registry";

// The usage contract (task 7.4).

const T = "2026-12-03T10:00:00.000Z";
const point = { time: T, cpuPercent: 1, cpuPercentMax: 2, memoryBytes: 1, memoryBytesMax: 2, memoryLimitBytes: 3, networkRxBytes: 0, networkTxBytes: 0, blockReadBytes: 0, blockWriteBytes: 0, diskBytes: null };

describe("usage contract", () => {
  it("takes a range of 1h, 24h or 7d, 1h by default, and an optional environment", () => {
    const q = routes.usageApp.query;
    expect(q.parse({})).toEqual({ range: "1h" });
    expect(q.parse({ range: "7d", environment: "all" })).toEqual({ range: "7d", environment: "all" });
    expect(q.safeParse({ range: "30d" }).success).toBe(false);
    expect(q.safeParse({ environment: "" }).success).toBe(false);
    expect(routes.usageHost.query.parse({ range: "24h" })).toEqual({ range: "24h" });
  });

  it("holds the keep times the product promises: minutes for a day, hours for 7 days", () => {
    expect(usageLimits).toEqual({ sampleSeconds: 60, keepMinutesHours: 24, keepHourlyDays: 7 });
  });

  it("describes a point and a series, and refuses negative or fractional bytes", () => {
    expect(usagePointSchema.safeParse(point).success).toBe(true);
    expect(usagePointSchema.safeParse({ ...point, memoryBytes: -1 }).success).toBe(false);
    expect(usagePointSchema.safeParse({ ...point, networkTxBytes: 1.5 }).success).toBe(false);
    expect(usagePointSchema.safeParse({ ...point, time: "yesterday" }).success).toBe(false);
    const empty = { range: "1h", resolution: "minute", from: T, to: T, environment: "all", points: [], latest: null, peak: null };
    expect(usageSeriesSchema.safeParse(empty).success).toBe(true);
    expect(usageSeriesSchema.safeParse({ ...empty, resolution: "second" }).success).toBe(false);
  });

  it("holds the host to a share of all cores, so at most 100", () => {
    const host = { time: T, cpuPercent: 100, memoryUsedBytes: 1, memoryTotalBytes: 2, diskFreeBytes: 1, diskTotalBytes: 2 };
    expect(hostPointSchema.safeParse(host).success).toBe(true);
    expect(hostPointSchema.safeParse({ ...host, cpuPercent: 101 }).success).toBe(false);
  });

  it("lets a viewer read an app's usage, and nothing writes", () => {
    for (const r of [routes.usageApp, routes.usageProject, routes.usageHost]) {
      expect(r.method).toBe("GET");
      expect(r.access.kind).toBe("authenticated");
    }
  });
});
