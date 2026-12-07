import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { ApiException } from "@onenomad/schema/errors";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { routes } from "@onenomad/schema/routes/registry";
import { app, deployment, environment, project } from "../src/db/schema.ts";
import { docker } from "../src/docker/client.ts";
import { listContainers, removeContainer, runContainer } from "../src/docker/containers.ts";
import { DockerError } from "../src/docker/errors.ts";
import { buildImage, ensureImagePulled, listImages, removeImage } from "../src/docker/images.ts";
import { ensureNetwork, removeNetwork } from "../src/docker/networks.ts";
import { buildCacheVolume, ensureVolume, NEXT_CACHE_KIND, nextCacheVolume, removeVolume } from "../src/docker/volumes.ts";
import { realOps, removeAppOutsideDatabase, type TeardownOps } from "../src/projects/teardown.ts";
import { seedProject, seedServer } from "./db.ts";
import { withTestApp } from "./app.ts";

const t = withTestApp();
const rand = () => randomBytes(5).toString("hex");
const BASE = "busybox:1.36";

/** An app (and its production environment) straight in the database. */
async function seedApp(organisationId: string, slugs = { project: "shop", app: "web" }) {
  const server = await seedServer(t.db, organisationId);
  const p = await seedProject(t.db, organisationId);
  await t.db.update(project).set({ slug: slugs.project }).where(eq(project.id, p.id));
  const [a] = await t.db.insert(app).values({
    id: newId(idPrefixes.app), organisationId, projectId: p.id, serverId: server.id, name: slugs.app, slug: slugs.app, source: { type: "upload" },
    buildSettings: { builder: "auto", rootDirectory: ".", installCommand: null, buildCommand: null, startCommand: null },
  }).returning();
  const [env] = await t.db.insert(environment).values({ id: newId(idPrefixes.environment), organisationId, appId: a!.id, kind: "production", branch: null }).returning();
  return { project: p, app: a!, env: env! };
}

describe("removeAppOutsideDatabase: order and retry", () => {
  beforeEach(() => t.reset());

  it("goes routes, containers, images, volume, uploads, logs; a failure half-way stops there and a retry finishes", async () => {
    const owner = await t.signedInOwner();
    const s = await seedApp(owner.organisationId);
    const depId = newId(idPrefixes.deployment);
    await t.db.insert(deployment).values({ id: depId, organisationId: owner.organisationId, appId: s.app.id, environmentId: s.env.id, ref: "r", status: "live", actorType: "user", actorUserId: owner.userId });

    const calls: string[] = [];
    let imagesFail = true;
    const ops: TeardownOps = {
      listRoutes: async () => { calls.push("listRoutes"); return [{ hostname: "web.test", upstream: "x:1", deploymentId: depId }, { hostname: "other.test", upstream: "x:1", deploymentId: "dep_other" }]; },
      removeRoute: async (h) => { calls.push(`removeRoute ${h}`); },
      listContainers: async () => { calls.push("listContainers"); return [{ id: "c1" } as never]; },
      removeContainer: async (id) => { calls.push(`removeContainer ${id}`); },
      listImages: async () => {
        calls.push("listImages");
        if (imagesFail) throw new DockerError("docker_error", "boom");
        return [{ id: "i1" } as never];
      },
      removeImage: async (id) => { calls.push(`removeImage ${id}`); },
      removeVolume: async (n) => { calls.push(`removeVolume ${n}`); },
      deleteAppUploads: async () => { calls.push("deleteAppUploads"); },
      deleteLogs: async (target) => { calls.push(`deleteLogs ${target.deploymentId}`); },
    };
    const env = { dataDir: t.deps.config.dataDir, caddyAdminUrl: t.deps.config.caddyAdminUrl };

    const failure = await removeAppOutsideDatabase(t.deps.db, env, s.app.id, ops).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(ApiException);
    expect((failure as ApiException).error).toMatchObject({ status: 500, hint: expect.stringMatching(/delete it again/) });
    expect(calls).toEqual(["listRoutes", "removeRoute web.test", "listContainers", "removeContainer c1", "listImages"]);

    calls.length = 0;
    imagesFail = false;
    await removeAppOutsideDatabase(t.deps.db, env, s.app.id, ops);
    expect(calls).toEqual([
      "listRoutes", "removeRoute web.test", "listContainers", "removeContainer c1", "listImages", "removeImage i1",
      `removeVolume ${buildCacheVolume(s.app.id)}`, `removeVolume ${nextCacheVolume(s.app.id)}`, "deleteAppUploads", `deleteLogs ${depId}`,
    ]);
    // Nothing above touched the database: the rows are still there for the caller to remove.
    expect(await t.db.select().from(app).where(eq(app.id, s.app.id))).toHaveLength(1);
  });

  it("does not ask the proxy about an app with no deployments", async () => {
    const owner = await t.signedInOwner();
    const s = await seedApp(owner.organisationId);
    const calls: string[] = [];
    const ops = { ...realOps, listRoutes: async () => { calls.push("listRoutes"); return []; } };
    await removeAppOutsideDatabase(t.deps.db, { dataDir: t.deps.config.dataDir, caddyAdminUrl: t.deps.config.caddyAdminUrl }, s.app.id, ops);
    expect(calls).toEqual([]);
  });
});

describe("deleting an app removes its container, image and build cache from Docker", () => {
  const run = rand();
  const network = `nd-test-${run}`;
  const cleanup: Array<() => Promise<unknown>> = [];
  afterAll(async () => { for (const c of cleanup.reverse()) await c().catch(() => undefined); });

  it("removes ours and leaves another app's alone", async () => {
    const owner = await t.signedInOwner();
    const mine = await seedApp(owner.organisationId);
    const theirs = { appId: `app_${rand()}` };
    const dir = await mkdtemp(join(tmpdir(), "nd-teardown-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, "Dockerfile"), `FROM ${BASE}\nRUN echo ${run}\n`);
    await ensureImagePulled(BASE);
    await ensureNetwork(network);
    cleanup.push(() => removeNetwork(network));

    const tag = (who: string) => `nd-test/${who}-${run}:1`;
    for (const [who, owner_] of [["mine", { appId: mine.app.id }], ["theirs", theirs]] as const) {
      await buildImage({ contextDir: dir, tag: tag(who), owner: owner_ });
      cleanup.push(() => removeImage(tag(who), { force: true }));
      const id = await runContainer({ image: tag(who), name: `nd-test-${who}-${rand()}`, owner: owner_, network, command: ["sleep", "300"] });
      cleanup.push(() => removeContainer(id, { force: true }));
    }
    await docker().createVolume({ Name: buildCacheVolume(mine.app.id) });
    cleanup.push(() => docker().getVolume(buildCacheVolume(mine.app.id)).remove());
    // A Next.js app's cache volume (task 5.2) goes with the app; another app's stays.
    await ensureVolume(nextCacheVolume(mine.app.id), { appId: mine.app.id }, NEXT_CACHE_KIND);
    await ensureVolume(nextCacheVolume(theirs.appId), theirs, NEXT_CACHE_KIND);
    cleanup.push(() => removeVolume(nextCacheVolume(mine.app.id)), () => removeVolume(nextCacheVolume(theirs.appId)));
    expect(await listContainers({ appId: mine.app.id })).toHaveLength(1);
    expect(await listImages({ appId: mine.app.id })).toHaveLength(1);

    const res = await t.call(routes.appsDelete, { as: owner, params: { project: "shop", app: "web" } });
    expect(res.statusCode).toBe(200);

    expect(await listContainers({ appId: mine.app.id })).toHaveLength(0);
    expect(await listImages({ appId: mine.app.id })).toHaveLength(0);
    await expect(docker().getVolume(buildCacheVolume(mine.app.id)).inspect()).rejects.toMatchObject({ statusCode: 404 });
    await expect(docker().getVolume(nextCacheVolume(mine.app.id)).inspect()).rejects.toMatchObject({ statusCode: 404 });
    await expect(docker().getVolume(nextCacheVolume(theirs.appId)).inspect()).resolves.toBeDefined();
    expect(await listContainers(theirs)).toHaveLength(1);
    expect(await listImages(theirs)).toHaveLength(1);
    expect(await t.db.select().from(app).where(eq(app.id, mine.app.id))).toHaveLength(0);
  }, 240_000);
});
