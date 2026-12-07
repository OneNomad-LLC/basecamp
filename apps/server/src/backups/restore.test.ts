import { createServer } from "node:http";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { fetchSet, newestOf, parseS3Uri, selectSet, type Manifest } from "./restore.ts";

const m = (over: Partial<Manifest> & Pick<Manifest, "id" | "kind" | "finishedAt">): Manifest => ({ target: over.kind, sizeBytes: 5, file: `${over.id}.dump`, ...over });
const bak = (letter: string): string => `bak_${letter.repeat(26)}`; // a backup id as the server makes them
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
    await put(bak("a"), "2026-12-01T03:00:00Z", 5);
    await put(bak("c"), "2026-12-03T03:00:00Z", 3); // a copy that stopped half way
    await put(bak("n"), "2026-12-04T03:00:00Z", -1); // the dump was never copied
    // A manifest that names a file outside its folder is not a backup of ours, whole or not.
    await writeFile(join(dir, "elsewhere.dump"), "x".repeat(5));
    await writeFile(join(dir, "platform", "path.json"), JSON.stringify(m({ id: bak("p"), kind: "platform", finishedAt: "2026-12-05T03:00:00Z", file: "../elsewhere.dump" })));
    const set = await selectSet(dir);
    expect(set.platform?.manifest.id).toBe(bak("a"));
    expect(set.platform?.file).toBe(join(dir, "platform", `${bak("a")}.dump`));
    expect(set).toMatchObject({ services: [], hasBuckets: false, hasSources: false });
  });

  it("from the off-server copy, passes over a manifest whose id or file is not a backup's own name: nothing is written outside the folder", async () => {
    const root = await mkdtemp(join(tmpdir(), "nd-sel-"));
    dirs.push(root);
    // A bucket kept in memory. `platform/../../outside.dump` reaches it as `/outside.dump`: the two newest manifests would have the restore write `outside.dump` and `outside.json` beside the folder.
    const objects: Record<string, string> = {
      [`/bk/platform/${bak("g")}.json`]: JSON.stringify(m({ id: bak("g"), kind: "platform", finishedAt: "2026-12-01T03:00:00Z" })),
      [`/bk/platform/${bak("g")}.dump`]: "whole",
      "/bk/platform/file.json": JSON.stringify(m({ id: bak("f"), kind: "platform", finishedAt: "2026-12-03T03:00:00Z", file: "../../outside.dump" })),
      "/bk/service/id.json": JSON.stringify(m({ id: "../../outside", kind: "service", serviceId: "svc_a", finishedAt: "2026-12-03T03:00:00Z", file: "x.dump" })),
      "/bk/service/x.dump": "x", "/outside.dump": "x", "/outside.json": "{}",
    };
    const http = createServer((req, res) => {
      const u = new URL(req.url!, "http://x");
      const prefix = u.searchParams.get("prefix");
      if (prefix !== null) res.end(`<ListBucketResult>${Object.keys(objects).filter((k) => k.startsWith(`/bk/${prefix}`)).map((k) => `<Key>${k.slice(4)}</Key>`).join("")}<IsTruncated>false</IsTruncated></ListBucketResult>`);
      else if (u.pathname in objects) res.end(objects[u.pathname]);
      else { res.statusCode = 404; res.end(); }
    });
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    try {
      await fetchSet({ endpoint: `http://127.0.0.1:${(http.address() as { port: number }).port}`, region: "r", bucket: "bk", accessKeyId: "k", secretAccessKey: "s", prefix: "" }, join(root, "set"), () => {});
    } finally { http.close(); }
    expect(await readdir(root)).toEqual(["set"]);
    expect((await readdir(join(root, "set", "platform"))).sort()).toEqual([`${bak("g")}.dump`, `${bak("g")}.json`]);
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
