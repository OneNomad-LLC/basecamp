import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bucketObjectListSchema, bucketObjectUrlSchema } from "@onenomad/schema/entities/bucket";
import { routes } from "@onenomad/schema/routes/registry";
import { ensureGarage, platformKeyOf } from "../src/buckets/garage.ts";
import { s3Fetch } from "../src/buckets/sigv4.ts";
import { bucket } from "../src/db/schema.ts";
import { defaultReach } from "../src/deploy/deploy.job.ts";
import { garageAddress, removeGarageObjects } from "../src/docker/garage.ts";
import { ensureImagePulled } from "../src/docker/images.ts";
import { ensureNetwork, removeNetwork } from "../src/docker/networks.ts";
import { GARAGE_IMAGE } from "../src/docker/garage.ts";
import { withTestApp, type Credentials } from "./app.ts";
import { seedDeployable } from "./deploy-seed.ts";

// The file browser against a real Garage (task 6.7): the server's own key lists, signs and deletes. An upload and a download go through the signed
// addresses the routes make, sent to Garage the way a browser sends them to the public name (same Host header, so the signature holds).
// Needs Docker; the first run pulls Garage.
const t = withTestApp();
const sfx = randomBytes(4).toString("hex");
const suffix = `ob${sfx}`;
const net = `nd-test-objects-${sfx}`;
let owner: Credentials;
const params = { bucket: "files" };

/** Sends a signed address's request to Garage's S3 port, with the name it was signed for as Host. */
const send = (signed: string, method: "GET" | "PUT", body?: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
  const u = new URL(signed);
  garageAddress(suffix, net, defaultReach()).then((a) => {
    const s3 = new URL(a!.s3Url);
    const req = request({ host: s3.hostname, port: s3.port, path: u.pathname + u.search, method, headers: { host: u.host, ...(body === undefined ? {} : { "content-length": String(Buffer.byteLength(body)) }) }, agent: false }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on("error", reject);
    req.end(body);
  }, reject);
});

beforeAll(async () => {
  await ensureImagePulled(GARAGE_IMAGE);
  await ensureNetwork(net);
  Object.assign(t.deps.config, { appsNetwork: net, garageSuffix: suffix });
  owner = await t.signedInOwner();
  await seedDeployable(t.db, owner.organisationId, { projectSlug: "shop", appSlug: "web" });
  const ops = await ensureGarage(t.deps);
  const alias = "nd-objectsfiletest";
  const garageId = await ops.createBucket(alias);
  await t.db.insert(bucket).values({ id: "bkt_aaaaaaaaaaaaaaaaaaaaaaaaaa", organisationId: owner.organisationId, name: "files", alias, garageId, status: "running", actorType: "user", actorUserId: owner.userId });
}, 300_000);

afterAll(async () => {
  await removeGarageObjects(suffix).catch(() => undefined);
  await removeNetwork(net).catch(() => undefined);
}, 120_000);

describe("the file browser on Garage", () => {
  it("uploads through a signed address, lists it by folder, downloads it, and deletes it", async () => {
    const up = bucketObjectUrlSchema.parse((await t.call(routes.storageBucketsObjectsUpload, { as: owner, params, body: { key: "photos/2026/cat 1.txt" } })).json());
    expect((await send(up.url, "PUT", "meow")).status).toBe(200);
    await send(bucketObjectUrlSchema.parse((await t.call(routes.storageBucketsObjectsUpload, { as: owner, params, body: { key: "top.txt" } })).json()).url, "PUT", "top");

    const top = bucketObjectListSchema.parse((await t.call(routes.storageBucketsObjectsList, { as: owner, params })).json());
    expect(top).toMatchObject({ prefix: "", folders: ["photos/"], nextCursor: null });
    expect(top.items.map((i) => [i.key, i.size])).toEqual([["top.txt", 3]]);
    const inner = bucketObjectListSchema.parse((await t.call(routes.storageBucketsObjectsList, { as: owner, params, query: { prefix: "photos/2026/" } })).json());
    expect(inner.items.map((i) => [i.key, i.size])).toEqual([["photos/2026/cat 1.txt", 4]]);

    const down = bucketObjectUrlSchema.parse((await t.call(routes.storageBucketsObjectsDownload, { as: owner, params, query: { key: "photos/2026/cat 1.txt" } })).json());
    expect(await send(down.url, "GET")).toEqual({ status: 200, body: "meow" });
    // An address signed for one key does not open another.
    expect((await send(down.url.replace("cat%201", "top"), "GET")).status).toBe(403);

    const dry = await t.call(routes.storageBucketsObjectsDelete, { as: owner, params, body: { key: "top.txt" }, query: { dryRun: true } });
    expect(dry.json().wouldDo[0].detail).toEqual({ bytes: 3 });
    expect((await t.call(routes.storageBucketsObjectsDelete, { as: owner, params, body: { key: "top.txt" } })).statusCode).toBe(200);
    expect((await t.call(routes.storageBucketsObjectsDelete, { as: owner, params, body: { key: "top.txt" } })).statusCode).toBe(404);
    expect((await t.call(routes.storageBucketsObjectsDownload, { as: owner, params, query: { key: "top.txt" } })).statusCode).toBe(404);
  }, 120_000);

  it("pages a large folder with the cursor, and the platform key is the same on every call", async () => {
    const ops = await ensureGarage(t.deps);
    const key = platformKeyOf(t.deps.key);
    const c = await ops.platformCredentials((await t.db.select().from(bucket))[0]!.garageId!);
    expect(c.accessKeyId).toBe(key.accessKeyId);
    const a = await (await garageAddress(suffix, net, defaultReach()))!;
    for (let i = 0; i < 7; i++) await s3Fetch(a.s3Url, c, { method: "PUT", path: `/nd-objectsfiletest/many/f${i}.txt`, body: String(i) });
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let pages = 0; pages < 10; pages++) {
      const page = bucketObjectListSchema.parse((await t.call(routes.storageBucketsObjectsList, { as: owner, params, query: { prefix: "many/", limit: 3, ...(cursor ? { cursor } : {}) } })).json());
      seen.push(...page.items.map((i) => i.key));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(seen).toEqual(Array.from({ length: 7 }, (_u, i) => `many/f${i}.txt`));
  }, 120_000);
});
