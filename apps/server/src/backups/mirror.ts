import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { app, deployment, environment, sourceUpload } from "../db/schema.ts";
import { uploadPath } from "../build/upload.ts";
import { keyOf, s3Delete, s3GetBuffer, s3GetToFile, s3Put, type S3Target } from "./s3.ts";

// The two backups that are a folder, not a file (task 6.6), kept as ONE mirror each in `<dataDir>/backups/<kind>/` (Q-22):
//   buckets  the object storage (buckets/backup.ts writes it)
//   sources  the uploaded source of every app that is live from a folder (what a restore rebuilds it from)
// and their off-server copy: `<prefix>/<kind>/<path>` for each file plus `<prefix>/<kind>/.mirror.json`, the list of what is there. A run uploads what the list
// does not have (or has with another size or time), deletes what the folder no longer has, and writes the list last, so a run that stops half way is repeated, not trusted.
// shortcut: one PUT at a time. Fine for the mirror's usual size; when the storage holds many GiB, upload in parallel or use the storage's own replication.

export const MIRROR_KINDS = ["buckets", "sources"] as const;
export const isMirrorKind = (kind: string): boolean => (MIRROR_KINDS as readonly string[]).includes(kind);
export const mirrorDir = (dataDir: string, kind: string): string => join(dataDir, "backups", kind);
const LIST = ".mirror.json";
/** The uploaded sources kept in the backup add up to at most this much; an app whose source would pass it is named in `sources.json` and must be deployed again from its folder. */
export const SOURCES_CAP_BYTES = 1024 ** 3;

type Listing = Record<string, string>; // relative path -> "<size>-<mtime ms>"

async function listing(dir: string): Promise<Listing> {
  const out: Listing = {};
  if (!existsSync(dir)) return out;
  for (const e of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile() || e.name === LIST || e.name.endsWith(".partial")) continue;
    const full = join(e.parentPath, e.name);
    const rel = full.slice(dir.length + 1).replace(/\\/g, "/");
    if (rel.startsWith(".snapshot-")) continue;
    const s = await stat(full);
    out[rel] = `${s.size}-${Math.floor(s.mtimeMs)}`;
  }
  return out;
}

/** The bytes of every file in a mirror's folder. */
export async function folderSize(dir: string): Promise<number> {
  return Object.values(await listing(dir)).reduce((n, sig) => n + Number(sig.split("-")[0]), 0);
}

/** Brings the off-server copy of a mirror up to date. Returns what it did. */
export async function pushMirror(t: S3Target, kind: string, dir: string): Promise<{ uploaded: number; deleted: number; files: number }> {
  const local = await listing(dir);
  const listKey = keyOf(t, `${kind}/${LIST}`);
  const remote = JSON.parse((await s3GetBuffer(t, listKey))?.toString("utf8") ?? "{}") as Listing;
  let uploaded = 0, deleted = 0;
  for (const [rel, sig] of Object.entries(local)) {
    if (remote[rel] === sig) continue;
    const file = join(dir, rel);
    await s3Put(t, keyOf(t, `${kind}/${rel}`), { file, size: (await stat(file)).size });
    uploaded++;
  }
  for (const rel of Object.keys(remote)) if (!(rel in local)) { await s3Delete(t, keyOf(t, `${kind}/${rel}`)); deleted++; }
  await s3Put(t, listKey, { buffer: Buffer.from(JSON.stringify(local)) });
  return { uploaded, deleted, files: Object.keys(local).length };
}

/** Fetches a mirror from the off-server copy into `dir`. Resolves false when the copy has no such mirror. */
export async function pullMirror(t: S3Target, kind: string, dir: string): Promise<boolean> {
  const list = await s3GetBuffer(t, keyOf(t, `${kind}/${LIST}`));
  if (!list) return false;
  for (const rel of Object.keys(JSON.parse(list.toString("utf8")) as Listing)) {
    if (rel.split("/").includes("..") || rel.startsWith("/")) throw new Error(`The copy lists a path outside its folder: ${rel}`);
    const file = join(dir, rel);
    await mkdir(dirname(file), { recursive: true });
    if (!(await s3GetToFile(t, keyOf(t, `${kind}/${rel}`), file))) throw new Error(`The copy lists ${kind}/${rel} but the bucket does not have it.`);
  }
  return true;
}

export interface SourcesManifest {
  items: { appId: string; appSlug: string; uploadId: string; deploymentId: string; sizeBytes: number }[];
  /** Apps live from a folder whose source is not in the backup, and why. */
  skipped: { appId: string; appSlug: string; reason: string }[];
  totalBytes: number;
}

/**
 * Copies the source of each app's live production deployment (when it came from an uploaded folder) into `dir`, and removes what no app needs any more.
 * An app deployed from GitHub has no source here: a restore fetches its commit again. Returns the manifest, which is also written as `sources.json`.
 */
export async function mirrorSources(d: { db: Db; dataDir: string }, dir: string): Promise<SourcesManifest> {
  const rows = await d.db.select({ appId: app.id, appSlug: app.slug, deploymentId: deployment.id, uploadId: deployment.sourceUploadId, size: sourceUpload.sizeBytes })
    .from(deployment)
    .innerJoin(environment, eq(environment.id, deployment.environmentId))
    .innerJoin(app, eq(app.id, deployment.appId))
    .innerJoin(sourceUpload, eq(sourceUpload.id, deployment.sourceUploadId))
    .where(and(eq(deployment.status, "live"), eq(environment.kind, "production")));
  const manifest: SourcesManifest = { items: [], skipped: [], totalBytes: 0 };
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const keep = new Set<string>();
  for (const r of rows) {
    const from = uploadPath(d.dataDir, r.uploadId!);
    const have = await stat(from).then((s) => s.size, () => -1);
    if (have < 0) { manifest.skipped.push({ appId: r.appId, appSlug: r.appSlug, reason: "its source file is no longer on this server" }); continue; }
    if (manifest.totalBytes + have > SOURCES_CAP_BYTES) { manifest.skipped.push({ appId: r.appId, appSlug: r.appSlug, reason: `its source (${have} bytes) would take the backup past ${SOURCES_CAP_BYTES} bytes` }); continue; }
    const name = `${r.uploadId}.tar.gz`;
    keep.add(name);
    const to = join(dir, name);
    if (!existsSync(to) || (await stat(to)).size !== have) await copyFile(from, to);
    manifest.items.push({ appId: r.appId, appSlug: r.appSlug, uploadId: r.uploadId!, deploymentId: r.deploymentId, sizeBytes: have });
    manifest.totalBytes += have;
  }
  for (const f of await readdir(dir)) if (f.endsWith(".tar.gz") && !keep.has(f)) await unlink(join(dir, f));
  await writeFile(join(dir, "sources.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  return manifest;
}
