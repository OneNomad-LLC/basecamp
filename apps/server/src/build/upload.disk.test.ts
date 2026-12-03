import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { ApiException } from "@nomad-deploy/schema/errors";
import { idPrefixes, newId } from "@nomad-deploy/schema/ids";
import { rawTar } from "../../test/tarfix.ts";
import { extractUpload, uploadPath } from "./upload.ts";

// Lets a test make writing to the disk fail: any mkdir rejects with this error code.
const disk = vi.hoisted(() => ({ failWith: null as string | null }));
vi.mock("node:fs/promises", async (original) => {
  const m = await original<typeof import("node:fs/promises")>();
  return {
    ...m,
    mkdir: (...a: Parameters<typeof m.mkdir>) =>
      disk.failWith ? Promise.reject(Object.assign(new Error(`${disk.failWith}: the disk said no`), { code: disk.failWith })) : m.mkdir(...a),
  };
});

const roots: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "nd-updisk-")); roots.push(d); return d; };
afterAll(() => { for (const d of roots) rmSync(d, { recursive: true, force: true }); });
afterEach(() => { disk.failWith = null; });

async function unpack(archive: Buffer) {
  const dataDir = tmp();
  const id = newId(idPrefixes.sourceUpload);
  mkdirSync(join(dataDir, "uploads"));
  await writeFile(uploadPath(dataDir, id), archive);
  const destDir = tmp();
  return extractUpload({ dataDir, uploadId: id, destDir });
}

describe("what a failed unpack is called (B12)", () => {
  it("a full disk is an internal error that says so, not a damaged archive", async () => {
    disk.failWith = "ENOSPC";
    const err = await unpack(rawTar([{ path: "dir/a.txt", body: "x" }])).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiException);
    expect((err as ApiException).error.code).toBe("internal");
    expect((err as ApiException).error.hint).toMatch(/disk space/i);
    expect(JSON.stringify((err as ApiException).error)).not.toMatch(/Pack the folder again/);
  });

  it("a permission error is internal too", async () => {
    disk.failWith = "EACCES";
    await expect(unpack(rawTar([{ path: "dir/a.txt", body: "x" }]))).rejects.toMatchObject({ error: { code: "internal" } });
  });

  it("a cut-off archive is still a damaged archive", async () => {
    const whole = rawTar([{ path: "a", body: "x".repeat(5000) }]);
    await expect(unpack(whole.subarray(0, whole.length - 40))).rejects.toMatchObject({ error: { code: "upload_unsafe" } });
  });
});
