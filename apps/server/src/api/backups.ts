import { stat } from "node:fs/promises";
import { join } from "node:path";
import { and, desc, eq } from "drizzle-orm";
import { restoreNote, type Backup, type BackupSettings } from "@onenomad/schema/entities/backup";
import type { Service } from "@onenomad/schema/entities/service";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { routes } from "@onenomad/schema/routes/registry";
import { recordAudit, routeAuditAction } from "../audit.ts";
import { encrypt } from "../crypto.ts";
import type { Db } from "../db/client.ts";
import { afterCursor, pageOfRows } from "../db/paging.ts";
import { app, backup, backupSetting, serviceAttachment } from "../db/schema.ts";
import { restoreService } from "../backups/dump.ts";
import { loadSettings, queueBackups, removeBackup, resolveTargets, s3TargetOf, type BackupRow, type SettingRow } from "../backups/run.ts";
import { testTarget } from "../backups/s3.ts";
import { serviceNetworkName } from "../docker/services.ts";
import { validationFailed } from "../http/errors.ts";
import type { Ctx, Registrar } from "../http/handle.ts";
import { readCredentials } from "../services/env.ts";
import { postgresImage } from "../services/postgres.ts";
import { needOnConnected, openScope } from "../storage/access.ts";
import { findService } from "./services.ts";

// Backups (task 6.4): all of it is the owner's (the routes are organisation-wide and `routeRoles` says owner), except restoring one database, which a
// project admin may do for a database of their project. The files and the dump itself are in src/backups/.

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);
const toBackup = (r: BackupRow): Backup => ({
  id: r.id as Backup["id"], kind: r.kind, target: r.target, serviceId: r.serviceId as Backup["serviceId"], sourceVersion: r.sourceVersion, trigger: r.trigger, status: r.status,
  startedAt: r.startedAt.toISOString(), finishedAt: iso(r.finishedAt), sizeBytes: r.sizeBytes, location: r.localPath,
  remote: { status: r.remoteStatus, key: r.remoteKey, error: r.remoteError }, error: r.error,
});
const toSettings = (s: SettingRow): BackupSettings => ({
  dailyAt: s.dailyAt, keepDaily: s.keepDaily, keepWeekly: s.keepWeekly, lastDailyOn: s.lastDay,
  offServer: s.s3Endpoint && s.s3Bucket && s.s3AccessKeyId && s.s3Secret
    ? { endpoint: s.s3Endpoint, region: s.s3Region ?? "", bucket: s.s3Bucket, accessKeyId: s.s3AccessKeyId, prefix: s.s3Prefix, secretSet: true }
    : null,
});
const notFound = () => new ApiException(apiError("not_found"));
const sizeText = (n: number | null): string => (n === null ? "unknown size" : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} kB`);

export default (handle: Registrar) => {
  const findBackup = async (db: Db, organisationId: string, id: string): Promise<BackupRow> => {
    const [row] = await db.select().from(backup).where(and(eq(backup.id, id), eq(backup.organisationId, organisationId)));
    if (!row) throw notFound();
    return row;
  };

  handle(routes.backupsList, async (ctx) => {
    const { limit, cursor, kind, service: serviceId, status } = ctx.query;
    const rows = await ctx.deps.db.select().from(backup).where(and(
      eq(backup.organisationId, ctx.principal!.organisationId),
      kind ? eq(backup.kind, kind) : undefined, serviceId ? eq(backup.serviceId, serviceId) : undefined, status ? eq(backup.status, status) : undefined,
      afterCursor(backup.createdAt, backup.id, cursor),
    )).orderBy(desc(backup.createdAt), desc(backup.id)).limit(limit + 1);
    return pageOfRows(rows, limit, toBackup);
  });

  handle(routes.backupsRun, async (ctx) => {
    const { db, clock } = ctx.deps;
    const principal = ctx.principal!;
    const targets = await resolveTargets(db, principal.organisationId, ctx.body.target);
    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would back up ${targets.length === 1 ? targets[0]!.label : `${targets.length} targets`} now.`,
        wouldDo: targets.map((t) => ({ action: "dump database", target: t.label })),
        warnings: ["Redis and Valkey services are not backed up here: their data file lives on the service's volume."],
      });
    }
    const rows = await queueBackups(db, clock, principal.organisationId, targets, "manual");
    await recordAudit(db, { by: principal, action: routeAuditAction.backupsRun!, target: { type: "backup", id: rows[0]?.id ?? "none" }, organisationId: principal.organisationId, ip: ctx.ip, detail: { targets: targets.map((t) => t.label), backups: rows.map((r) => r.id) } });
    return { items: rows.map(toBackup) };
  });

  handle(routes.backupsSettingsGet, async (ctx) => toSettings(await loadSettings(ctx.deps.db, ctx.principal!.organisationId)));

  handle(routes.backupsSettingsUpdate, async (ctx) => {
    const { db, key, clock } = ctx.deps;
    const principal = ctx.principal!;
    const { dailyAt, keepDaily, keepWeekly, offServer } = ctx.body;
    const before = await loadSettings(db, principal.organisationId);
    if (offServer && !offServer.secretAccessKey && !before.s3Secret) {
      throw validationFailed([{ in: "body", path: "offServer.secretAccessKey", message: "The secret access key is needed the first time an off-server target is saved." }]);
    }
    const target = offServer && { endpoint: offServer.endpoint.replace(/\/+$/, ""), region: offServer.region, bucket: offServer.bucket, accessKeyId: offServer.accessKeyId, prefix: offServer.prefix };
    const clear = { s3Endpoint: null, s3Region: null, s3Bucket: null, s3AccessKeyId: null, s3Secret: null, s3Prefix: "" };
    const set = {
      ...(dailyAt !== undefined && { dailyAt }), ...(keepDaily !== undefined && { keepDaily }), ...(keepWeekly !== undefined && { keepWeekly }),
      ...(offServer === null && clear),
      ...(target && { s3Endpoint: target.endpoint, s3Region: target.region, s3Bucket: target.bucket, s3AccessKeyId: target.accessKeyId, s3Prefix: target.prefix, s3Secret: offServer.secretAccessKey ? encrypt(offServer.secretAccessKey, key) : before.s3Secret }),
    };
    const detail = { dailyAt, keepDaily, keepWeekly, offServer: target === undefined ? undefined : target === null ? null : { endpoint: target.endpoint, region: target.region, bucket: target.bucket, prefix: target.prefix }, rotated: !!offServer?.secretAccessKey }; // (a key named after the secret would be dropped from the audit detail)
    if (ctx.dryRun) {
      return ctx.plan({ summary: "Would change the backup settings.", wouldDo: [{ action: "change backup settings", target: "backups", detail: JSON.parse(JSON.stringify(detail)) as Record<string, never> }], warnings: [] });
    }
    const row = await db.transaction(async (tx) => {
      const [saved] = await tx.insert(backupSetting).values({ organisationId: principal.organisationId, ...set }).onConflictDoUpdate({ target: backupSetting.organisationId, set: { ...set, updatedAt: clock() } }).returning();
      await recordAudit(tx, { by: principal, action: routeAuditAction.backupsSettingsUpdate!, target: { type: "backup_settings", id: principal.organisationId }, organisationId: principal.organisationId, ip: ctx.ip, detail });
      return saved!;
    });
    return toSettings(row);
  });

  handle(routes.backupsTestTarget, async (ctx) => {
    const { db, key } = ctx.deps;
    const principal = ctx.principal!;
    const settings = await loadSettings(db, principal.organisationId);
    const target = s3TargetOf(settings, key);
    if (!target) throw new ApiException(apiError("conflict", { reason: "no_backup_target" }, { message: "No off-server target is saved.", hint: "Save one with `camp backups settings --s3-endpoint ...` first." }));
    if (ctx.dryRun) {
      return ctx.plan({ summary: `Would write a small object to ${target.bucket} at ${target.endpoint} and delete it again.`, wouldDo: [{ action: "write object", target: target.bucket }, { action: "delete object", target: target.bucket }], warnings: [] });
    }
    const error = await testTarget(target);
    await recordAudit(db, { by: principal, action: routeAuditAction.backupsTestTarget!, target: { type: "backup_settings", id: principal.organisationId }, organisationId: principal.organisationId, ip: ctx.ip, detail: { testTarget: true, ok: error === null } });
    return { ok: error === null, error };
  });

  handle(routes.backupsGet, async (ctx) => {
    await ctx.authorize({ organisationId: ctx.principal!.organisationId, projectId: null });
    return toBackup(await findBackup(ctx.deps.db, ctx.principal!.organisationId, ctx.params.backup));
  });

  handle(routes.backupsDelete, async (ctx) => {
    const { db } = ctx.deps;
    const principal = await ctx.authorize({ organisationId: ctx.principal!.organisationId, projectId: null });
    const row = await findBackup(db, principal.organisationId, ctx.params.backup);
    if (row.status === "running") throw new ApiException(apiError("conflict", { reason: "backup_running", status: row.status }, { message: "This backup has not finished.", hint: "Wait until it has succeeded or failed, then delete it." }));
    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would delete the backup of ${row.target} from ${row.startedAt.toISOString()}.`,
        wouldDo: [{ action: "delete file", target: row.localPath ?? row.id }, { action: "delete record", target: row.id }],
        warnings: row.remoteStatus === "uploaded" ? ["The copy in the off-server bucket is not deleted."] : [],
      });
    }
    await removeBackup(ctx.deps, row);
    await recordAudit(db, { by: principal, action: routeAuditAction.backupsDelete!, target: { type: "backup", id: row.id }, organisationId: row.organisationId, ip: ctx.ip, detail: { target: row.target, startedAt: row.startedAt.toISOString() } });
    return { id: row.id as Backup["id"], deleted: true as const };
  });

  // A database belongs to the account (task 8.3): restoring is asked from one of its projects (`servicesRestore`, a project admin) or from the account
  // (`storageServicesRestore`, the owner, or a project admin of a project it is connected to).
  const restoreOne = async (ctx: Ctx<typeof routes.servicesRestore | typeof routes.storageServicesRestore>) => {
    const { db, key, config } = ctx.deps;
    const asker = await openScope(ctx);
    const { principal } = asker;
    const { row: svc, visible } = await findService(ctx, asker);
    if (!asker.proj) await needOnConnected(db, principal, routes.servicesRestore, visible);
    const [row] = await db.select().from(backup).where(and(eq(backup.id, ctx.body.backup), eq(backup.organisationId, principal.organisationId)));
    if (!row) throw notFound();
    const unusable = (message: string, hint: string) => new ApiException(apiError("conflict", { reason: "backup_unusable" }, { message, hint }));
    if (svc.status !== "running") throw new ApiException(apiError("conflict", { reason: "service_busy", status: svc.status }, { message: `The service ${svc.slug} is ${svc.status}, not running.`, hint: "Wait until it is running, then restore." }));
    if (row.status === "running") throw new ApiException(apiError("conflict", { reason: "backup_running", status: row.status }, { message: "That backup has not finished.", hint: "Wait until it has succeeded." }));
    if (row.serviceId !== svc.id) throw unusable(`That backup is not of ${svc.slug}.`, "Pick one of this database's own backups: `camp backups list`.");
    if (row.status !== "succeeded" || !row.localPath) throw unusable("That backup failed, so it holds no data.", "Pick a backup that succeeded.");
    if (Number(row.sourceVersion) > Number(svc.version)) throw unusable(`That backup is from Postgres ${row.sourceVersion}, newer than this database's ${svc.version}, which cannot read it.`, "Restore it into a database of the same or a newer major.");
    const file = join(config.dataDir, row.localPath);
    if (!(await stat(file).then((s) => s.isFile(), () => false))) throw unusable("The backup's file is no longer on the server.", "It may have been deleted by hand. Pick another backup.");
    const where = svc.slug;
    if (ctx.dryRun) {
      const apps = await db.select({ app: app.slug }).from(serviceAttachment).innerJoin(app, eq(app.id, serviceAttachment.appId)).where(eq(serviceAttachment.serviceId, svc.id));
      return ctx.plan({
        summary: `Would restore ${where} from the backup of ${row.startedAt.toISOString()} (${sizeText(row.sizeBytes)}).`,
        wouldDo: [{ action: "replace database contents", target: where, detail: { backup: row.id, from: row.startedAt.toISOString() } }],
        warnings: [restoreNote, "Everything written to the database since that backup is lost, for the tables the dump has.", ...(apps.length ? [`The attached apps (${apps.map((a) => a.app).join(", ")}) keep running and may see errors for a moment.`] : [])],
      });
    }
    const c = readCredentials(svc.credentials, key);
    const started = Date.now();
    try {
      await restoreService({ image: postgresImage(svc.version, svc.extensions), network: serviceNetworkName(svc.id), host: svc.slug, user: c.user!, password: c.password!, database: c.database! }, file);
    } catch (e) {
      throw new ApiException(apiError("internal", { cause: "restore_failed" }, { message: `The restore failed and changed nothing: ${e instanceof Error ? e.message : "unknown error"}`, hint: "Check that the service is running and the backup file is intact, then try again." }));
    }
    await recordAudit(db, { by: principal, action: routeAuditAction.servicesRestore!, target: { type: "service", id: svc.id }, organisationId: principal.organisationId, projectId: asker.proj?.id ?? null, ip: ctx.ip, detail: { name: svc.name, slug: svc.slug, ...(asker.proj && { project: asker.proj.slug }), backup: row.id, backupStartedAt: row.startedAt.toISOString() } });
    return { id: svc.id as Service["id"], backup: row.id as Backup["id"], restored: true as const, durationMs: Date.now() - started, note: restoreNote };
  };
  handle(routes.servicesRestore, restoreOne);
  handle(routes.storageServicesRestore, restoreOne);
};
