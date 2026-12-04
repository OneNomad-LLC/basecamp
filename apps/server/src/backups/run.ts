import { chmod, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { and, desc, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { backupDefaults } from "@onenomad/schema/entities/backup";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { decrypt } from "../crypto.ts";
import type { Db } from "../db/client.ts";
import { appEvent, backup, backupSetting, project, service } from "../db/schema.ts";
import { serviceNetworkName } from "../docker/services.ts";
import type { Deps } from "../http/deps.ts";
import { enqueue } from "../jobs/queue.ts";
import { logError } from "../logger.ts";
import { readCredentials } from "../services/env.ts";
import { postgresImage } from "../services/postgres.ts";
import { dumpPlatform, dumpService, parseDatabaseUrl } from "./dump.ts";
import { keepIds } from "./retention.ts";
import { keyOf, s3Put, type S3Target } from "./s3.ts";

// Taking a backup (task 6.4). `queueBackups` makes the `running` rows and a job for each; the job (backup.job.ts) calls `runBackup`: dump to a
// file under the data folder, write a manifest beside it, mark the row, copy both off the server if a target is set, prune what retention no longer keeps.
//
// Files: <dataDir>/backups/<kind>/<id>.dump (pg_dump -Fc -Z zstd:3, mode 600) and <id>.json (what it is, so a fresh server with no rows can use it).
// Off-server: <prefix>/<kind>/<id>.dump and <id>.json.
// Redis and Valkey services are not dumped: their append-only file lives on the service's volume (no logical dump is wanted for a cache or a queue).

export const BACKUP_JOB_TYPE = "backup_run";
export const BACKUP_GROUP = "backup";
/** A `running` backup older than this was left by a server that stopped. */
export const STALE_MS = 3 * 3600_000;
const FAILED_KEEP_MS = 7 * 86_400_000;

export type BackupRow = typeof backup.$inferSelect;
export type SettingRow = typeof backupSetting.$inferSelect;
export type BackupDeps = Pick<Deps, "db" | "key" | "clock" | "config" | "log">;

export const relativePath = (kind: string, id: string): string => `backups/${kind}/${id}.dump`;
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 500);

/** The organisation's settings, or the defaults when none were saved yet. */
export async function loadSettings(db: Db, organisationId: string): Promise<SettingRow> {
  const [row] = await db.select().from(backupSetting).where(eq(backupSetting.organisationId, organisationId));
  return row ?? { organisationId, ...backupDefaults, lastDay: null, s3Endpoint: null, s3Region: null, s3Bucket: null, s3AccessKeyId: null, s3Secret: null, s3Prefix: "", updatedAt: new Date(0) };
}

export function s3TargetOf(s: SettingRow, key: Buffer): S3Target | null {
  if (!s.s3Endpoint || !s.s3Bucket || !s.s3AccessKeyId || !s.s3Secret) return null;
  return { endpoint: s.s3Endpoint, region: s.s3Region ?? "us-east-1", bucket: s.s3Bucket, accessKeyId: s.s3AccessKeyId, secretAccessKey: decrypt(s.s3Secret, key), prefix: s.s3Prefix };
}

type ServiceRow = typeof service.$inferSelect;
export interface Target { kind: "platform" | "service"; label: string; service?: ServiceRow }

/** What `ref` names: nothing (every target: the platform and each running Postgres service), `platform`, or `project/service` (or a service id). 404 when it names none. */
export async function resolveTargets(db: Db, organisationId: string, ref?: string): Promise<Target[]> {
  const rows = await db.select({ s: service, projectSlug: project.slug }).from(service).innerJoin(project, eq(project.id, service.projectId))
    .where(and(eq(service.organisationId, organisationId), eq(service.kind, "postgres")));
  const services: Target[] = rows.map((r) => ({ kind: "service", label: `${r.projectSlug}/${r.s.slug}`, service: r.s }));
  if (!ref) return [{ kind: "platform", label: "platform" }, ...services.filter((t) => t.service!.status === "running")];
  if (ref === "platform") return [{ kind: "platform", label: "platform" }];
  const hit = services.find((t) => t.label === ref || t.service!.id === ref);
  if (!hit) throw new ApiException(apiError("not_found", undefined, { message: `There is no backup target "${ref}".`, hint: "Use `platform`, or a Postgres database as `project/database`." }));
  return [hit];
}

/** Makes a `running` row and a job for each target. A target that already has a backup running gets that one back instead of a second. */
export async function queueBackups(db: Db, clock: () => Date, organisationId: string, targets: Target[], trigger: "schedule" | "manual"): Promise<BackupRow[]> {
  const now = clock();
  return db.transaction(async (tx) => {
    const out: BackupRow[] = [];
    for (const t of targets) {
      const [existing] = await tx.select().from(backup).where(and(
        eq(backup.organisationId, organisationId), eq(backup.target, t.label), eq(backup.status, "running"), gt(backup.startedAt, new Date(now.getTime() - STALE_MS)),
      )).limit(1);
      if (existing) { out.push(existing); continue; }
      const [row] = await tx.insert(backup).values({
        id: newId(idPrefixes.backup), organisationId, kind: t.kind, target: t.label, serviceId: t.service?.id ?? null, sourceVersion: t.service?.version ?? null,
        trigger, status: "running", startedAt: now, createdAt: now,
      }).returning();
      await enqueue(tx, { organisationId, type: BACKUP_JOB_TYPE, payload: { backupId: row!.id }, concurrencyGroup: BACKUP_GROUP });
      out.push(row!);
    }
    return out;
  });
}

/** Ends `running` backups a stopped server left behind. */
export async function reapBackups(db: Db, now: Date): Promise<void> {
  await db.update(backup).set({ status: "failed", finishedAt: now, error: "The server stopped before this backup finished." })
    .where(and(eq(backup.status, "running"), lt(backup.startedAt, new Date(now.getTime() - STALE_MS))));
}

/** Something a notification can pick up (task 7.x reads `app_event` rows with `handled_at` null). */
async function failEvent(d: BackupDeps, row: BackupRow, stage: "dump" | "upload", error: string): Promise<void> {
  const [svc] = row.serviceId ? await d.db.select({ projectId: service.projectId }).from(service).where(eq(service.id, row.serviceId)) : [];
  await d.db.insert(appEvent).values({
    id: newId(idPrefixes.event), organisationId: row.organisationId, projectId: svc?.projectId ?? null, type: "backup.failed", subjectId: row.id,
    detail: { backupId: row.id, target: row.target, kind: row.kind, stage, error: error.slice(0, 300), localCopyKept: stage === "upload" }, createdAt: d.clock(),
  });
}

/** Takes one queued backup to its end. Never throws for a failed dump or upload: those are recorded on the row (and as an event). */
export async function runBackup(d: BackupDeps, backupId: string, signal?: AbortSignal): Promise<void> {
  const { db, key, clock } = d;
  const [row] = await db.select().from(backup).where(and(eq(backup.id, backupId), eq(backup.status, "running")));
  if (!row) return;
  const rel = relativePath(row.kind, row.id);
  const file = join(d.config.dataDir, rel);
  const partial = `${file}.partial`;
  try {
    await mkdir(join(d.config.dataDir, "backups", row.kind), { recursive: true, mode: 0o700 });
    let version = row.sourceVersion;
    let manifestService: Record<string, unknown> = {};
    if (row.kind === "platform") {
      if (!d.config.databaseUrl) throw new Error("The server does not know its own database's address (its database setting), so it cannot dump it.");
      const major = (await db.execute<{ v: string }>(sql`select current_setting('server_version_num') as v`)).rows[0]!.v;
      version = String(Math.floor(Number(major) / 10000));
      await dumpPlatform(parseDatabaseUrl(d.config.databaseUrl), partial);
    } else {
      const [svc] = row.serviceId ? await db.select({ s: service, projectSlug: project.slug }).from(service).innerJoin(project, eq(project.id, service.projectId)).where(eq(service.id, row.serviceId)) : [];
      if (!svc) throw new Error("The service no longer exists.");
      const c = readCredentials(svc.s.credentials, key);
      manifestService = { serviceId: svc.s.id, serviceSlug: svc.s.slug, projectSlug: svc.projectSlug, serviceKind: svc.s.kind, database: c.database, user: c.user };
      await dumpService({ image: postgresImage(svc.s.version), network: serviceNetworkName(svc.s.id), host: svc.s.slug, user: c.user!, password: c.password!, database: c.database! }, partial, signal);
    }
    await rename(partial, file);
    await chmod(file, 0o600); // (a no-op on Windows)
    const { size } = await stat(file);
    if (size === 0) throw new Error("The dump came out empty.");
    const finishedAt = clock();
    const manifest = { id: row.id, kind: row.kind, target: row.target, ...manifestService, sourceVersion: version, startedAt: row.startedAt.toISOString(), finishedAt: finishedAt.toISOString(), sizeBytes: size, file: `${row.id}.dump`, format: "pg_dump custom, zstd:3 (restore with pg_restore --no-owner)" };
    await writeFile(`${file.slice(0, -".dump".length)}.json`, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    await db.update(backup).set({ status: "succeeded", finishedAt, sizeBytes: size, localPath: rel, sourceVersion: version }).where(eq(backup.id, row.id));
  } catch (e) {
    await rm(partial, { force: true });
    await rm(file, { force: true });
    await db.update(backup).set({ status: "failed", finishedAt: clock(), error: message(e) }).where(eq(backup.id, row.id));
    await failEvent(d, row, "dump", message(e)).catch((err: unknown) => d.log && logError(d.log, err, "A failed backup could not be recorded as an event."));
    return;
  }
  await upload(d, row.id).catch((e: unknown) => d.log && logError(d.log, e, "A backup's off-server copy could not be recorded."));
  await pruneBackups(d, row).catch((e: unknown) => d.log && logError(d.log, e, "Old backups could not be pruned."));
}

/** Copies a finished backup's file and manifest to the off-server target, if there is one; records the outcome. The local copy stays whatever happens. */
export async function upload(d: BackupDeps, backupId: string): Promise<void> {
  const [row] = await d.db.select().from(backup).where(eq(backup.id, backupId));
  if (!row || row.status !== "succeeded" || !row.localPath) return;
  const target = s3TargetOf(await loadSettings(d.db, row.organisationId), d.key);
  if (!target) return;
  const file = join(d.config.dataDir, row.localPath);
  const remoteKey = keyOf(target, `${row.kind}/${row.id}.dump`);
  try {
    await s3Put(target, remoteKey, { file, size: row.sizeBytes! });
    await s3Put(target, keyOf(target, `${row.kind}/${row.id}.json`), { file: `${file.slice(0, -".dump".length)}.json`, size: (await stat(`${file.slice(0, -".dump".length)}.json`)).size });
    await d.db.update(backup).set({ remoteStatus: "uploaded", remoteKey, remoteError: null }).where(eq(backup.id, row.id));
  } catch (e) {
    await d.db.update(backup).set({ remoteStatus: "failed", remoteKey: null, remoteError: message(e) }).where(eq(backup.id, row.id));
    await failEvent(d, row, "upload", message(e));
  }
}

/** Removes a backup's files and its row. The off-server copy is left to the bucket's own rules. */
export async function removeBackup(d: Pick<BackupDeps, "db" | "config">, row: Pick<BackupRow, "id" | "localPath">): Promise<void> {
  if (row.localPath) {
    const file = join(d.config.dataDir, row.localPath);
    await rm(file, { force: true });
    await rm(`${file.slice(0, -".dump".length)}.json`, { force: true });
  }
  await d.db.delete(backup).where(eq(backup.id, row.id));
}

/** Applies the retention to the target of `row`, and drops failed rows after a week. Never removes the newest succeeded backup. */
export async function pruneBackups(d: BackupDeps, row: Pick<BackupRow, "organisationId" | "serviceId" | "target" | "kind">): Promise<void> {
  const s = await loadSettings(d.db, row.organisationId);
  const mine = and(eq(backup.organisationId, row.organisationId), row.serviceId ? eq(backup.serviceId, row.serviceId) : and(isNull(backup.serviceId), eq(backup.target, row.target)));
  const good = await d.db.select().from(backup).where(and(mine, eq(backup.status, "succeeded"))).orderBy(desc(backup.startedAt));
  const keep = keepIds(good, s.keepDaily, s.keepWeekly);
  for (const r of good) if (!keep.has(r.id)) await removeBackup(d, r);
  const old = await d.db.select().from(backup).where(and(mine, eq(backup.status, "failed"), lt(backup.startedAt, new Date(d.clock().getTime() - FAILED_KEEP_MS))));
  for (const r of old) await removeBackup(d, r);
}
