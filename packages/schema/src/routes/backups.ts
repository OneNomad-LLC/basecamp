import { z } from "zod";
import { backupKinds, backupRunSchema, backupSchema, backupSettingsSchema, backupStatuses, backupTargetTestSchema, restoreBackupInputSchema, restoredSchema, runBackupInputSchema, updateBackupSettingsInputSchema } from "../entities/backup.ts";
import { idPrefixes } from "../ids.ts";
import { access, defineRoute, deleted, pageOf, pageQueryShape } from "./define.ts";
import { serviceParams } from "./services.ts";

// Backups belong to the organisation, not to a project: all of these are the owner's, except restoring one database (a project admin may).
const base = "/v1/backups";
const backupParams = z.object({ backup: z.string().min(1).max(100).describe("The backup's id (`bak_...`).") });

export const list = defineRoute({
  operationId: "backupsList",
  method: "GET",
  path: base,
  summary: "List backups, newest first. Owner only. `kind`, `service` (a service id) and `status` narrow it.",
  access: access.scope("deploy"),
  query: z.object({
    ...pageQueryShape,
    kind: z.enum(backupKinds).optional().describe("`platform`, `service`, `buckets` or `sources`."),
    service: z.string().min(1).max(100).optional().describe("A service id (`svc_...`)."),
    status: z.enum(backupStatuses).optional().describe("`running`, `succeeded` or `failed`."),
  }),
  response: pageOf(backupSchema, "BackupPage"),
});

export const run = defineRoute({
  operationId: "backupsRun",
  method: "POST",
  path: `${base}/run`,
  summary: "Back up now: the platform's database and every Postgres service, or one target. Answers 202 with the backups `running`; each finishes in the background and is then copied off the server if a target is set. Owner only.",
  access: access.scope("deploy"),
  body: runBackupInputSchema,
  successStatus: 202,
  response: backupRunSchema,
  errors: ["not_found"],
});

export const settingsGet = defineRoute({
  operationId: "backupsSettingsGet",
  method: "GET",
  path: `${base}/settings`,
  summary: "The backup schedule, how many are kept and the off-server target (never its secret). Owner only.",
  access: access.scope("deploy"),
  response: backupSettingsSchema,
});

export const settingsUpdate = defineRoute({
  operationId: "backupsSettingsUpdate",
  method: "PATCH",
  path: `${base}/settings`,
  summary: "Change the daily time, the retention or the off-server S3 target (its secret key is write-only, encrypted at rest). Owner only.",
  access: access.scope("deploy"),
  body: updateBackupSettingsInputSchema,
  response: backupSettingsSchema,
});

export const testTarget = defineRoute({
  operationId: "backupsTestTarget",
  method: "POST",
  path: `${base}/settings/test-target`,
  summary: "Write a small object to the saved off-server bucket and delete it again. Answers 200 either way: `ok` says which. Owner only.",
  access: access.scope("deploy"),
  response: backupTargetTestSchema,
  errors: ["conflict"],
});

export const get = defineRoute({
  operationId: "backupsGet",
  method: "GET",
  path: `${base}/{backup}`,
  summary: "One backup. Owner only.",
  access: access.scope("deploy"),
  params: backupParams,
  response: backupSchema,
});

export const remove = defineRoute({
  operationId: "backupsDelete",
  method: "DELETE",
  path: `${base}/{backup}`,
  summary: "Delete a backup: its local file and its row. The copy in the off-server bucket is left (the bucket's own rules own it). Owner only, needs the `delete` scope for a token.",
  access: access.scope("delete"),
  params: backupParams,
  response: deleted(idPrefixes.backup, "DeletedBackup"),
  errors: ["conflict"],
});

export const restore = defineRoute({
  operationId: "servicesRestore",
  method: "POST",
  path: "/v1/projects/{project}/services/{service}/restore",
  summary: "Restore one Postgres service from one of its own backups: the dump replaces what it holds, in one transaction. Attached apps keep running. Needs a project admin or the owner, and a token needs the `delete` scope (a restore overwrites data, F3). A dry run says what is replaced.",
  // F3: deleting data needs its own scope; a restore replaces a database's data, so it is gated the same way.
  access: access.scope("delete"),
  params: serviceParams,
  body: restoreBackupInputSchema,
  response: restoredSchema,
  errors: ["conflict", "not_found"],
});
