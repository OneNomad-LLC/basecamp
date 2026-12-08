import { randomBytes } from "node:crypto";
import { cpSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect } from "vitest";
import { create } from "tar";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { buildCacheVolume, nextCacheVolume, removeVolume } from "../src/docker/volumes.ts";
import { runBuild, imageTag } from "../src/build/build.job.ts";
import { uploadPath } from "../src/build/upload.ts";
import { app, deployment, environment, sourceUpload } from "../src/db/schema.ts";
import { docker } from "../src/docker/client.ts";
import { inspectContainer, listContainers, removeContainer } from "../src/docker/containers.ts";
import { ensureImagePulled, removeImage } from "../src/docker/images.ts";
import { ensureNetwork, removeNetwork } from "../src/docker/networks.ts";
import { runDeploy, defaultReach, type DeployContext } from "../src/deploy/deploy.job.ts";
import { ensureBaseConfig } from "../src/proxy/caddy.ts";
import { removeAppOutsideDatabase } from "../src/projects/teardown.ts";
import { seedOrganisation, seedProject, seedServer, seedUser, withTestDb } from "./db.ts";
import { slowDescribe, slowIt } from "./slow.ts";

// Task 5.2 with the real builder and the spike's fixture (e2e/fixtures/nextjs-isr): version 1 is deployed, a data-cache page and an
// optimised image are requested, version 2 is deployed (a new build, new chunks), and then version 2 serves version 1's fetched data
// and an image-cache HIT, while its rendered ISR page is its own and every chunk it links to exists.
// Slow (two Next.js builds): CAMP_SLOW_TESTS=1.

const fixture = resolve(import.meta.dirname, "../../../e2e/fixtures/nextjs-isr");
const CADDY_IMAGE = "caddy:2.11.2-alpine"; // keep in step with deploy.job.test.ts
const t = withTestDb();
const sfx = randomBytes(4).toString("hex");
const net = `nd-test-nextcaches-${sfx}`;
const caddyName = `nd-test-caddy-nc-${sfx}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dirs: string[] = [];
const tags: string[] = [];
let appId = "";
let adminUrl = "";
let caddyId = "";

const freePort = () => new Promise<number>((resolve_, reject) => {
  const s = createServer();
  s.once("error", reject);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address() as { port: number }; s.close(() => resolve_(port)); });
});

beforeEach(() => t.reset());
beforeAll(async () => {
  if (!["1", "true"].includes(process.env.CAMP_SLOW_TESTS ?? "")) return;
  const adminPort = await freePort();
  const httpPort = await freePort();
  adminUrl = `http://127.0.0.1:${adminPort}`;
  await ensureImagePulled(CADDY_IMAGE);
  await ensureNetwork(net);
  const config = JSON.stringify({ admin: { listen: "0.0.0.0:2019", origins: [`127.0.0.1:${adminPort}`] } });
  const c = await docker().createContainer({
    name: caddyName, Image: CADDY_IMAGE, Cmd: ["sh", "-c", `echo '${config}' > /c.json && exec caddy run --config /c.json`],
    ExposedPorts: { "2019/tcp": {}, "80/tcp": {} },
    HostConfig: { NetworkMode: net, PortBindings: { "2019/tcp": [{ HostIp: "127.0.0.1", HostPort: String(adminPort) }], "80/tcp": [{ HostIp: "127.0.0.1", HostPort: String(httpPort) }] } },
  });
  caddyId = c.id;
  await c.start();
  for (let i = 0; i < 300; i++) {
    if (await fetch(`${adminUrl}/config/`, { headers: { origin: adminUrl } }).then((r) => r.ok, () => false)) break;
    await sleep(100);
  }
  await ensureBaseConfig({ adminUrl });
}, 180_000);

afterAll(async () => {
  if (appId) {
    for (const c of await listContainers({ appId }).catch(() => [])) await removeContainer(c.id, { force: true }).catch(() => undefined);
    await removeVolume(nextCacheVolume(appId)).catch(() => undefined);
    await removeVolume(buildCacheVolume(appId)).catch(() => undefined);
  }
  if (caddyId) await docker().getContainer(caddyId).remove({ force: true }).catch(() => undefined);
  for (const tag of tags) await removeImage(tag, { force: true }).catch(() => undefined);
  await removeNetwork(net).catch(() => undefined);
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

slowDescribe("Next.js caches across a redeploy (task 5.2, real builder)", () => {
  slowIt("version 2 serves version 1's fetched data and optimised image from cache, and its own rendered ISR page", async () => {
    const org = await seedOrganisation(t.db);
    const user = await seedUser(t.db, org.id, "x", { isOwner: true });
    const server = await seedServer(t.db, org.id);
    const project = await seedProject(t.db, org.id);
    appId = newId(idPrefixes.app);
    await t.db.insert(app).values({
      id: appId, organisationId: org.id, projectId: project.id, serverId: server.id, name: "Isr", slug: "isr", source: { type: "upload" },
      buildSettings: { builder: "auto", rootDirectory: ".", installCommand: null, buildCommand: null, startCommand: null },
    });
    const envId = newId(idPrefixes.environment);
    await t.db.insert(environment).values({ id: envId, organisationId: org.id, appId, kind: "production" });
    const dataDir = await mkdtemp(join(tmpdir(), `nd-nextcaches-${sfx}-`));
    dirs.push(dataDir);
    const reach = defaultReach();
    const key = randomBytes(32);
    const ctx: DeployContext = {
      db: t.db, dataDir, encryptionKey: key, caddyAdminUrl: adminUrl, appsNetwork: net, caddyContainer: caddyName, graceMs: 500, stopTimeoutSeconds: 2, reach,
      health: { intervalMs: 500, requestTimeoutMs: 5000, startupMs: 120_000 }, retention: false,
    };

    /** Build and deploy one version of the fixture; `version` is baked in at build time (NEXT_PUBLIC_VERSION) so the two builds differ. */
    async function deployVersion(version: string) {
      const src = await mkdtemp(join(tmpdir(), `nd-nextsrc-${sfx}-`));
      dirs.push(src);
      cpSync(fixture, src, { recursive: true });
      writeFileSync(join(src, ".env.production"), `NEXT_PUBLIC_VERSION=${version}\n`);
      const uploadId = newId(idPrefixes.sourceUpload);
      await mkdir(join(dataDir, "uploads"), { recursive: true });
      await create({ gzip: true, file: uploadPath(dataDir, uploadId), cwd: src }, readdirSync(src));
      await t.db.insert(sourceUpload).values({ id: uploadId, organisationId: org.id, appId, storagePath: `uploads/${uploadId}.tar.gz`, sizeBytes: 1 });
      const id = newId(idPrefixes.deployment);
      await t.db.insert(deployment).values({
        id, organisationId: org.id, appId, environmentId: envId, ref: uploadId, sourceUploadId: uploadId, status: "queued", actorType: "user", actorUserId: user.id,
      });
      tags.push(imageTag(appId, id));
      await runBuild({ db: t.db, dataDir, encryptionKey: key }, { payload: { deploymentId: id } }, new AbortController().signal);
      const built = (await t.db.select().from(deployment).where(eq(deployment.id, id)))[0]!;
      expect(built.status, JSON.stringify(built.failure)).toBe("starting");
      expect(built.configSnapshot).toMatchObject({ framework: "nextjs" });
      await runDeploy(ctx, { payload: { deploymentId: id } }, new AbortController().signal);
      const live = (await t.db.select().from(deployment).where(eq(deployment.id, id)))[0]!;
      expect(live.status, JSON.stringify(live.failure)).toBe("live");
      const info = await inspectContainer(`nd-${id}`);
      const address = (reach === "published" ? info?.publishedAddress : info?.internalAddress)!;
      return { id, base: `http://${address.host}:${address.port}` };
    }
    const text = async (url: string, headers: Record<string, string> = {}) => {
      for (let i = 0; i < 20; i++) {
        const r = await fetch(url, { headers }).catch(() => undefined);
        if (r && r.status < 500) return { status: r.status, body: await r.text(), cache: r.headers.get("x-nextjs-cache") };
        await sleep(500);
      }
      throw new Error(`no answer from ${url}`);
    };
    /** The version a rendered /isr page was built from: the badge is a client component, so it also names the chunk the page links to. */
    const versionOf = (html: string) => html.match(/id="badge">(v\d)</)?.[1];
    const image = async (base: string) => {
      const r = await fetch(`${base}/_next/image?url=%2Fsample.png&w=384&q=75`, { headers: { accept: "image/webp" } });
      await r.arrayBuffer();
      return { status: r.status, cache: r.headers.get("x-nextjs-cache") };
    };

    // Version 1: warm both caches.
    const v1 = await deployVersion("v1");
    const data1 = (await text(`${v1.base}/data`)).body.match(/fetched ([^<]+)</)?.[1];
    expect(data1).toBeTruthy();
    expect((await image(v1.base)).status).toBe(200);
    expect((await image(v1.base)).cache).toBe("HIT");
    expect(versionOf((await text(`${v1.base}/isr`)).body)).toBe("v1");

    // Version 2: a different build, the same volume.
    const v2 = await deployVersion("v2");
    expect(v2.id).not.toBe(v1.id);
    const data2 = (await text(`${v2.base}/data`)).body.match(/fetched ([^<]+)</)?.[1];
    expect(data2, "the data cache of version 1 is served by version 2").toBe(data1);
    expect(await image(v2.base), "the first image request of version 2 is already a hit").toMatchObject({ status: 200, cache: "HIT" });

    // The rendered ISR page is version 2's own, and every script and stylesheet it links to exists (no 404 chunks).
    const isr = await text(`${v2.base}/isr`);
    expect(versionOf(isr.body)).toBe("v2");
    const assets = [...isr.body.matchAll(/(?:src|href)="(\/_next\/static\/[^"]+)"/g)].map((m) => m[1]!);
    expect(assets.length).toBeGreaterThan(0);
    for (const a of assets) expect((await fetch(`${v2.base}${a}`)).status, a).toBe(200);

    // One volume for the app, mounted by the live version at the image's working directory; the route-cache is not mounted.
    const mounts = (await docker().getContainer(`nd-${v2.id}`).inspect()).Mounts;
    expect(mounts.map((m) => [m.Name, m.Destination])).toEqual([[nextCacheVolume(appId), "/app/.next/cache"]]);

    // Deleting the app removes the volume.
    await removeAppOutsideDatabase(t.db, { dataDir, caddyAdminUrl: adminUrl }, appId);
    await expect(docker().getVolume(nextCacheVolume(appId)).inspect()).rejects.toMatchObject({ statusCode: 404 });
    expect(existsSync(dataDir)).toBe(true);
  }, 1_500_000);
});
