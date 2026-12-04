import { createWriteStream, existsSync, statSync } from "node:fs";
import { mkdir, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { entries } from "tar";
import { garageExec, garageState, readFromGarageVolumes, removeGarageObjects, runGarageHelper, writeToGarageVolumes } from "../docker/garage.ts";
import { GarageError } from "./garage-ops.ts";

// Backing up and restoring the object storage (task 6.5), as the spike (docs/spikes/data.md) tested it. Called by the backup job (6.4) and the whole-server restore (6.6).
//
// A backup is ONE MIRROR in `dir`, updated in place, not a new copy per day (bucket data can be large and its blocks never change):
//   <dir>/meta/db.lmdb/data.mdb   the consistent metadata snapshot (`garage meta snapshot`), already named where Garage wants it
//   <dir>/meta/node_key, node_key.pub, cluster_layout, data_layout   the node's identity and layout: without them a restored Garage is a different, empty node
//   <dir>/data/<2 hex>/<2 hex>/<hash>   the blocks, copied only when new, and removed when Garage no longer has them
//   <dir>/MANIFEST.json   when, and which snapshot
// Restoring needs the same `rpc_secret`, which comes from the install key (buckets/garage.ts), so the key file in the backup set is enough.
//
// shortcut: the blocks arrive through Docker's archive call, which streams the whole data folder every run and writes only the new files (rsync would send
// only the new ones). Fine into the hundreds of MiB; when bucket data is in the tens of GB, run rsync in a helper container against a mounted target.

export interface GarageBackupResult {
  /** The name of the metadata snapshot taken (a UTC timestamp). */
  snapshot: string;
  /** Blocks in the mirror now, and how many of them this run copied. */
  blocks: number;
  newBlocks: number;
  /** Bytes written to the mirror by this run. */
  bytesCopied: number;
}

const META_FILES = ["node_key", "node_key.pub", "cluster_layout", "data_layout"];
const isMissing = (e: unknown) => (e as { statusCode?: number }).statusCode === 404;

/** Writes the files of a tar stream under `cwd`. `want` may skip a file (its body is then not read). A path that would leave `cwd` is refused. */
async function extract(stream: Readable, cwd: string, want?: (path: string, entry: { size: number }) => boolean): Promise<void> {
  await mkdir(cwd, { recursive: true });
  const root = resolve(cwd);
  for await (const e of entries(stream)) {
    const where = resolve(root, ...e.path.split("/").filter(Boolean));
    if (where !== root && !where.startsWith(root + sep)) throw new GarageError(`The archive names a path outside its folder: ${e.path}`);
    if (e.type === "Directory") { await mkdir(where, { recursive: true }); continue; }
    if (e.type !== "File" && e.type !== "OldFile" && e.type !== "ContiguousFile") continue;
    if (want && !want(e.path, e)) continue;
    await mkdir(dirname(where), { recursive: true });
    await pipeline(Readable.fromWeb(e.body as never), createWriteStream(where));
  }
}

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const e of await readdir(dir, { recursive: true, withFileTypes: true })) if (e.isFile()) out.push(join(e.parentPath, e.name));
  return out;
}

/** Takes a metadata snapshot and brings the mirror in `dir` up to date. Null when there is no storage container (no bucket was ever made): nothing to back up. */
export async function backupGarage(dir: string, o: { suffix?: string } = {}): Promise<GarageBackupResult | null> {
  const state = await garageState(o.suffix);
  if (!state) return null;
  if (!state.running) throw new GarageError("The storage container is not running, so it cannot be backed up. It is started again when the server starts, or when a bucket is next used.");
  const snap = await garageExec(o.suffix, ["meta", "snapshot"]);
  if (snap.code !== 0) throw new GarageError(`The storage server could not take a metadata snapshot: ${snap.out.slice(-300)}`);
  const snapshot = (await runGarageHelper(o.suffix, "ls -1 /meta/snapshots | sort | tail -n 1")).split("\n").pop()!.trim();
  if (!snapshot) throw new GarageError("The storage server wrote no metadata snapshot.");

  await mkdir(join(dir, "meta", "db.lmdb"), { recursive: true });
  const seen = new Set<string>();
  let newBlocks = 0;
  let bytesCopied = 0;
  await readFromGarageVolumes(o.suffix, async (read) => {
    // The snapshot first: it is the consistent point, and blocks written after it are simply not referenced by it.
    const tmp = join(dir, `.snapshot-${process.pid}`);
    await rm(tmp, { recursive: true, force: true });
    await extract(await read(`/meta/snapshots/${snapshot}/db.lmdb`), tmp);
    const got = join(tmp, "db.lmdb");
    const file = (await stat(got)).isDirectory() ? join(got, "data.mdb") : got;
    await rm(join(dir, "meta", "db.lmdb", "data.mdb"), { force: true });
    await rename(file, join(dir, "meta", "db.lmdb", "data.mdb"));
    await rm(tmp, { recursive: true, force: true });

    for (const f of META_FILES) {
      try { await extract(await read(`/meta/${f}`), join(dir, "meta")); } catch (e) { if (!isMissing(e)) throw e; }
    }
    await extract(await read("/data"), dir, (path, entry) => {
      seen.add(path);
      const here = join(dir, path);
      if (existsSync(here) && statSync(here).size === entry.size) return false; // content-addressed: the same name and size is the same block
      newBlocks++;
      bytesCopied += entry.size;
      return true;
    });
  });
  // The mirror is a mirror: a block Garage no longer has (an object was deleted) goes too.
  for (const f of await filesUnder(join(dir, "data"))) if (!seen.has(relative(dir, f).replace(/\\/g, "/"))) await unlink(f);
  await writeFile(join(dir, "MANIFEST.json"), JSON.stringify({ takenAt: new Date().toISOString(), snapshot }, null, 2));
  return { snapshot, blocks: seen.size, newBlocks, bytesCopied };
}

/**
 * Puts a mirror back: the storage container is removed, both volumes are emptied and filled from `dir`. It does not start Garage: the next
 * `ensureGarage` (the server's start, or the first use of a bucket) does, with the same config, and the buckets, keys and objects are back.
 * Bucket rows in the platform database must be the ones from the same time (the whole-server restore brings both).
 */
export async function restoreGarage(dir: string, o: { suffix?: string } = {}): Promise<void> {
  if (!existsSync(join(dir, "meta", "db.lmdb", "data.mdb")) || !existsSync(join(dir, "meta", "node_key"))) {
    throw new GarageError("This is not a complete storage backup: its metadata snapshot or node key is missing.");
  }
  await mkdir(join(dir, "data"), { recursive: true });
  await removeGarageObjects(o.suffix, { keepVolumes: true });
  await writeToGarageVolumes(o.suffix, dir);
}
