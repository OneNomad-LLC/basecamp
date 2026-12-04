import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { openEnum } from "../open-enum.ts";
import { idSchema, timestamp } from "./common.ts";

// A backup (F17, F19): one logical dump of the platform's own database, or of one Postgres service. Redis services are not dumped
// (their append-only file lives on the service's volume). The owner reads and changes all of it; a project admin may restore their own database.

/** `platform` and `service` are one dump each. `buckets` (the object storage) and `sources` (the uploaded source of apps live from a folder) are one mirror each, kept in place. */
export const backupKinds = ["platform", "service", "buckets", "sources"] as const;
export const backupStatuses = ["running", "succeeded", "failed"] as const;
export const backupTriggers = ["schedule", "manual"] as const;
/** `none`: no off-server target was set when it ran. `uploaded`: the copy is there. `failed`: the local file is kept and `remote.error` says why. */
export const remoteStatuses = ["none", "uploaded", "failed"] as const;

export const backupDefaults = { dailyAt: "03:00", keepDaily: 7, keepWeekly: 4 } as const;
export const backupLimits = { keepDailyMax: 60, keepWeeklyMax: 52 } as const;

export const backupSchema = z.object({
  id: idSchema(idPrefixes.backup),
  kind: openEnum(backupKinds),
  target: z.string().describe("`platform`, or the service as `project/service`."),
  serviceId: idSchema(idPrefixes.service).nullable().describe("The service; null for the platform's database, and after the service was deleted."),
  sourceVersion: z.string().nullable().describe("The Postgres major the dump came from (a restore needs a server of this major or newer)."),
  trigger: openEnum(backupTriggers),
  status: openEnum(backupStatuses),
  startedAt: timestamp,
  finishedAt: timestamp.nullable(),
  sizeBytes: z.number().int().nullable(),
  location: z.string().nullable().describe("Where the local file is, relative to the server's data folder."),
  remote: z.object({
    status: openEnum(remoteStatuses),
    key: z.string().nullable().describe("The object's key in the off-server bucket."),
    error: z.string().nullable(),
  }),
  error: z.string().nullable().describe("Why the dump failed; null otherwise."),
}).meta({ id: "Backup" });
export type Backup = z.infer<typeof backupSchema>;

export const runBackupInputSchema = z.object({
  target: z.string().trim().min(1).max(200).optional().describe("`platform`, `buckets`, `sources`, or a database as `project/service`. Leave out for all of them."),
}).meta({ id: "RunBackupInput" });
export const backupRunSchema = z.object({ items: z.array(backupSchema) }).meta({ id: "BackupRun", description: "The backups started, `running`. They finish in the background: read one until it is `succeeded` or `failed`." });

export const offServerSchema = z.object({
  endpoint: z.string().describe("The S3-compatible endpoint, for example `https://s3.eu-central-1.amazonaws.com`. Addressed path style."),
  region: z.string(),
  bucket: z.string(),
  accessKeyId: z.string(),
  prefix: z.string().describe("Every object key starts with this, so one bucket can serve several servers. May be empty."),
  secretSet: z.literal(true).describe("The secret key is never shown."),
}).meta({ id: "BackupOffServer" });

export const backupSettingsSchema = z.object({
  dailyAt: z.string().describe("Time of day (server time, `HH:MM`) the daily backup runs."),
  keepDaily: z.number().int().describe("How many daily backups of each target are kept."),
  keepWeekly: z.number().int().describe("How many weekly backups (one per week, older than the dailies) of each target are kept."),
  lastDailyOn: z.string().nullable().describe("The server-time date (`YYYY-MM-DD`) the daily backup last started."),
  offServer: offServerSchema.nullable().describe("The off-server S3 target; null when none is set."),
}).meta({ id: "BackupSettings" });
export type BackupSettings = z.infer<typeof backupSettingsSchema>;

export const offServerInputSchema = z.object({
  endpoint: z.url().refine((u) => /^https?:\/\//.test(u), "Use an http or https address."),
  region: z.string().trim().min(1).max(64),
  bucket: z.string().trim().min(3).max(63),
  accessKeyId: z.string().trim().min(1).max(200),
  secretAccessKey: z.string().min(1).max(500).optional().describe("Write-only. Leave out to keep the one already saved."),
  prefix: z.string().trim().max(200).regex(/^[^/]/, "No leading slash.").or(z.literal("")).default(""),
}).meta({ id: "BackupOffServerInput" });

export const updateBackupSettingsInputSchema = z.object({
  dailyAt: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM, 24 hours.").optional(),
  keepDaily: z.number().int().min(1).max(backupLimits.keepDailyMax).optional(),
  keepWeekly: z.number().int().min(0).max(backupLimits.keepWeeklyMax).optional(),
  offServer: offServerInputSchema.nullable().optional().describe("The off-server target; null removes it. Leave out to keep it as it is."),
}).meta({ id: "UpdateBackupSettingsInput" });

export const backupTargetTestSchema = z.object({
  ok: z.boolean(),
  error: z.string().nullable().describe("What went wrong, when `ok` is false."),
}).meta({ id: "BackupTargetTest", description: "Whether an object could be written to the off-server bucket and deleted again." });

export const restoreBackupInputSchema = z.object({
  backup: idSchema(idPrefixes.backup).describe("The backup to restore, one of this database's own."),
}).meta({ id: "RestoreBackupInput" });
export const restoredSchema = z.object({
  id: idSchema(idPrefixes.service),
  backup: idSchema(idPrefixes.backup),
  restored: z.literal(true),
  durationMs: z.number().int(),
  note: z.string(),
}).meta({ id: "ServiceRestored" });

/** What a restore does and does not touch: said in the dry run, the answer and the guide. */
export const restoreNote = "The dump's tables, data and other objects replace the ones with the same names, in one transaction: if anything fails, nothing changes. Tables the dump does not have stay as they are. Attached apps keep running; a connection that holds a lock the restore needs makes it wait up to 30 seconds, then it fails and nothing changes.";
