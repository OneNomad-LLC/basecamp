import { randomBytes } from "node:crypto";
import { cpSync, readdirSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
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
import { routeHostname } from "../src/proxy/address.ts";
import { ensureBaseConfig } from "../src/proxy/caddy.ts";
import { readLogs } from "../src/logs/store.ts";
import { seedOrganisation, seedProject, seedServer, seedUser, withTestDb } from "./db.ts";
import { slowDescribe, slowIt } from "./slow.ts";

// Task 5.3 with the real builder and the spike's fixture (e2e/fixtures/nextjs-isr): version 1 is deployed and a page loaded through the
// proxy (its asset URLs carry ?dpl=<deployment id>), version 2 is deployed with a short skew window, and then, through the proxy, version 1's
// assets and an RSC request that carries version 1's id are answered by version 1 while unlabelled requests get version 2. After the window
// version 1 is gone and the same labelled requests get version 2.
// Slow (two Next.js builds): CAMP_SLOW_TESTS=1.

const fixture = resolve(import.meta.dirname, "../../../e2e/fixtures/nextjs-isr");
const CADDY_IMAGE = "caddy:2.11.2-alpine"; // keep in step with deploy.job.test.ts
const WINDOW_MS = 45_000;
const t = withTestDb();
const sfx = randomBytes(4).toString("hex");
const net = `nd-test-nextskew-${sfx}`;
const caddyName = `nd-test-caddy-sk-${sfx}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dirs: string[] = [];
const tags: string[] = [];
let appId = "";
let adminUrl = "";
let httpPort = 0;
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
  httpPort = await freePort();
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

slowDescribe("Next.js skew protection (task 5.3, real builder)", () => {
  slowIt("an open tab of version 1 keeps its assets and RSC payloads after version 2 is live, for the window; after it, version 2 answers", async () => {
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
    const dataDir = await mkdtemp(join(tmpdir(), `nd-nextskew-${sfx}-`));
    dirs.push(dataDir);
    const key = randomBytes(32);
    const ctx: DeployContext = {
      db: t.db, dataDir, encryptionKey: key, caddyAdminUrl: adminUrl, appsNetwork: net, caddyContainer: caddyName, graceMs: 500, stopTimeoutSeconds: 2, reach: defaultReach(),
      health: { intervalMs: 500, requestTimeoutMs: 5000, startupMs: 120_000 }, retention: false, skewWindowMs: WINDOW_MS,
    };

    /** Build and deploy one version of the fixture; `version` is baked in at build time so the two builds differ (their chunks have other names). */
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
      expect(built.configSnapshot).toMatchObject({ framework: "nextjs", skewId: id });
      await runDeploy(ctx, { payload: { deploymentId: id } }, new AbortController().signal);
      const live = (await t.db.select().from(deployment).where(eq(deployment.id, id)))[0]!;
      expect(live.status, JSON.stringify(live.failure)).toBe("live");
      return { id, host: await routeHostname(t.db, live) };
    }
    // fetch cannot set the Host header, and the proxy routes on it.
    const viaProxy = (host: string, path: string, headers: Record<string, string> = {}) => new Promise<{ status: number; body: string; dpl: string | undefined; location: string | undefined }>((resolve_, reject) => {
      const req = request({ host: "127.0.0.1", port: httpPort, path, headers: { host, ...headers }, agent: false }, (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => resolve_({ status: res.statusCode ?? 0, body, dpl: [res.headers["x-nextjs-deployment-id"]].flat()[0], location: res.headers.location }));
      });
      req.on("error", reject);
      req.setTimeout(20_000, () => req.destroy(new Error("timeout")));
      req.end();
    });
    /** Through Docker Desktop's published port a connection can reset for reasons unrelated to Caddy: try again. */
    const proxied = async (host: string, path: string, headers: Record<string, string> = {}) => {
      for (let i = 0; i < 10; i++) {
        const r = await viaProxy(host, path, headers).catch(() => undefined);
        if (r && r.status < 502) return r;
        await sleep(500);
      }
      throw new Error(`no answer through the proxy for ${path}`);
    };

    /** An RSC navigation to /isr: a bare one is redirected to the same path with the `_rsc` token Next computes, which is then followed (both with the same headers). */
    const rsc = async (host: string, headers: Record<string, string>) => {
      const first = await proxied(host, "/isr", { rsc: "1", ...headers });
      return first.status === 307 && first.location ? proxied(host, first.location, { rsc: "1", ...headers }) : first;
    };

    // Version 1, and a page loaded from it: its assets are stamped with its deployment id.
    const v1 = await deployVersion("v1");
    const page = await proxied(v1.host, "/isr");
    expect(page.status).toBe(200);
    const v1Assets = [...page.body.matchAll(/(?:src|href)="(\/_next\/static\/[^"]+\.js)\?dpl=([^"]+)"/g)].map((m) => ({ path: m[1]!, id: m[2]! }));
    expect(v1Assets.length).toBeGreaterThan(0);
    for (const a of v1Assets) expect(a.id).toBe(v1.id);
    const env1 = (await docker().getContainer(`nd-${v1.id}`).inspect()).Config.Env;
    expect(env1).toContain(`NEXT_DEPLOYMENT_ID=${v1.id}`);

    // Version 2, live, with version 1 kept for the window.
    const v2 = await deployVersion("v2");
    expect(v2.id).not.toBe(v1.id);
    expect(v2.host).toBe(v1.host);
    const host = v2.host;
    expect((await inspectContainer(`nd-${v1.id}`))?.running).toBe(true);
    expect((await readLogs({ dataDir, deploymentId: v2.id })).map((l) => l.text).join("\n")).toMatch(/previous version stays running for \d+ minutes? so browser tabs opened on it keep working/);

    // An asset only version 1 has (a chunk named for its content): version 2 itself does not have it.
    const v2Base = await (async () => { const i = await inspectContainer(`nd-${v2.id}`); const a = (defaultReach() === "published" ? i?.publishedAddress : i?.internalAddress)!; return `http://${a.host}:${a.port}`; })();
    const only1: { path: string; id: string }[] = [];
    for (const a of v1Assets) if ((await fetch(`${v2Base}${a.path}`)).status === 404) only1.push(a);
    expect(only1.length, "the two builds have different chunks").toBeGreaterThan(0);
    const a1 = only1[0]!;

    // Labelled with version 1's id (the query on assets): version 1 answers. Unlabelled: version 2 does not have it, so it is retried on version 1.
    expect((await proxied(host, `${a1.path}?dpl=${v1.id}`)).status).toBe(200);
    expect((await proxied(host, a1.path)).status).toBe(200);
    // An RSC navigation of an open version 1 tab carries the header: version 1 answers (told apart by the id header, not BUILD_ID).
    const rsc1 = await rsc(host, { rsc: "1", "x-deployment-id": v1.id });
    expect(rsc1.status).toBe(200);
    expect(rsc1.dpl).toBe(v1.id);
    expect(rsc1.body).toContain("v1");
    // Everything unlabelled is version 2's: a new visit.
    const fresh = await proxied(host, "/isr");
    expect(fresh.body).toContain("?dpl=" + v2.id);
    const rscNoLabel = await rsc(host, { rsc: "1" });
    expect(rscNoLabel.dpl).toBe(v2.id);
    expect((await rsc(host, { rsc: "1", "x-deployment-id": v2.id })).dpl).toBe(v2.id);

    // The window ends: version 1 is stopped and labelled requests fall through to version 2 (old tabs reload on their next navigation).
    for (let i = 0; i < 120 && (await inspectContainer(`nd-${v1.id}`)); i++) await sleep(1000);
    expect(await inspectContainer(`nd-${v1.id}`), "version 1 stops after the window").toBeUndefined();
    expect((await t.db.select().from(deployment).where(eq(deployment.id, v1.id)))[0]!.keptUntil).toBeNull();
    const after = await rsc(host, { rsc: "1", "x-deployment-id": v1.id });
    expect(after.dpl, "a request labelled with version 1's id now gets version 2").toBe(v2.id);
    expect((await proxied(host, `${a1.path}?dpl=${v1.id}`)).status).toBe(404);
    expect((await proxied(host, a1.path)).status).toBe(404);
  }, 1_500_000);
});
