import { describe, expect, it } from "vitest";
import { backupKindNote, backupStatusLabel, backupTone, baseName, bytes, confirmed, connectionName, crumbsOf, dataTone, defaultPrefix, kindInfo, maskUrl, memory, newestFirst, remoteLabel, uploadFailure, uploadKey, validPrefix } from "./data.ts";

describe("connecting a store to an app", () => {
  it("keeps today's names when the prefix is the type's own, and builds DATABASE_URL or STORAGE_URL from a typed one", () => {
    expect([defaultPrefix("postgres"), defaultPrefix("redis"), defaultPrefix("bucket")]).toEqual(["DATABASE", "REDIS", "S3"]);
    expect(connectionName("postgres", "DATABASE")).toBeNull();
    expect(connectionName("redis", "REDIS")).toBeNull();
    expect(connectionName("bucket", "S3")).toBeNull();
    expect(connectionName("postgres", "STORAGE")).toEqual({ variable: "STORAGE_URL" });
    expect(connectionName("redis", "DATABASE")).toEqual({ variable: "DATABASE_URL" });
    expect(connectionName("bucket", "MEDIA")).toEqual({ prefix: "MEDIA" });
  });

  it("accepts capital letters, digits and single underscores, starting with a letter", () => {
    for (const ok of ["STORAGE", "DATABASE", "MY_DB2"]) expect(validPrefix(ok), ok).toBe(true);
    for (const bad of ["", "storage", "1DB", "A__B", "A_", "_A"]) expect(validPrefix(bad), bad).toBe(false);
  });
});

describe("data screens' helpers", () => {
  it("writes sizes", () => {
    expect(bytes(null)).toBe("–");
    expect(bytes(0)).toBe("0 B");
    expect(bytes(1536)).toBe("1.5 KiB");
    expect(bytes(12 * 1024 * 1024)).toBe("12 MiB");
    expect(bytes(5 * 1024 ** 3)).toBe("5 GiB");
    expect(memory(256)).toBe("256 MiB");
    expect(memory(1536)).toBe("1.5 GiB");
  });

  it("knows the two kinds and shows an unknown one as it is", () => {
    expect(kindInfo("postgres")).toMatchObject({ label: "Postgres", defaultVersion: "18", variable: "DATABASE_URL", backups: true, publicAccess: true });
    expect(kindInfo("redis")).toMatchObject({ defaultMemoryMb: 128, variable: "REDIS_URL", backups: false, publicAccess: false });
    expect(kindInfo("mysql")).toMatchObject({ label: "mysql", versions: [], backups: false });
  });

  it("gives running its own meaning for a database and for a backup", () => {
    expect(dataTone("running")).toBe("live");
    expect(dataTone("creating")).toBe("building");
    expect(dataTone("failed")).toBe("failed");
    expect(dataTone("something-new")).toBe("superseded");
    expect(backupTone("running")).toBe("building");
    expect(backupTone("succeeded")).toBe("live");
    expect(backupKindNote("buckets")).toBe("Files of the buckets");
    expect(backupKindNote("service")).toBe("");
    expect(backupStatusLabel("running")).toBe("Backing up");
    expect(backupStatusLabel("failed")).toBe("Failed");
    expect(remoteLabel({ status: "none" })).toBe("Local only");
    expect(remoteLabel({ status: "failed" })).toBe("Copy failed");
    expect(remoteLabel({ status: "odd" })).toBe("odd");
  });

  it("hides a password in a connection string, plain or percent-encoded", () => {
    expect(maskUrl("postgresql://app:s3cret@db:5432/app", "s3cret")).toBe("postgresql://app:••••••••@db:5432/app");
    expect(maskUrl("redis://default:a%2Fb@cache:6379", "a/b")).not.toContain("a%2Fb");
    expect(maskUrl("redis://x", "")).toBe("redis://x");
  });

  it("walks a folder path and names its parts", () => {
    expect(crumbsOf("")).toEqual([]);
    expect(crumbsOf("photos/2026/")).toEqual([{ label: "photos", prefix: "photos/" }, { label: "2026", prefix: "photos/2026/" }]);
    expect(baseName("photos/2026/cat.png")).toBe("cat.png");
    expect(baseName("photos/2026/")).toBe("2026");
  });

  it("makes upload keys that stay in the folder, and explains a failed upload", () => {
    expect(uploadKey("photos/", "cat.png")).toBe("photos/cat.png");
    expect(uploadKey("", "a/b\\c.txt")).toBe("a-b-c.txt");
    expect(uploadFailure(null, "s3.example.com")).toContain("s3.example.com");
    expect(uploadFailure(403, "x")).toContain("size limit");
    expect(uploadFailure(500, "x")).toBe("The storage answered 500.");
  });

  it("checks a typed confirmation and orders backups", () => {
    expect(confirmed(" main ", "main")).toBe(true);
    expect(confirmed("mai", "main")).toBe(false);
    expect(newestFirst([{ startedAt: "2026-01-01T00:00:00Z" }, { startedAt: "2026-01-03T00:00:00Z" }, { startedAt: "2026-01-02T00:00:00Z" }]).map((b) => b.startedAt.slice(8, 10))).toEqual(["03", "02", "01"]);
  });
});
