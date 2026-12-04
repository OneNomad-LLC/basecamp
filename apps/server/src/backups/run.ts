import { chmod, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { and, desc, eq, gt, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { backupDefaults } from "@onenomad/schema/entities/backup";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { decrypt } from "../crypto.ts";
import type { Db } from "../db/client.ts";
import { appEvent, backup, backupSetting, bucket, deployment, environment, project, service } from "../db/schema.ts";
import { serviceNetworkName } from "../docker/services.ts";
import type { Deps } from "../http/deps.ts";
import { enqueue } from "../jobs/queue.ts";
import { logError } from "../logger.ts";
import { readCredentials } from "../services/env.ts";
import { postgresImage } from "../services/postgres.ts";
import { backupGarage } from "../buckets/backup.ts";
import { dumpPlatform, dumpService, parseDatabaseUrl } from "./dump.ts";
import { ENVELOPE_NAME, keyCheck } from "./keyfile.ts";
import { folderSize, isMirrorKind, mirrorDir, mirrorSources, pushMirror } from "./mirror.ts";
import { keepIds } from "./retention.ts";
import { keyOf, s3Put, type S3Target } from "./s3.ts";

// Taking a backup (task 6.4). `queueBackups` makes the `running` rows and a job for each; the job (backup.job.ts) calls `runBackup`: dump to a
// file under the data folder, write a manifest beside it, mark the row, copy both off the server if a target is set, prune what retention no longer keeps.
//
// Files: <dataDir>/backups/<kind>/<id>.dump (pg_dump -Fc -Z zstd:3, mode 600) and <id>.json (what it is, so a fresh server with no rows can use it).
// Off-server: <prefix>/<kind>/<id>.dump and <id>.json.
// The object storage and the uploaded sources are mirrors, not dumps (task 6.6): one folder each, <dataDir>/backups/{buckets,sources}/, updated in place
// (see mirror.ts); off-server <prefix>/{buckets,sources}/ with a list of what is there. The install key is in none of it.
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
  return row ?? { organisationId, ...backupDefaults, lastDay: null, s3Endpoint: null, s3Region: null, s3Bucket: null, s3AccessKeyId: null, s3Secret: null, s3Prefix: "", keyEnvelope: null, updatedAt: new Date(0) };
}

export function s3TargetOf(s: SettingRow, key: Buffer): S3Target | null {
  if (!s.s3Endpoint || !s.s3Bucket || !s.s3AccessKeyId || !s.s3Secret) return null;
  return { endpoint: s.s3Endpoint, region: s.s3Region ?? "us-east-1", bucket: s.s3Bucket, accessKeyId: s.s3AccessKeyId, secretAccessKey: decrypt(s.s3Secret, key), prefix: s.s3Prefix };
}

type ServiceRow = typeof service.$inferSelect;
export interface Target { kind: "platform" | "service" | "buckets" | "sources"; label: string; service?: ServiceRow }

/** The mirrors there is something to put in: the storage when a bucket was ever made (so Garage exists), the sources when an app is live from an uploaded folder. */
async function mirrorTargets(db: Db, organisationId: string): Promise<Target[]> {
  const out: Target[] = [];
  const [b] = await db.select({ id: bucket.id }).from(bucket).where(eq(bucket.organisationId, organisationId)).limit(1);
  if (b) out.push({ kind: "buckets", label: "buckets" });
  const [s] = await db.select({ id: deployment.id }).from(deployment).innerJoin(environment, eq(environment.id, deployment.environmentId))
    .where(and(eq(deployment.organisationId, organisationId), eq(deployment.status, "live"), eq(environment.kind, "production"), isNotNull(deployment.sourceUploadId))).limit(1);
  if (s) out.push({ kind: "sources", label: "sources" });
  return out;
}

/** What `ref` names: nothing (every target: the platform, each running Postgres service, and the storage and sources when there are any), `platform`, `buckets`, `sources`, or `project/service` (or a service id). 404 when it names none. */
export async function resolveTargets(db: Db, organisationId: string, ref?: string): Promise<Target[]> {
  const rows = await db.select({ s: service, projectSlug: project.slug }).from(service).innerJoin(project, eq(project.id, service.projectId))
    .where(and(eq(service.organisationId, organisationId), eq(service.kind, "postgres")));
  const services: Target[] = rows.map((r) => ({ kind: "service", label: `${r.projectSlug}/${r.s.slug}`, service: r.s }));
  if (!ref) return [{ kind: "platform", label: "platform" }, ...services.filter((t) => t.service!.status === "running"), ...await mirrorTargets(db, organisationId)];
  if (ref === "platform") return [{ kind: "platform", label: "platform" }];
  if (ref === "buckets" || ref === "sources") {
    const hit = (await mirrorTargets(db, organisationId)).find((t) => t.label === ref);
    if (hit) return [hit];
    throw new ApiException(apiError("not_found", undefined, { message: `There is nothing to back up as "${ref}".`, hint: ref === "buckets" ? "No bucket has been made on this server." : "No app is live from an uploaded folder." }));
  }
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
  if (isMirrorKind(row.kind)) return runMirror(d, row);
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
    // `keyCheck` and `serverVersion` let a restore refuse a wrong key, or warn about another version, before it changes anything.
    const manifest = { id: row.id, kind: row.kind, target: row.target, ...manifestService, ...(row.kind === "platform" ? { keyCheck: keyCheck(d.key), serverVersion: d.config.version } : {}), sourceVersion: version, startedAt: row.startedAt.toISOString(), finishedAt: finishedAt.toISOString(), sizeBytes: size, file: `${row.id}.dump`, format: "pg_dump custom, zstd:3 (restore with pg_restore --no-owner)" };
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
  const settings = await loadSettings(d.db, row.organisationId);
  const target = s3TargetOf(settings, d.key);
  if (!target) return;
  const file = join(d.config.dataDir, row.localPath);
  const mirror = isMirrorKind(row.kind);
  const remoteKey = keyOf(target, mirror ? `${row.kind}/` : `${row.kind}/${row.id}.dump`);
  try {
    if (mirror) await pushMirror(target, row.kind, file);
    else {
      await s3Put(target, remoteKey, { file, size: row.sizeBytes! });
      await s3Put(target, keyOf(target, `${row.kind}/${row.id}.json`), { file: `${file.slice(0, -".dump".length)}.json`, size: (await stat(`${file.slice(0, -".dump".length)}.json`)).size });
    }
    // The owner's own choice (`camp-admin key offsite enable`): the key under their passphrase, beside the platform's dumps. Never the key itself.
    if (row.kind === "platform" && settings.keyEnvelope) await s3Put(target, keyOf(target, ENVELOPE_NAME), { buffer: Buffer.from(settings.keyEnvelope) });
    await d.db.update(backup).set({ remoteStatus: "uploaded", remoteKey, remoteError: null }).where(eq(backup.id, row.id));
  } catch (e) {
    await d.db.update(backup).set({ remoteStatus: "failed", remoteKey: null, remoteError: message(e) }).where(eq(backup.id, row.id));
    await failEvent(d, row, "upload", message(e));
  }
}

/** Takes a mirror (the storage, or the uploaded sources) up to date in its folder: one mirror, updated in place (Q-22), so there is nothing per day to prune but the rows. */
async function runMirror(d: BackupDeps, row: BackupRow): Promise<void> {
  const rel = `backups/${row.kind}`;
  const dir = mirrorDir(d.config.dataDir, row.kind);
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (row.kind === "buckets") {
      if (!(await backupGarage(dir, d.config.garageSuffix ? { suffix: d.config.garageSuffix } : {}))) throw new Error("There is no storage container to back up.");
    } else await mirrorSources({ db: d.db, dataDir: d.config.dataDir }, dir);
    await d.db.update(backup).set({ status: "succeeded", finishedAt: d.clock(), sizeBytes: await folderSize(dir), localPath: rel }).where(eq(backup.id, row.id));
  } catch (e) {
    await d.db.update(backup).set({ status: "failed", finishedAt: d.clock(), error: message(e) }).where(eq(backup.id, row.id)); // the folder from the last good run stays
    await failEvent(d, row, "dump", message(e)).catch((err: unknown) => d.log && logError(d.log, err, "A failed backup could not be recorded as an event."));
    return;
  }
  await upload(d, row.id).catch((e: unknown) => d.log && logError(d.log, e, "A backup's off-server copy could not be recorded."));
  await pruneBackups(d, row).catch((e: unknown) => d.log && logError(d.log, e, "Old backups could not be pruned."));
}

/** Removes a backup's files and its row. The off-server copy is left to the bucket's own rules. A mirror's folder is the one copy there is: only its row goes. */
export async function removeBackup(d: Pick<BackupDeps, "db" | "config">, row: Pick<BackupRow, "id" | "localPath" | "kind">): Promise<void> {
  if (row.localPath && !isMirrorKind(row.kind)) {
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
  const keep = isMirrorKind(row.kind) ? new Set(good.slice(0, 1).map((r) => r.id)) : keepIds(good, s.keepDaily, s.keepWeekly); // a mirror: only its newest row
  for (const r of good) if (!keep.has(r.id)) await removeBackup(d, r);
  const old = await d.db.select().from(backup).where(and(mine, eq(backup.status, "failed"), lt(backup.startedAt, new Date(d.clock().getTime() - FAILED_KEEP_MS))));
  for (const r of old) await removeBackup(d, r);
}
