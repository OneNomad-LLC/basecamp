import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { entries } from "tar";
import { ApiException } from "@onenomad/schema/errors";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { packContext } from "../src/build/railpack.ts";
import { extractUpload, storeGitArchive } from "../src/build/upload.ts";
import { app, sourceUpload } from "../src/db/schema.ts";
import { seedOrganisation, seedProject, seedServer, withTestDb } from "./db.ts";
import { rawTar, type RawEntry } from "./tarfix.ts";

// A repository archive from GitHub is untrusted input (task 2.8): it goes through the upload pipeline's checks, loses its one top folder,
// and is stored as an ordinary upload. `rawTar` makes archives shaped like GitHub's, and ones GitHub would never send.

const t = withTestDb();
beforeEach(() => t.reset());
const dataDir = mkdtempSync(join(tmpdir(), "nd-gitarchive-"));
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

const TOP = "acme-web-1a2b3c4";
/** What GitHub sends: a folder named owner-repo-sha7 holding everything. */
const githubShaped = (files: Record<string, string>, extra: RawEntry[] = []) =>
  rawTar([{ path: `${TOP}/`, type: "5", mode: 0o755 }, ...Object.entries(files).map(([path, body]) => ({ path: `${TOP}/${path}`, body })), ...extra]);

async function seedApp() {
  const org = await seedOrganisation(t.db);
  const server = await seedServer(t.db, org.id);
  const project = await seedProject(t.db, org.id);
  const [a] = await t.db.insert(app).values({
    id: newId(idPrefixes.app), organisationId: org.id, projectId: project.id, serverId: server.id, name: "A", slug: "a",
    source: { type: "upload" }, buildSettings: { builder: "auto", rootDirectory: ".", installCommand: null, buildCommand: null, startCommand: null },
  }).returning();
  return a!;
}

const store = async (archive: Buffer, over: { maxBytes?: number } = {}) => {
  const a = await seedApp();
  return storeGitArchive(t.db, { dataDir, organisationId: a.organisationId, appId: a.id, by: { userId: null, tokenId: null }, stream: Readable.from([archive]), maxBytes: over.maxBytes ?? 1024 * 1024 });
};
const reasonOf = async (p: Promise<unknown>) => {
  const e = await p.then(() => null, (x: unknown) => x);
  expect(e).toBeInstanceOf(ApiException);
  const err = (e as ApiException).error;
  return err.detail?.reason ?? err.code;
};
const leftovers = () => (existsSync(join(dataDir, "uploads")) ? readdirSync(join(dataDir, "uploads")).filter((n) => n.endsWith(".part") || n.endsWith(".tree")) : []);

describe("storeGitArchive", () => {
  it("drops the top folder and stores the files as an upload that unpacks with them at the top", async () => {
    const up = await store(githubShaped({ Dockerfile: "FROM x", "src/index.js": "1", "src/deep/a.txt": "a" }));
    expect(up.fileCount).toBe(3);
    const dest = mkdtempSync(join(tmpdir(), "nd-gitarchive-out-"));
    try {
      await extractUpload({ dataDir, uploadId: up.id, destDir: dest });
      expect(readdirSync(dest).sort()).toEqual(["Dockerfile", "src"]);
      expect(readFileSync(join(dest, "src", "deep", "a.txt"), "utf8")).toBe("a");
    } finally { rmSync(dest, { recursive: true, force: true }); }
    expect(await t.db.select().from(sourceUpload)).toHaveLength(1);
    expect(leftovers()).toEqual([]);
  });

  it("packs a top-level folder whose name starts with @ under the same paths, for the stored upload and for the builder", async () => {
    const up = await store(githubShaped({ "@scope/pkg/index.js": "1", ".git/HEAD": "ref", "a.txt": "a" }));
    const dest = mkdtempSync(join(tmpdir(), "nd-gitarchive-out-"));
    try {
      await extractUpload({ dataDir, uploadId: up.id, destDir: dest });
      expect(readFileSync(join(dest, "@scope", "pkg", "index.js"), "utf8")).toBe("1");
      const packed: string[] = [];
      for await (const e of entries(await packContext(dest))) packed.push(e.path);
      expect(packed.sort()).toEqual(["src/@scope/", "src/@scope/pkg/", "src/@scope/pkg/index.js", "src/a.txt"]);
    } finally { rmSync(dest, { recursive: true, force: true }); }
  });

  it("keeps a link that points down the tree, refuses one that points out of it", async () => {
    const ok = await store(githubShaped({ "a.txt": "a" }, [{ path: `${TOP}/link`, type: "2", linkpath: "a.txt" }]));
    expect(ok.fileCount).toBe(2);
    expect(await reasonOf(store(githubShaped({ "a.txt": "a" }, [{ path: `${TOP}/link`, type: "2", linkpath: "../../etc/passwd" }])))).toBe("link_outside");
  });

  it.each([
    ["a path that climbs out with ..", githubShaped({}, [{ path: `${TOP}/../../evil`, body: "x" }]), "parent_path"],
    ["an absolute path", githubShaped({}, [{ path: "/etc/evil", body: "x" }]), "absolute_path"],
    ["a hard link", githubShaped({ "a.txt": "a" }, [{ path: `${TOP}/h`, type: "1", linkpath: `${TOP}/a.txt` }]), "hard_link"],
    ["a device file", githubShaped({ "a.txt": "a" }, [{ path: `${TOP}/dev`, type: "3" }]), "special_entry"],
    ["a file outside the top folder", rawTar([{ path: `${TOP}/`, type: "5" }, { path: "stray.txt", body: "x" }]), "bad_name"],
    ["the same path twice", githubShaped({ "a.txt": "1" }, [{ path: `${TOP}/a.txt`, body: "2" }]), "duplicate_path"],
    ["no files at all", rawTar([{ path: `${TOP}/`, type: "5" }]), "empty"],
    ["something that is not gzip", Buffer.from("this is not an archive at all"), "not_gzip"],
  ])("refuses %s, and leaves no file and no row", async (_what, archive, reason) => {
    const before = readdirSync(join(dataDir, "uploads")).length;
    expect(await reasonOf(store(archive))).toBe(reason);
    expect(await t.db.select().from(sourceUpload)).toHaveLength(0);
    expect(readdirSync(join(dataDir, "uploads")).length).toBe(before);
    expect(leftovers()).toEqual([]);
  });

  it("stops a download over the size limit with upload_too_large", async () => {
    const big = githubShaped({ "big.bin": "x".repeat(200_000) });
    expect(await reasonOf(store(big, { maxBytes: 100 }))).toBe("upload_too_large");
    expect(leftovers()).toEqual([]);
  });
});
