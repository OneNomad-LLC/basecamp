import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { create } from "tar";
import { idPrefixes, newId } from "@nomad-deploy/schema/ids";
import type { Principal } from "../auth/authorize.ts";
import { app, sourceUpload } from "../db/schema.ts";
import { seedOrganisation, seedProject, seedServer, seedUser, withTestDb } from "../../test/db.ts";
import { rawTar, type RawEntry } from "../../test/tarfix.ts";
import { deleteUpload, extractUpload, storeUpload, sweepPartialUploads, uploadPath, type UnpackLimits } from "./upload.ts";

const t = withTestDb();
const roots: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "nd-up-")); roots.push(d); return d; };
afterAll(() => { for (const d of roots) rmSync(d, { recursive: true, force: true }); });

async function seed() {
  const org = await seedOrganisation(t.db);
  const user = await seedUser(t.db, org.id, "x", { isOwner: true });
  const server = await seedServer(t.db, org.id);
  const project = await seedProject(t.db, org.id);
  const [a] = await t.db.insert(app).values({
    id: newId(idPrefixes.app), organisationId: org.id, projectId: project.id, serverId: server.id, name: "A", slug: "a",
    source: { type: "upload" }, buildSettings: { builder: "auto", rootDirectory: ".", installCommand: null, buildCommand: null, startCommand: null },
  }).returning();
  const principal: Principal = { kind: "session", userId: user.id, organisationId: org.id, isOwner: true };
  return { org, project, app: a!, principal };
}

describe("upload", () => {
  beforeEach(() => t.reset());

  const store = async (s: Awaited<ReturnType<typeof seed>>, dataDir: string, body: Buffer | Readable) =>
    storeUpload(t.db, {
      dataDir, organisationId: s.org.id, projectId: s.project.id, appId: s.app.id, principal: s.principal,
      stream: Buffer.isBuffer(body) ? Readable.from([body]) : body, filename: "../../evil.tgz",
    });

  it("stores a real archive with the right size and hash, then extracts it", async () => {
    const s = await seed();
    const src = tmp();
    await writeFile(join(src, "index.js"), "console.log(1)\n");
    await mkdir(join(src, "sub"));
    await writeFile(join(src, "sub", "a.txt"), "hello");
    const archive = join(tmp(), "a.tar.gz");
    await create({ file: archive, gzip: true, cwd: src }, ["."]);
    const bytes = readFileSync(archive);

    const dataDir = tmp();
    const up = await store(s, dataDir, bytes);
    expect(up.sizeBytes).toBe(bytes.length);
    expect(up.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(up.fileCount).toBe(2);
    expect(readdirSync(join(dataDir, "uploads"))).toEqual([`${up.id}.tar.gz`]);
    const [row] = await t.db.select().from(sourceUpload);
    expect(row).toMatchObject({ id: up.id, appId: s.app.id, sizeBytes: bytes.length, storagePath: `uploads/${up.id}.tar.gz` });

    const dest = tmp();
    expect(await extractUpload({ dataDir, uploadId: up.id, destDir: dest })).toMatchObject({ fileCount: 2, totalBytes: 20 });
    expect(readFileSync(join(dest, "sub", "a.txt"), "utf8")).toBe("hello");

    await deleteUpload(t.db, dataDir, up.id);
    expect(existsSync(uploadPath(dataDir, up.id))).toBe(false);
    expect(await t.db.select().from(sourceUpload)).toEqual([]);
  });

  it("refuses a body that is not gzip", async () => {
    const s = await seed();
    const dataDir = tmp();
    await expect(store(s, dataDir, rawTar([{ path: "a" }], { gzip: false }))).rejects.toMatchObject({ error: { code: "upload_unsafe" } });
    await expect(store(s, dataDir, Buffer.alloc(0))).rejects.toMatchObject({ error: { code: "upload_unsafe" } });
    expect(readdirSync(join(dataDir, "uploads"))).toEqual([]);
    expect(await t.db.select().from(sourceUpload)).toEqual([]);
  });

  it("leaves no file and no row when the stream fails or is cut short", async () => {
    const s = await seed();
    const dataDir = tmp();
    const whole = rawTar([{ path: "a", body: "x".repeat(5000) }]);
    const failing = new PassThrough();
    const p = store(s, dataDir, failing);
    await new Promise((r) => setTimeout(r, 100)); // let the pipeline attach
    failing.write(whole.subarray(0, 20));
    failing.destroy(new Error("client went away"));
    await expect(p).rejects.toThrow("client went away");
    // A body that simply stops early is a damaged archive.
    await expect(store(s, dataDir, whole.subarray(0, whole.length - 40))).rejects.toMatchObject({ error: { code: "upload_unsafe" } });
    expect(readdirSync(join(dataDir, "uploads"))).toEqual([]);
    expect(await t.db.select().from(sourceUpload)).toEqual([]);
  });

  it("B13: the start-up sweep removes the .part files a crashed upload left, and only those", async () => {
    const dataDir = tmp();
    await mkdir(join(dataDir, "uploads"));
    await writeFile(join(dataDir, "uploads", "upl_a.tar.gz.part"), "half");
    await writeFile(join(dataDir, "uploads", "upl_b.tar.gz"), "whole");
    expect(await sweepPartialUploads(dataDir)).toBe(1);
    expect(readdirSync(join(dataDir, "uploads"))).toEqual(["upl_b.tar.gz"]);
    expect(await sweepPartialUploads(join(dataDir, "nowhere"))).toBe(0);
  });

  describe("extract refuses", () => {
    const refused = async (items: RawEntry[], reason: RegExp, limits?: Partial<UnpackLimits>) => {
      const dataDir = tmp();
      const id = newId(idPrefixes.sourceUpload);
      await mkdir(join(dataDir, "uploads"));
      await writeFile(uploadPath(dataDir, id), rawTar([{ path: "ok.txt", body: "fine" }, ...items]));
      const dest = tmp();
      const full = { maxEntries: 50_000, maxTotalBytes: 2 ** 30, maxFileBytes: 2 ** 30, ...limits };
      const err = await extractUpload({ dataDir, uploadId: id, destDir: dest, limits: full }).catch((e) => e);
      expect(err.error.code).toBe("upload_unsafe");
      expect(err.error.hint).toMatch(reason);
      expect(readdirSync(dest)).toEqual([]); // the good first entry was written, then removed
    };

    it("a .. path", () => refused([{ path: "a/../../escape.txt", body: "x" }], /'\.\.'/));
    it("an absolute path", () => refused([{ path: "/etc/passwd", body: "x" }], /absolute/));
    it("a backslash path", () => refused([{ path: "..\\..\\x.txt", body: "x" }], /backslash/));
    it("a drive-letter path", () => refused([{ path: "C:/Windows/x.txt", body: "x" }], /absolute/));
    it("a symlink pointing outside", () => refused([{ path: "l", type: "2", linkpath: "../../outside" }], /symbolic link/));
    it("an absolute symlink", () => refused([{ path: "l", type: "2", linkpath: "/etc" }], /symbolic link/));
    it("a hard link", () => refused([{ path: "h", type: "1", linkpath: "ok.txt" }], /hard link/));
    it("a device file", () => refused([{ path: "dev", type: "3" }], /special entry/));
    it("a FIFO", () => refused([{ path: "pipe", type: "6" }], /special entry/));
    it("too many entries", () => refused([{ path: "b" }, { path: "c" }], /more than 2 entries/, { maxEntries: 2 }));
    it("too large unpacked", () => refused([{ path: "b", body: "y".repeat(100) }], /unpacks to more than 50/, { maxTotalBytes: 50 }));
    it("one file too large", () => refused([{ path: "b", body: "y".repeat(100) }], /larger than 10 bytes/, { maxFileBytes: 10 }));
  });

  it("keeps a downward symlink and does not keep setuid bits", async () => {
    const dataDir = tmp();
    const id = newId(idPrefixes.sourceUpload);
    await mkdir(join(dataDir, "uploads"));
    await writeFile(uploadPath(dataDir, id), rawTar([
      { path: "run.sh", body: "#!/bin/sh\n", mode: 0o4755 },
      { path: "d/", type: "5" },
      ...(process.platform === "win32" ? [] : [{ path: "link", type: "2", linkpath: "d" }]),
    ]));
    const dest = tmp();
    await extractUpload({ dataDir, uploadId: id, destDir: dest });
    if (process.platform !== "win32") expect(statSync(join(dest, "run.sh")).mode & 0o7777).toBe(0o755);
    expect(statSync(join(dest, "d")).isDirectory()).toBe(true);
  });
});
