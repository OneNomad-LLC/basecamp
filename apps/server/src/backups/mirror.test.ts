import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { folderSize, pullMirror, pushMirror } from "./mirror.ts";
import { s3List, type S3Target } from "./s3.ts";

// The off-server copy of a mirror, against a bucket kept in memory (no signature check: the signer has its own tests): what changed goes up, what is gone is deleted,
// the list is written last, and a fresh folder gets the same files back.
const objects = new Map<string, Buffer>();
let http: Server;
let t: S3Target;
const dirs: string[] = [];
const tmp = async () => { const d = await mkdtemp(join(tmpdir(), "nd-mirror-")); dirs.push(d); return d; };
const keys = () => [...objects.keys()].map((k) => k.replace("/bk/", "")).sort();

beforeAll(async () => {
  http = createServer((req, res) => {
    const u = new URL(req.url!, "http://x");
    const key = decodeURIComponent(u.pathname);
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (req.method === "PUT") { objects.set(key, Buffer.concat(chunks)); res.end(); }
      else if (req.method === "DELETE") { objects.delete(key); res.statusCode = 204; res.end(); }
      else if (u.searchParams.get("list-type") === "2") {
        const prefix = `/bk/${u.searchParams.get("prefix")}`;
        const hits = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
        const from = Number(u.searchParams.get("continuation-token") ?? 0);
        const page = hits.slice(from, from + 2); // two at a time, to follow the continuation
        const more = from + 2 < hits.length;
        res.end(`<?xml version="1.0"?><ListBucketResult>${page.map((k) => `<Key>${k.slice(4).replace(/&/g, "&amp;")}</Key>`).join("")}<IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${from + 2}</NextContinuationToken>` : ""}</ListBucketResult>`);
      } else if (objects.has(key)) res.end(objects.get(key));
      else { res.statusCode = 404; res.end("<Error/>"); }
    });
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  t = { endpoint: `http://127.0.0.1:${(http.address() as { port: number }).port}`, region: "r", bucket: "bk", accessKeyId: "k", secretAccessKey: "s", prefix: "nomad" };
});
afterAll(async () => { http.close(); for (const d of dirs) await rm(d, { recursive: true, force: true }); });

describe("the off-server copy of a mirror", () => {
  it("uploads what is new or changed, deletes what is gone, and a fresh folder gets it all back", async () => {
    const dir = await tmp();
    await mkdir(join(dir, "data", "ab"), { recursive: true });
    await writeFile(join(dir, "data", "ab", "block1"), "one");
    await writeFile(join(dir, "data", "ab", "block2"), "two");
    await writeFile(join(dir, "MANIFEST.json"), "{}");

    expect(await pushMirror(t, "buckets", dir)).toMatchObject({ uploaded: 3, deleted: 0, files: 3 });
    expect(keys()).toEqual(["nomad/buckets/.mirror.json", "nomad/buckets/MANIFEST.json", "nomad/buckets/data/ab/block1", "nomad/buckets/data/ab/block2"]);

    expect(await pushMirror(t, "buckets", dir)).toMatchObject({ uploaded: 0, deleted: 0 }); // nothing changed, nothing sent

    await rm(join(dir, "data", "ab", "block1"));
    await writeFile(join(dir, "MANIFEST.json"), '{"changed":true}');
    await writeFile(join(dir, "data", "ab", "block3"), "three");
    expect(await pushMirror(t, "buckets", dir)).toMatchObject({ uploaded: 2, deleted: 1 });
    expect(keys()).not.toContain("nomad/buckets/data/ab/block1");
    expect(objects.get("/bk/nomad/buckets/MANIFEST.json")!.toString()).toBe('{"changed":true}');

    const fresh = await tmp();
    expect(await pullMirror(t, "buckets", fresh)).toBe(true);
    expect(await readFile(join(fresh, "data", "ab", "block3"), "utf8")).toBe("three");
    expect(existsSync(join(fresh, "data", "ab", "block1"))).toBe(false);
    expect(await folderSize(fresh)).toBe(3 + 5 + "{\"changed\":true}".length);
  });

  it("does not take the same size for the same file when its time changed", async () => {
    const dir = await tmp();
    await writeFile(join(dir, "a.bin"), "1234");
    await pushMirror(t, "sources", dir);
    await writeFile(join(dir, "a.bin"), "abcd"); // same size, new content: the snapshot of the metadata is like this
    await utimes(join(dir, "a.bin"), new Date(), new Date(Date.now() + 5000));
    expect((await pushMirror(t, "sources", dir)).uploaded).toBe(1);
    expect(objects.get("/bk/nomad/sources/a.bin")!.toString()).toBe("abcd");
  });

  it("finds no mirror where none was uploaded, and refuses a list that names a path outside the folder", async () => {
    expect(await pullMirror(t, "nothing", await tmp())).toBe(false);
    objects.set("/bk/nomad/evil/.mirror.json", Buffer.from(JSON.stringify({ "../escape": "1-1" })));
    await expect(pullMirror(t, "evil", await tmp())).rejects.toThrow(/outside its folder/);
  });

  it("lists every key under a prefix across pages, with XML escapes undone", async () => {
    objects.set("/bk/nomad/list/a&b", Buffer.from("1"));
    for (const n of ["c", "d", "e"]) objects.set(`/bk/nomad/list/${n}`, Buffer.from("1"));
    expect(await s3List(t, "nomad/list/")).toEqual(["nomad/list/a&b", "nomad/list/c", "nomad/list/d", "nomad/list/e"]);
  });
});
