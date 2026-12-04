import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { openEnum } from "../open-enum.ts";
import { actorSchema } from "./actor.ts";
import { idSchema, timestamp } from "./common.ts";

/** What the API holds cron jobs to. The smallest step is one minute because a schedule has five fields. */
export const cronLimits = {
  jobsPerApp: 20,
  scheduleMaxLength: 100,
  pathMaxLength: 1000,
  timeoutDefaultSeconds: 60,
  timeoutMaxSeconds: 300,
  /** Runs older than this are removed. */
  keepRunsDays: 30,
} as const;

/** Where a job came from. `vercel.json` jobs are written by a deploy (task 5.5); the API's own are `api`. */
export const cronSources = ["api", "vercel.json"] as const;

/** `running` while a run is in progress; the rest are how it ended. `skipped` and `missed` never called the app. */
export const cronOutcomes = ["running", "succeeded", "failed", "timed_out", "skipped", "missed"] as const;
export type CronOutcome = (typeof cronOutcomes)[number];

export const cronTriggers = ["schedule", "manual"] as const;

/** The environment variable the app finds its secret in; the same name Vercel uses. */
export const CRON_SECRET_ENV = "CRON_SECRET";

/** The sentence every change of the secret carries: it reaches the app with its next deploy. */
export const cronSecretNote = `The app reads the secret from ${CRON_SECRET_ENV}, which reaches it with its next deploy. Until then the running version holds the secret it was deployed with, and the platform keeps sending that one.`;

/** A path on the app: starts with `/`, no host, no spaces. A query string is allowed. */
export const cronPathSchema = z.string()
  .min(1).max(cronLimits.pathMaxLength)
  .refine((p) => p.startsWith("/") && !p.startsWith("//"), "The path starts with a single / and has no host: for example /api/cron/cleanup.")
  .refine((p) => !/[\s\\#]/.test(p) && ![...p].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f), "The path has no spaces, backslashes, # or control characters.")
  .describe("The path the app is called on, with GET: it starts with /. A query string is allowed. Not a full address.");

const scheduleSchema = z.string().trim().min(1).max(cronLimits.scheduleMaxLength)
  .describe("Five fields, `minute hour day-of-month month day-of-week`, for example `*/15 * * * *`. Numbers, ranges, steps, lists, month and day names, and @hourly @daily @weekly @monthly @yearly.");
const timeZoneSchema = z.string().min(1).max(64).describe("An IANA time zone, for example Europe/London. The schedule is read on that zone's clock.");
const timeoutSchema = z.number().int().min(1).max(cronLimits.timeoutMaxSeconds).describe(`How long a call may take, 1 to ${cronLimits.timeoutMaxSeconds} seconds.`);

export const cronRunSchema = z.object({
  id: idSchema(idPrefixes.cronRun),
  jobId: idSchema(idPrefixes.cronJob),
  scheduledFor: timestamp.describe("The time the schedule called for (UTC with milliseconds). For a run now, when it was asked for."),
  startedAt: timestamp,
  finishedAt: timestamp.nullable().describe("When it ended, UTC with milliseconds. Null while the run is in progress."),
  durationMs: z.number().int().nonnegative().nullable(),
  statusCode: z.number().int().nullable().describe("What the app answered; null when it did not (a network error, a timeout, a run that was skipped or missed)."),
  outcome: openEnum(cronOutcomes).describe("`succeeded` (a 2xx answer), `failed` (any other answer, or the app could not be reached), `timed_out`, `skipped` (not called: the previous run was still going, or the app has no live version) or `missed` (the server was not running when it was due; nothing is made up afterwards)."),
  error: z.string().nullable().describe("A short sentence saying why, for every outcome but `succeeded`. Never the app's answer."),
  trigger: openEnum(cronTriggers),
}).meta({ id: "CronRun" });
export type CronRun = z.infer<typeof cronRunSchema>;

export const cronJobSchema = z.object({
  id: idSchema(idPrefixes.cronJob),
  appId: idSchema(idPrefixes.app),
  schedule: z.string(),
  timeZone: z.string(),
  path: z.string(),
  enabled: z.boolean(),
  source: openEnum(cronSources),
  timeoutSeconds: z.number().int(),
  nextRunAt: timestamp.nullable().describe("When it runs next, UTC with milliseconds. Null while the job is disabled."),
  lastRun: cronRunSchema.nullable().describe("The latest run of any kind, or null before the first."),
  createdAt: timestamp,
  updatedAt: timestamp,
  updatedBy: actorSchema.describe("Who changed it last."),
}).meta({ id: "CronJob" });
export type CronJob = z.infer<typeof cronJobSchema>;

export const cronJobListSchema = z.object({ items: z.array(cronJobSchema), limit: z.number().int().describe("The most jobs an app may have.") }).meta({ id: "CronJobList" });

export const createCronJobInputSchema = z.object({
  schedule: scheduleSchema,
  timeZone: timeZoneSchema.default("UTC"),
  path: cronPathSchema,
  enabled: z.boolean().default(true),
  timeoutSeconds: timeoutSchema.default(cronLimits.timeoutDefaultSeconds),
}).meta({ id: "CreateCronJobInput" });
export type CreateCronJobInput = z.input<typeof createCronJobInputSchema>;

export const updateCronJobInputSchema = z.object({
  schedule: scheduleSchema,
  timeZone: timeZoneSchema,
  path: cronPathSchema,
  enabled: z.boolean(),
  timeoutSeconds: timeoutSchema,
}).partial().refine((b) => Object.keys(b).length > 0, "Give at least one field to change.").meta({ id: "UpdateCronJobInput" });
export type UpdateCronJobInput = z.input<typeof updateCronJobInputSchema>;

export const cronJobChangedSchema = cronJobSchema.extend({
  note: z.string().nullable().describe(`Set when the app does not have its ${CRON_SECRET_ENV} yet: the first job of an app makes the secret, and it reaches the app with its next deploy.`),
}).meta({ id: "CronJobChanged" });

export const cronSecretSchema = z.object({
  secret: z.string().describe("The value the app finds in CRON_SECRET and checks the `Authorization: Bearer` header against."),
  overriddenByVariable: z.boolean().describe("True when the app has its own variable named CRON_SECRET for production: that value reaches the app, and the platform sends it."),
  note: z.string(),
}).meta({ id: "CronSecret" });

export type CronSecret = z.infer<typeof cronSecretSchema>;
