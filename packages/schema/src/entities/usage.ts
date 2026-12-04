import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { idSchema, timestamp } from "./common.ts";

/** What usage is held to. Samples are taken every minute; minutes are kept a day, hourly averages a week. */
export const usageLimits = { sampleSeconds: 60, keepMinutesHours: 24, keepHourlyDays: 7 } as const;

export const usageRanges = ["1h", "24h", "7d"] as const;
export const usageRangeSchema = z.enum(usageRanges);
export type UsageRange = z.infer<typeof usageRangeSchema>;

const bytes = z.number().int().min(0);

/** One moment of an app's usage, summed over the containers counted. Network and block IO are the bytes moved in that minute (an hour's point: the average minute of it). */
export const usagePointSchema = z.object({
  time: timestamp.describe("The minute, or the hour, this point is for: a moment in UTC with milliseconds, for example 2026-12-03T10:00:00.000Z."),
  cpuPercent: z.number().min(0).describe("100 is one full core. Over 100 on several cores. An hour's point: the average."),
  cpuPercentMax: z.number().min(0).describe("The highest minute (a minute's point: the same as cpuPercent). Over several containers an hour's is the sum of each one's highest."),
  memoryBytes: bytes.describe("Memory in use, without reclaimable cache. An hour's point: the average."),
  memoryBytesMax: bytes,
  memoryLimitBytes: bytes,
  networkRxBytes: bytes.describe("Received in the minute."),
  networkTxBytes: bytes.describe("Sent in the minute."),
  blockReadBytes: bytes,
  blockWriteBytes: bytes,
  diskBytes: bytes.nullable().describe("The containers' writable layers and the app's Next.js cache volume, measured every 10 minutes; null before the first measurement."),
}).meta({ id: "UsagePoint" });
export type UsagePoint = z.infer<typeof usagePointSchema>;

export const usageSeriesSchema = z.object({
  range: usageRangeSchema,
  resolution: z.enum(["minute", "hour"]),
  from: timestamp,
  to: timestamp,
  environment: z.string().describe("What was counted: an environment id, or `all`. Without an `environment` query, production's."),
  points: z.array(usagePointSchema).describe("Oldest first. A minute or hour with no sample is not there."),
  latest: usagePointSchema.nullable().describe("The newest point, or null when nothing was sampled in the range (the app is not running, or not for a minute yet)."),
  peak: z.object({ cpuPercent: z.number().min(0), memoryBytes: bytes, networkRxBytes: bytes, networkTxBytes: bytes, diskBytes: bytes.nullable() }).nullable()
    .describe("The highest of each value over the range, null with no points."),
}).meta({ id: "UsageSeries" });
export type UsageSeries = z.infer<typeof usageSeriesSchema>;

/** An app's newest production usage, for the project's list. */
export const appUsageSchema = z.object({
  appId: idSchema(idPrefixes.app),
  appSlug: z.string(),
  latest: usagePointSchema.nullable().describe("Null when the app has no running production container sampled in the last few minutes."),
}).meta({ id: "AppUsage" });
export const projectUsageSchema = z.object({ items: z.array(appUsageSchema) }).meta({ id: "ProjectUsage" });

/** The host: all of the server's CPU and memory, and the disk the data directory is on. */
export const hostPointSchema = z.object({
  time: timestamp,
  cpuPercent: z.number().min(0).max(100).describe("Of all the host's cores together."),
  memoryUsedBytes: bytes,
  memoryTotalBytes: bytes,
  diskFreeBytes: bytes.describe("Free where the data directory is."),
  diskTotalBytes: bytes,
}).meta({ id: "HostPoint" });
export const hostUsageSchema = z.object({
  range: usageRangeSchema,
  resolution: z.enum(["minute", "hour"]),
  from: timestamp,
  to: timestamp,
  points: z.array(hostPointSchema),
  latest: hostPointSchema.nullable(),
}).meta({ id: "HostUsage" });
export type HostUsage = z.infer<typeof hostUsageSchema>;
