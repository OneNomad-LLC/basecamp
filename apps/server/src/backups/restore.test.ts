import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { newestOf, parseS3Uri, selectSet, type Manifest } from "./restore.ts";

const m = (over: Partial<Manifest> & Pick<Manifest, "id" | "kind" | "finishedAt">): Manifest => ({ target: over.kind, sizeBytes: 5, file: `${over.id}.dump`, ...over });
const dirs: string[] = [];
afterAll(async () => { for (const d of dirs) await rm(d, { recursive: true, force: true }); });

describe("choosing the backups to restore", () => {
  it("takes the newest platform backup and the newest of each service", () => {
    const n = newestOf([
      m({ id: "bak_p1", kind: "platform", finishedAt: "2026-12-01T03:00:00Z" }),
      m({ id: "bak_p2", kind: "platform", finishedAt: "2026-12-03T03:00:00Z" }),
      m({ id: "bak_a1", kind: "service", serviceId: "svc_a", finishedAt: "2026-12-02T03:00:00Z" }),
      m({ id: "bak_a2", kind: "service", serviceId: "svc_a", finishedAt: "2026-12-03T03:00:00Z" }),
      m({ id: "bak_b1", kind: "service", serviceId: "svc_b", finishedAt: "2026-12-01T03:00:00Z" }),
    ]);
    expect(n.platform?.id).toBe("bak_p2");
    expect(n.services.map((s) => s.id).sort()).toEqual(["bak_a2", "bak_b1"]);
    expect(newestOf([])).toEqual({ platform: null, services: [] });
  });

  it("in a folder, counts only whole dumps: a manifest whose dump is missing or the wrong size is passed over", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nd-sel-"));
    dirs.push(dir);
    await mkdir(join(dir, "platform"));
    const put = async (id: string, finishedAt: string, bytes: number, sizeBytes = 5) => {
      await writeFile(join(dir, "platform", `${id}.json`), JSON.stringify(m({ id, kind: "platform", finishedAt, sizeBytes })));
      if (bytes >= 0) await writeFile(join(dir, "platform", `${id}.dump`), "x".repeat(bytes));
    };
    await put("bak_old", "2026-12-01T03:00:00Z", 5);
    await put("bak_cut", "2026-12-03T03:00:00Z", 3); // a copy that stopped half way
    await put("bak_none", "2026-12-04T03:00:00Z", -1); // the dump was never copied
    const set = await selectSet(dir);
    expect(set.platform?.manifest.id).toBe("bak_old");
    expect(set.platform?.file).toBe(join(dir, "platform", "bak_old.dump"));
    expect(set).toMatchObject({ services: [], hasBuckets: false, hasSources: false });
  });

  it("says a mirror is there only when its snapshot and node key are", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nd-sel-"));
    dirs.push(dir);
    await mkdir(join(dir, "buckets", "meta", "db.lmdb"), { recursive: true });
    await writeFile(join(dir, "buckets", "meta", "db.lmdb", "data.mdb"), "x");
    expect((await selectSet(dir)).hasBuckets).toBe(false);
    await writeFile(join(dir, "buckets", "meta", "node_key"), "x");
    expect((await selectSet(dir)).hasBuckets).toBe(true);
  });

  it("reads an s3 address as bucket and prefix", () => {
    expect(parseS3Uri("s3://my-bucket/nomad/one/")).toEqual({ bucket: "my-bucket", prefix: "nomad/one" });
    expect(parseS3Uri("s3://my-bucket")).toEqual({ bucket: "my-bucket", prefix: "" });
    expect(() => parseS3Uri("https://x/y")).toThrow(/not an s3/);
  });
});
