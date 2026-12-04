import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { backupGarage, restoreGarage } from "../src/buckets/backup.ts";
import { ensureGarage } from "../src/buckets/garage.ts";
import { GARAGE_REGION, type GarageOps } from "../src/buckets/garage-ops.ts";
import { s3Fetch, type S3Credentials } from "../src/buckets/sigv4.ts";
import { defaultReach } from "../src/deploy/deploy.job.ts";
import { garageAddress, garageNames, garageState, removeGarageObjects } from "../src/docker/garage.ts";
import { ensureNetwork, removeNetwork } from "../src/docker/networks.ts";

// The storage backup against a real Garage (task 6.5): a mirror of its metadata snapshot and blocks is made, updated in place (only new blocks are copied,
// removed ones go), and put back into empty volumes, after which the same key reads the same object. Needs Docker; Garage's image is pulled on the first run.
const sfx = randomBytes(3).toString("hex");
const suffix = `gb${sfx}`;
const net = `nd-test-gb-${sfx}`;
const deps = { key: randomBytes(32), config: { appsNetwork: net, garageSuffix: suffix } };
const dirs: string[] = [];
let ops: GarageOps;
let s3Url = "";
let creds: S3Credentials;
let bucketId = "";

const reach = () => garageAddress(suffix, net, defaultReach());
const put = (key: string, body: Buffer) => s3Fetch(s3Url, creds, { method: "PUT", path: `/nd-bk/${key}`, body });
const get = (key: string) => s3Fetch(s3Url, creds, { method: "GET", path: `/nd-bk/${key}` });
const mirror = async () => (await mkdtemp(join(tmpdir(), `nd-gbk-${sfx}-`))).toString();
const blocksIn = async (dir: string) => (await readdir(join(dir, "data"), { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).length;

beforeAll(async () => {
  await ensureNetwork(net);
  ops = await ensureGarage(deps);
  s3Url = (await reach())!.s3Url;
  bucketId = await ops.createBucket("nd-bk");
  const k = await ops.createKey("test");
  await ops.allowKey(bucketId, k.accessKeyId);
  creds = { accessKeyId: k.accessKeyId, secret: k.secret, region: GARAGE_REGION };
}, 240_000);

afterAll(async () => {
  await removeGarageObjects(suffix).catch(() => undefined);
  await removeNetwork(net).catch(() => undefined);
  for (const d of dirs) await rm(d, { recursive: true, force: true });
}, 120_000);

describe("backing up Garage", () => {
  const big = randomBytes(3 * 1024 * 1024 + 123); // several 1 MiB blocks
  const small = Buffer.from("hello from the first object");

  it("mirrors the metadata snapshot, the node identity and every block, and a second run copies nothing", async () => {
    expect((await put("big.bin", big)).status).toBe(200);
    expect((await put("a/small.txt", small)).status).toBe(200);
    const dir = await mirror();
    dirs.push(dir);

    const first = (await backupGarage(dir, { suffix }))!;
    expect(first.snapshot).toMatch(/^\d{4}-\d{2}-\d{2}/);
    expect(first.blocks).toBeGreaterThanOrEqual(4);
    expect(first.newBlocks).toBe(first.blocks);
    for (const f of ["meta/db.lmdb/data.mdb", "meta/node_key", "meta/cluster_layout", "MANIFEST.json"]) expect(existsSync(join(dir, f)), f).toBe(true);
    expect(await blocksIn(dir)).toBe(first.blocks);

    const second = (await backupGarage(dir, { suffix }))!;
    expect(second).toMatchObject({ blocks: first.blocks, newBlocks: 0, bytesCopied: 0 });
  }, 240_000);

  it("copies only what is new, and drops the blocks of what was deleted", async () => {
    const dir = await mirror();
    dirs.push(dir);
    const before = (await backupGarage(dir, { suffix }))!;
    expect((await put("more.bin", randomBytes(2 * 1024 * 1024 + 7))).status).toBe(200);
    const grown = (await backupGarage(dir, { suffix }))!;
    expect(grown.newBlocks).toBeGreaterThanOrEqual(2);
    expect(grown.blocks).toBe(before.blocks + grown.newBlocks);
    // Garage frees a deleted object's blocks only after a delay of minutes, so a block it no longer has is made up: a file the mirror holds that the volume does not.
    await mkdir(join(dir, "data", "zz", "zz"), { recursive: true });
    await writeFile(join(dir, "data", "zz", "zz", "stale-block"), "gone from Garage");
    const pruned = (await backupGarage(dir, { suffix }))!;
    expect(pruned).toMatchObject({ blocks: grown.blocks, newBlocks: 0 });
    expect(existsSync(join(dir, "data", "zz", "zz", "stale-block"))).toBe(false);
    expect(await blocksIn(dir)).toBe(grown.blocks);
  }, 300_000);

  it("puts it back into empty volumes: same node, same key, same objects", async () => {
    const dir = await mirror();
    dirs.push(dir);
    await backupGarage(dir, { suffix });
    const names = garageNames(suffix);
    await removeGarageObjects(suffix); // container and both volumes: the storage is gone
    expect(await garageState(suffix)).toBeUndefined();
    await expect(restoreGarage(await mirror(), { suffix })).rejects.toThrow(/not a complete storage backup/);

    await restoreGarage(dir, { suffix });
    expect(await garageState(suffix)).toBeUndefined(); // restoring does not start it
    ops = await ensureGarage(deps);
    s3Url = (await reach())!.s3Url;
    const back = await get("big.bin");
    expect(back.status).toBe(200);
    expect(Buffer.from(await back.arrayBuffer()).equals(big)).toBe(true);
    expect((await (await get("a/small.txt")).text())).toBe("hello from the first object");
    expect((await ops.usage(bucketId)).objects).toBeGreaterThanOrEqual(2);
    expect(names.container).toBe(`nd-garage-${suffix}`);
  }, 300_000);

  it("has nothing to back up before the first bucket", async () => {
    expect(await backupGarage(await mirror(), { suffix: `none${sfx}` })).toBeNull();
  });
});
