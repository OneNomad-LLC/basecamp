// Words and numbers for the data screens (databases, buckets, backups). Pure, so they are tested without a browser.

const UNITS = ["B", "KiB", "MiB", "GiB", "TiB"] as const;

/** 0 B, 512 B, 1.5 KiB, 12 MiB: one decimal below ten of a unit, none above. Null (unknown) is a dash. */
export function bytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return "–";
  let v = n;
  let u = 0;
  while (v >= 1024 && u < UNITS.length - 1) { v /= 1024; u++; }
  return `${u === 0 || v >= 10 ? Math.round(v) : Math.round(v * 10) / 10} ${UNITS[u]}`;
}

/** A memory limit in MiB as a person reads it: 256 MiB, 1 GiB, 1.5 GiB. */
export function memory(mb: number): string {
  return mb >= 1024 ? `${Math.round((mb / 1024) * 10) / 10} GiB` : `${mb} MiB`;
}

export interface KindInfo { label: string; versions: string[]; defaultVersion: string; defaultMemoryMb: number; variable: string; backups: boolean; publicAccess: boolean }

const kinds: Record<string, KindInfo> = {
  postgres: { label: "Postgres", versions: ["18", "17", "16"], defaultVersion: "18", defaultMemoryMb: 256, variable: "DATABASE_URL", backups: true, publicAccess: true },
  redis: { label: "Redis (Valkey)", versions: ["9"], defaultVersion: "9", defaultMemoryMb: 128, variable: "REDIS_URL", backups: false, publicAccess: false },
};

/** What the screens know about a kind. A kind this version does not know is shown as it is, with nothing offered for it. */
export const kindInfo = (kind: string): KindInfo => kinds[kind] ?? { label: kind, versions: [], defaultVersion: "", defaultMemoryMb: 256, variable: "DATABASE_URL", backups: false, publicAccess: false };

/** A bucket's size limit in words. */
export const limitLabel = (mb: number | null): string => (mb === null ? "No limit" : mb >= 1024 ? `${Math.round((mb / 1024) * 10) / 10} GiB limit` : `${mb} MiB limit`);

/** A database kind the API names (it may name one this version does not know) or `bucket`. */
export type StoreType = "postgres" | "redis" | "bucket" | (string & {});

/** The variable prefix a connection starts with when the person leaves it as it is: what the platform has always injected for the type. */
export const defaultPrefix = (type: StoreType): string => ({ postgres: "DATABASE", redis: "REDIS", bucket: "S3" } as Record<string, string>)[type] ?? "DATABASE";

/** The prefix as the API takes it: a database's `variable` is `<PREFIX>_URL`, a bucket's `prefix` is the prefix itself. Null when it is the type's own default (the server picks it). */
export function connectionName(type: StoreType, prefix: string): { variable: string } | { prefix: string } | null {
  if (prefix === defaultPrefix(type)) return null;
  return type === "bucket" ? { prefix } : { variable: `${prefix}_URL` };
}

/** Capital letters, digits and single underscores, starting with a letter: what a variable name or prefix may be. */
export const validPrefix = (prefix: string): boolean => /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$/.test(prefix);

/** The dot a data status gets. Unlike a deployment, `running` here is the healthy state. */
export function dataTone(status: string): string {
  return ({ running: "live", succeeded: "live", creating: "building", deleting: "building", failed: "failed", stopped: "superseded" } as Record<string, string>)[status] ?? "superseded";
}

/** A backup's dot: `running` is work in progress, not the healthy state. */
export const backupTone = (status: string): string => (status === "running" ? "building" : dataTone(status));

/** `running` for a backup is work in progress, for a database it is the good state: each says it its own way. */
export const backupStatusLabel = (status: string): string => ({ running: "Backing up", succeeded: "Done", failed: "Failed" } as Record<string, string>)[status] ?? status;

/** What a backup holds, for the kinds beyond a database: the server's own database and a Postgres database say it in their target. */
export const backupKindNote = (kind: string): string => ({ buckets: "Files of the buckets", sources: "Kept app sources" } as Record<string, string>)[kind] ?? "";

/** Where a backup's copy off the server stands, in a few words. */
export function remoteLabel(remote: { status: string }): string {
  return ({ none: "Local only", uploaded: "Copied off the server", failed: "Copy failed" } as Record<string, string>)[remote.status] ?? remote.status;
}

/** The connection string with its password hidden: `postgresql://app:••••••••@db:5432/app`. */
export function maskUrl(url: string, password: string): string {
  return password ? url.split(encodeURIComponent(password)).join("••••••••").split(password).join("••••••••") : url;
}

/** `photos/2026/` as the folders to click back through: `[{label: "photos", prefix: "photos/"}, {label: "2026", prefix: "photos/2026/"}]`. */
export function crumbsOf(prefix: string): { label: string; prefix: string }[] {
  const parts = prefix.split("/").filter(Boolean);
  return parts.map((label, i) => ({ label, prefix: `${parts.slice(0, i + 1).join("/")}/` }));
}

/** The last part of a key or folder prefix: `photos/2026/cat.png` is `cat.png`, `photos/2026/` is `2026`. */
export const baseName = (keyOrPrefix: string): string => keyOrPrefix.replace(/\/$/, "").split("/").pop() ?? keyOrPrefix;

/** The key a file is uploaded under: the folder being looked at, then the file's name (a slash in a name would make a folder, so it is a dash). */
export const uploadKey = (prefix: string, fileName: string): string => `${prefix}${fileName.replace(/[\\/]/g, "-")}`;

/** Why a browser upload failed, in words. `status` is the storage's answer; none means the request never got one (offline, blocked, or a certificate the browser refused). */
export function uploadFailure(status: number | null, host: string): string {
  if (status === null) return `The browser could not reach the storage at ${host}. Check your connection, and that the name resolves from this computer.`;
  if (status === 403) return "The storage refused the upload. The bucket may be full (its size limit), or the upload address expired.";
  if (status === 413 || status === 507) return "The bucket has no room for this file: raise its size limit.";
  return `The storage answered ${status}.`;
}

/** Whether a typed confirmation matches: trimmed, as the name is shown. */
export const confirmed = (typed: string, name: string): boolean => typed.trim() === name;

/** The backup times in the list, newest first, whatever order they arrive in. */
export function newestFirst<T extends { startedAt: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}
