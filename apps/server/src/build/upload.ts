import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm, symlink } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { eq } from "drizzle-orm";
import { create, entries } from "tar";
import type { ErrorDetailInput, UploadUnsafeReason } from "@onenomad/schema/error-details";
import { brand } from "@onenomad/schema/brand";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { idPrefixes, isId, newId, type Id } from "@onenomad/schema/ids";
import { routeAuditAction, recordAudit } from "../audit.ts";
import type { Principal } from "../auth/authorize.ts";
import type { Db, DbOrTx } from "../db/client.ts";
import { sourceUpload } from "../db/schema.ts";

// Source upload (F6). The archive is untrusted input: every entry is checked before anything is written,
// and the unpacker writes the files itself (the `tar` package only parses), so no path the archive names
// is ever used as given.
//
// On disk: <dataDir>/uploads/<uploadId>.tar.gz, one file per upload, named by our own id (never the client's
// filename). `source_upload.storage_path` holds the same path relative to the data directory.

/** What an unpack may contain. Defaults: 50,000 entries, 2 GiB unpacked in total, 256 MiB for one file. */
export interface UnpackLimits {
  maxEntries: number;
  maxTotalBytes: number;
  maxFileBytes: number;
}
export const defaultUnpackLimits: UnpackLimits = {
  maxEntries: 50_000,
  maxTotalBytes: 2 * 1024 ** 3,
  maxFileBytes: 256 * 1024 ** 2,
};

/** `reason` is the stable code (clients branch on it); `sentence` says it to a person. */
const unsafe = (reason: UploadUnsafeReason, sentence: string, detail: Omit<ErrorDetailInput<"upload_unsafe">, "reason"> = {}) =>
  new ApiException(apiError("upload_unsafe", { reason, ...detail }, {
    hint: `${sentence}. Pack the folder again with \`${brand.cliCommand} deploy\` and leave out anything that is not plain files and folders.`,
  }));

export const uploadPath = (dataDir: string, uploadId: string): string => {
  if (!isId(uploadId, idPrefixes.sourceUpload)) throw new Error("uploadPath: not an upload id");
  return join(dataDir, "uploads", `${uploadId}.tar.gz`);
};

/** An entry's path as the parts below the destination, or a refusal. `..` is refused even when it would stay inside. */
function safeParts(raw: string): string[] {
  if (raw.includes("\0")) throw unsafe("bad_name", "An entry name contains a NUL byte", { path: raw });
  if (raw.includes("\\")) throw unsafe("backslash", "An entry path contains a backslash", { path: raw });
  if (raw.startsWith("/") || /^[a-zA-Z]:/.test(raw)) throw unsafe("absolute_path", "An entry path is absolute", { path: raw });
  const parts = raw.split("/").filter((p) => p !== "" && p !== ".");
  if (parts.includes("..")) throw unsafe("parent_path", "An entry path escapes the folder with '..'", { path: raw });
  return parts;
}

/**
 * Walks the archive, refusing anything unsafe. With `destDir` it also writes the files there. Returns the counts.
 *
 * Links: hard links are refused outright. A symbolic link is kept only when its target is relative and has no
 * `..` part, so it can only point further down the tree. With no link ever pointing upward, a path can never
 * leave the destination by following links, whatever order the entries come in.
 *
 * `strip` drops that many leading folders from every path, like `tar --strip-components`: 1 for a GitHub archive, whose files all sit in one top folder.
 * An entry that is not below those folders (anything but the folders themselves) is refused.
 */
async function walk(archive: string, destDir: string | null, limits: UnpackLimits, strip = 0): Promise<{ fileCount: number; totalBytes: number }> {
  let count = 0, files = 0, total = 0;
  try {
    for await (const e of entries(createReadStream(archive))) {
      if (++count > limits.maxEntries) throw unsafe("too_many_entries", `The archive has more than ${limits.maxEntries} entries`, { maxEntries: limits.maxEntries });
      // `tar` turns `\` into `/` on Windows hosts, so look at the header's own text too: same verdict on every OS.
      if (e.header.path?.includes("\\")) throw unsafe("backslash", "An entry path contains a backslash", { path: e.header.path });
      let parts = safeParts(e.path);
      if (strip > 0) {
        if (parts.length <= strip) {
          if (e.type === "Directory") continue;
          throw unsafe("bad_name", "An entry is not inside the archive's top folder", { path: e.path });
        }
        parts = parts.slice(strip);
      }
      const where = destDir && resolve(destDir, ...parts);
      if (where && !(where === resolve(destDir) || where.startsWith(resolve(destDir) + sep))) throw unsafe("escapes_folder", "An entry path escapes the folder", { path: e.path });

      switch (e.type) {
        case "Directory":
          if (where) await mkdir(where, { recursive: true });
          break;
        case "File": case "OldFile": case "ContiguousFile": {
          if (!parts.length) throw unsafe("bad_name", "A file has no name", { path: e.path });
          if (e.size > limits.maxFileBytes) throw unsafe("file_too_large", `A file is larger than ${limits.maxFileBytes} bytes`, { path: e.path, maxFileBytes: limits.maxFileBytes });
          total += e.size;
          if (total > limits.maxTotalBytes) throw unsafe("unpacked_too_large", `The archive unpacks to more than ${limits.maxTotalBytes} bytes`, { maxTotalBytes: limits.maxTotalBytes });
          files++;
          if (where) {
            await mkdir(dirname(where), { recursive: true });
            // Only the execute bit survives: no owner, no setuid, no setgid. 'wx' refuses to write over or through anything that exists.
            const mode = (e.mode ?? 0) & 0o111 ? 0o755 : 0o644;
            await pipeline(Readable.fromWeb(e.body as never), createWriteStream(where, { flags: "wx", mode }));
          }
          break;
        }
        case "SymbolicLink": {
          const target = e.linkpath ?? "";
          if (!parts.length) throw unsafe("bad_name", "A link has no name", { path: e.path });
          if (!target || target.includes("\\") || target.includes("\0") || target.startsWith("/") || /^[a-zA-Z]:/.test(target) || target.split("/").includes("..")) {
            throw unsafe("link_outside", "A symbolic link points outside the folder or upward (only relative links without '..' are allowed)", { path: e.path, target });
          }
          files++;
          if (where) {
            await mkdir(dirname(where), { recursive: true });
            await symlink(target, where);
          }
          break;
        }
        case "Link":
          throw unsafe("hard_link", "The archive contains a hard link (hard links are not allowed)", { path: e.path });
        default:
          throw unsafe("special_entry", `The archive contains a special entry (${e.type}), such as a device file or FIFO`, { path: e.path });
      }
    }
  } catch (err) {
    if (err instanceof ApiException) throw err;
    const code = (err as NodeJS.ErrnoException).code ?? "";
    if (code === "EEXIST") throw unsafe("duplicate_path", "The archive lists the same path twice");
    // An operating-system error (a full disk, no permission, too many open files) is ours, not the archive's: parse and
    // gzip errors carry no such code ("Z_..." and "TAR_..." are the parsers' own).
    if (/^E[A-Z0-9]+$/.test(code)) {
      throw new ApiException(apiError("internal", { cause: code }, {
        message: `The server could not unpack the upload (${code}).`,
        hint: "Check the server's disk space and the permissions of its data folder, then deploy again. The archive itself was not found to be wrong.",
      }));
    }
    throw unsafe("corrupt_archive", "The archive is damaged or cut short", { cause: (err as Error).message });
  }
  return { fileCount: files, totalBytes: total };
}

export interface StoreUploadInput {
  dataDir: string;
  organisationId: string;
  projectId: string;
  appId: string;
  principal: Principal;
  /** The file part of the request. */
  stream: Readable;
  /** The client's name for the file: recorded in the audit event only, never used as a path. */
  filename?: string;
  ip?: string;
  limits?: UnpackLimits;
}
export interface StoredUpload {
  id: Id<typeof idPrefixes.sourceUpload>;
  organisationId: string;
  appId: string;
  sizeBytes: number;
  fileCount: number;
  sha256: string;
  createdAt: Date;
}

/** Streams the archive to disk, then checks it and records the row and the audit event together. Failure leaves no file and no row. */
export async function storeUpload(db: Db, input: StoreUploadInput): Promise<StoredUpload> {
  const id = newId(idPrefixes.sourceUpload);
  const final = uploadPath(input.dataDir, id);
  const partial = `${final}.part`;
  await mkdir(dirname(final), { recursive: true });

  const hash = createHash("sha256");
  let size = 0;
  let head = Buffer.alloc(0);
  const meter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      if (head.length < 2) {
        head = Buffer.concat([head, chunk.subarray(0, 2 - head.length)]);
        if (head.length >= 2 && (head[0] !== 0x1f || head[1] !== 0x8b)) return cb(unsafe("not_gzip", "The file is not a gzip-compressed tar archive (.tar.gz)"));
      }
      size += chunk.length;
      hash.update(chunk);
      cb(null, chunk);
    },
    flush(cb) {
      cb(head.length < 2 ? (size === 0 ? unsafe("empty", "The upload is empty") : unsafe("not_gzip", "The file is not a gzip-compressed tar archive (.tar.gz)")) : null);
    },
  });

  try {
    await pipeline(input.stream, meter, createWriteStream(partial, { flags: "wx" }));
    // The multipart parser stops at the size limit and marks the stream instead of failing it.
    if ((input.stream as { truncated?: boolean }).truncated) throw new ApiException(apiError("upload_too_large"));
    const { fileCount } = await walk(partial, null, input.limits ?? defaultUnpackLimits);
    await rename(partial, final);
    const { principal } = input;
    const row = await db.transaction(async (tx) => {
      const [r] = await tx.insert(sourceUpload).values({
        id, organisationId: input.organisationId, appId: input.appId,
        uploadedByUserId: principal.userId,
        uploadedByTokenId: principal.kind === "token" ? principal.tokenId : null,
        storagePath: `uploads/${id}.tar.gz`, sizeBytes: size, sha256: hash.digest("hex"),
      }).returning();
      await recordAudit(tx, {
        by: principal, action: routeAuditAction.uploadsCreate!, target: { type: "source_upload", id },
        organisationId: input.organisationId, projectId: input.projectId, ip: input.ip,
        detail: { appId: input.appId, sizeBytes: size, fileCount, filename: input.filename?.slice(0, 200) },
      });
      return r!;
    });
    return { id, organisationId: row.organisationId, appId: row.appId, sizeBytes: size, fileCount, sha256: row.sha256!, createdAt: row.createdAt };
  } catch (e) {
    await Promise.all([rm(partial, { force: true }), rm(final, { force: true })]);
    throw e;
  }
}

export interface StoreGitArchiveInput {
  dataDir: string;
  organisationId: string;
  appId: string;
  /** Who started the deployment: recorded on the upload row like an upload's owner. */
  by: { userId: string | null; tokenId: string | null };
  /** GitHub's tarball (a .tar.gz with every file in one top folder). */
  stream: Readable;
  /** The size limit on what is downloaded: the one an uploaded archive has. */
  maxBytes: number;
  limits?: UnpackLimits;
}

/**
 * Stores a repository archive from GitHub as an upload. It is as untrusted as any upload: it goes through the same checks
 * (`walk`), is unpacked once into a scratch folder with the top folder removed, and packed again, so what is stored
 * is an ordinary upload whose files sit at the top. The size limit applies to the download. Failure leaves no file and no row.
 */
export async function storeGitArchive(db: Db, input: StoreGitArchiveInput): Promise<StoredUpload> {
  const id = newId(idPrefixes.sourceUpload);
  const final = uploadPath(input.dataDir, id);
  const partial = `${final}.part`;
  const tree = `${final}.tree`;
  await mkdir(dirname(final), { recursive: true });
  const limits = input.limits ?? defaultUnpackLimits;

  let downloaded = 0;
  let head = Buffer.alloc(0);
  const download = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      if (head.length < 2) head = Buffer.concat([head, chunk.subarray(0, 2 - head.length)]);
      downloaded += chunk.length;
      if (downloaded > input.maxBytes) return cb(new ApiException(apiError("upload_too_large")));
      cb(null, chunk);
    },
    flush(cb) {
      cb(head.length < 2 || head[0] !== 0x1f || head[1] !== 0x8b ? unsafe("not_gzip", "The archive from GitHub is not a gzip-compressed tar archive") : null);
    },
  });
  const hash = createHash("sha256");
  let size = 0;
  const meter = new Transform({ transform(chunk: Buffer, _enc, cb) { size += chunk.length; hash.update(chunk); cb(null, chunk); } });

  try {
    await pipeline(input.stream, download, createWriteStream(partial, { flags: "wx" }));
    await mkdir(tree);
    const { fileCount } = await walk(partial, tree, limits, 1);
    const names = await readdir(tree);
    if (!names.length) throw unsafe("empty", "The repository has no files");
    // "./" in front: `tar` reads a name that starts with "@" (a top-level `@types` folder) as an archive to copy the entries of.
    await pipeline(create({ gzip: true, cwd: tree, portable: true }, names.map((n) => `./${n}`)), meter, createWriteStream(final, { flags: "wx" }));
    const [row] = await db.insert(sourceUpload).values({
      id, organisationId: input.organisationId, appId: input.appId,
      uploadedByUserId: input.by.userId, uploadedByTokenId: input.by.tokenId,
      storagePath: `uploads/${id}.tar.gz`, sizeBytes: size, sha256: hash.digest("hex"),
    }).returning();
    return { id, organisationId: row!.organisationId, appId: row!.appId, sizeBytes: size, fileCount, sha256: row!.sha256!, createdAt: row!.createdAt };
  } catch (e) {
    await rm(final, { force: true });
    throw e;
  } finally {
    await Promise.all([rm(partial, { force: true }), rm(tree, { recursive: true, force: true })]);
  }
}

export interface ExtractUploadInput {
  dataDir: string;
  uploadId: string;
  /** Must exist and be empty. */
  destDir: string;
  limits?: UnpackLimits;
}

/** Unpacks an upload into an empty directory. On any refusal or failure the directory is emptied again. */
export async function extractUpload(input: ExtractUploadInput): Promise<{ fileCount: number; totalBytes: number }> {
  const archive = uploadPath(input.dataDir, input.uploadId);
  if ((await readdir(input.destDir)).length) throw new Error("extractUpload: the destination directory is not empty");
  try {
    return await walk(archive, input.destDir, input.limits ?? defaultUnpackLimits);
  } catch (e) {
    await Promise.all((await readdir(input.destDir)).map((n) => rm(join(input.destDir, n), { recursive: true, force: true })));
    throw e;
  }
}

/** At start-up, when no upload can be in progress: removes the `.part` files that a crashed or cut-off upload left. */
export async function sweepPartialUploads(dataDir: string): Promise<number> {
  const dir = join(dataDir, "uploads");
  const names = await readdir(dir).catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? [] : Promise.reject(e)));
  const partial = names.filter((n) => n.endsWith(".part") || n.endsWith(".tree"));
  await Promise.all(partial.map((n) => rm(join(dir, n), { recursive: true, force: true })));
  return partial.length;
}

/** Removes the archive file and the row. A missing file is fine. */
export async function deleteUpload(db: DbOrTx, dataDir: string, uploadId: string): Promise<void> {
  const file = uploadPath(dataDir, uploadId);
  await db.delete(sourceUpload).where(eq(sourceUpload.id, uploadId));
  await rm(file, { force: true });
}

/** For when an app is deleted: removes every archive of the app. Call before deleting the app (its rows then cascade). */
export async function deleteAppUploads(db: DbOrTx, dataDir: string, appId: string): Promise<void> {
  const rows = await db.select({ id: sourceUpload.id }).from(sourceUpload).where(eq(sourceUpload.appId, appId));
  for (const r of rows) await deleteUpload(db, dataDir, r.id);
}
