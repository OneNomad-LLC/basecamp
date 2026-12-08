import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deploymentSchema, deploymentStepNames, type StoredStep } from "@onenomad/schema/entities/deployment";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { seedOrganisation, seedProject, seedServer, seedUser, withTestDb } from "../../test/db.ts";
import { toDeployment } from "../api/deployments.ts";
import { app, deployment, environment, project } from "../db/schema.ts";
import { docker } from "../docker/client.ts";
import { listContainers, removeContainer, runContainer } from "../docker/containers.ts";
import { buildImage, ensureImagePulled, inspectImage, removeImage } from "../docker/images.ts";
import { ensureNetwork, removeNetwork } from "../docker/networks.ts";
import { applyRetention, applyRetentionEverywhere, KEEP_PREVIOUS_LIVE_DEPLOYMENTS, planRetention, wasLive } from "./retention.ts";

// Real Docker for the images (one small image, many tags: removing a tag is what retention does) and a real
// Postgres for the rows. Nothing here needs Caddy.
const BASE = "busybox:1.36";
const t = withTestDb();
const sfx = randomBytes(4).toString("hex");
const repo = `nd-test/retention-${sfx}`;
const baseTag = `${repo}:base`;
const net = `nd-test-ret-${sfx}`;
const tags = new Set<string>();
const appIds: string[] = [];
let dataDir = "";

interface Seeded { orgId: string; userId: string; appId: string; envId: string }

async function seedEnv(): Promise<Seeded> {
  const org = await seedOrganisation(t.db);
  const user = await seedUser(t.db, org.id, "x", { isOwner: true });
  const server = await seedServer(t.db, org.id);
  const proj = await seedProject(t.db, org.id);
  await t.db.update(project).set({ slug: "proj" }).where(eq(project.id, proj.id));
  const appId = newId(idPrefixes.app);
  await t.db.insert(app).values({
    id: appId, organisationId: org.id, projectId: proj.id, serverId: server.id, name: "Web", slug: `web${randomBytes(3).toString("hex")}`, port: 3000, healthCheckPath: "/",
    source: { type: "upload" }, buildSettings: { builder: "auto", rootDirectory: ".", installCommand: null, buildCommand: null, startCommand: null },
  });
  const envId = newId(idPrefixes.environment);
  await t.db.insert(environment).values({ id: envId, organisationId: org.id, appId, kind: "production" });
  appIds.push(appId);
  return { orgId: org.id, userId: user.id, appId, envId };
}

/** A fresh tag on the shared image, named like the build job names them. */
async function newTag(): Promise<string> {
  const id = newId(idPrefixes.deployment);
  const tag = `${repo}:${id}`;
  await docker().getImage(baseTag).tag({ repo, tag: id });
  tags.add(tag);
  return tag;
}
const exists = async (tag: string) => !!(await inspectImage(tag));

const steps = (switchStatus: StoredStep["status"]): StoredStep[] =>
  deploymentStepNames.map((name) => ({ name, status: name === "switch_traffic" ? switchStatus : "succeeded", startedAt: null, finishedAt: null }));

let clockMs = Date.parse("2026-01-01T00:00:00Z");
/** Rows are created in the order called: each is a minute newer. `wentLive` rows get a finish time, as the switch sets it. */
async function seedRow(s: Seeded, status: "live" | "superseded" | "failed" | "cancelled" | "starting" | "checking", opts: { image?: string | null; neverLive?: boolean } = {}) {
  const id = newId(idPrefixes.deployment);
  const image = opts.image === undefined ? await newTag() : opts.image;
  const at = new Date((clockMs += 60_000));
  const wentLive = (status === "live" || status === "superseded") && !opts.neverLive;
  await t.db.insert(deployment).values({
    id, organisationId: s.orgId, appId: s.appId, environmentId: s.envId, ref: "ref", image, status,
    steps: steps(wentLive ? "succeeded" : status === "superseded" ? "skipped" : "pending"),
    actorType: "user", actorUserId: s.userId, createdAt: at, startedAt: at, finishedAt: status === "starting" || status === "checking" ? null : at,
  });
  return { id, image };
}
const row = async (id: string) => (await t.db.select().from(deployment).where(eq(deployment.id, id)))[0]!;
const quiet = () => { const warnings: { message: string; detail: Record<string, unknown> }[] = []; return { warnings, warn: (message: string, detail: Record<string, unknown>) => { warnings.push({ message, detail }); } }; };

beforeAll(async () => {
  await ensureImagePulled(BASE);
  dataDir = await mkdtemp(join(tmpdir(), `nd-retention-${sfx}-`));
  await mkdir(join(dataDir, "ctx"));
  await writeFile(join(dataDir, "ctx", "Dockerfile"), `FROM ${BASE}\nCMD ["sleep","600"]\n`);
  await buildImage({ contextDir: join(dataDir, "ctx"), tag: baseTag, owner: { appId: `app_ret${sfx}` } });
}, 120_000);
afterAll(async () => {
  for (const appId of appIds) for (const c of await listContainers({ appId }).catch(() => [])) await removeContainer(c.id, { force: true }).catch(() => undefined);
  for (const tag of tags) await removeImage(tag, { force: true }).catch(() => undefined);
  await removeImage(baseTag, { force: true }).catch(() => undefined);
  await removeNetwork(net).catch(() => undefined);
  await rm(dataDir, { recursive: true, force: true });
}, 60_000);
beforeEach(() => t.reset());

describe("what is kept", () => {
  it("twelve deployments: keeps the ten most recent that were live, plus the live one; removes the older, the failed and the cancelled", async () => {
    expect(KEEP_PREVIOUS_LIVE_DEPLOYMENTS).toBe(10);
    const s = await seedEnv();
    const superseded: { id: string; image: string | null }[] = [];
    for (let i = 0; i < 11; i++) superseded.push(await seedRow(s, "superseded"));
    const failed = await seedRow(s, "failed");
    const cancelled = await seedRow(s, "cancelled");
    const neverLive = await seedRow(s, "superseded", { neverLive: true });
    const live = await seedRow(s, "live");

    const { warnings, warn } = quiet();
    const r = await applyRetention(t.db, { environmentId: s.envId }, { warn });
    expect(warnings).toEqual([]);

    // The oldest of the eleven earlier ones is the only one of them to go.
    const oldest = superseded[0]!;
    expect(await exists(oldest.image!)).toBe(false);
    expect((await row(oldest.id)).image).toBeNull();
    for (const kept of superseded.slice(1)) {
      expect(await exists(kept.image!), kept.id).toBe(true);
      expect((await row(kept.id)).image).toBe(kept.image);
    }
    // A failed, cancelled or never-live deployment can never be rolled back to.
    for (const gone of [failed, cancelled, neverLive]) {
      expect(await exists(gone.image!), gone.id).toBe(false);
      expect((await row(gone.id)).image).toBeNull();
    }
    expect(await exists(live.image!)).toBe(true);
    expect(r.removedImages.sort()).toEqual([oldest.image, failed.image, cancelled.image, neverLive.image].sort());
    expect(r.clearedDeployments.sort()).toEqual([oldest.id, failed.id, cancelled.id, neverLive.id].sort());
    expect(r.failures).toEqual([]);

    // Marked rows still satisfy the public entity, as the API maps them.
    expect(deploymentSchema.safeParse(toDeployment(await row(oldest.id), { url: null, logs: true, environmentKind: "production", actors: { users: new Map(), tokens: new Map() } })).success).toBe(true);

    // Running it again changes nothing.
    const again = await applyRetention(t.db, { environmentId: s.envId }, { warn });
    expect(again).toEqual({ removedImages: [], clearedDeployments: [], failures: [], inUse: [] });
  }, 90_000);

  it("keeps as many earlier versions as the app's own setting says", async () => {
    const s = await seedEnv();
    await t.db.update(app).set({ rollbackVersionsKept: 2 }).where(eq(app.id, s.appId));
    const old = [await seedRow(s, "superseded"), await seedRow(s, "superseded"), await seedRow(s, "superseded")];
    await seedRow(s, "live");
    const r = await applyRetention(t.db, { environmentId: s.envId }, quiet());
    expect(r.removedImages).toEqual([old[0]!.image]);
  }, 60_000);

  it("keeps the image of a deployment still starting or checking", async () => {
    const s = await seedEnv();
    const starting = await seedRow(s, "starting");
    const checking = await seedRow(s, "checking");
    await applyRetention(t.db, { environmentId: s.envId }, quiet());
    expect(await exists(starting.image!)).toBe(true);
    expect(await exists(checking.image!)).toBe(true);
  });

  it("counts images, not rows: a rollback row sharing an old image keeps it, even for a row that is otherwise over the limit", async () => {
    const s = await seedEnv();
    const old = await seedRow(s, "superseded"); // the oldest of twelve
    for (let i = 0; i < 10; i++) await seedRow(s, "superseded");
    const rolledBack = await seedRow(s, "live", { image: old.image }); // a rollback to `old`: same image
    const failedRollback = await seedRow(s, "failed", { image: old.image }); // a failed attempt to use it, too
    void failedRollback;
    const r = await applyRetention(t.db, { environmentId: s.envId }, quiet());
    expect(r.removedImages).not.toContain(old.image);
    expect(await exists(old.image!)).toBe(true);
    expect((await row(old.id)).image).toBe(old.image); // not marked: its image is still there, and in use
    expect((await row(rolledBack.id)).image).toBe(old.image);
  }, 60_000);

  it("never removes an image a container still uses: leaves it and the row as they are, and removes it at the next sweep", async () => {
    const s = await seedEnv();
    const old = await seedRow(s, "superseded");
    for (let i = 0; i < 10; i++) await seedRow(s, "superseded");
    await seedRow(s, "live");
    const name = `nd-test-ret-${sfx}`;
    await ensureNetwork(net);
    await runContainer({ image: old.image!, name, owner: { appId: s.appId, deploymentId: old.id }, network: net, port: 3000, restart: "no" });

    const first = quiet();
    const r = await applyRetention(t.db, { environmentId: s.envId }, { warn: first.warn });
    expect(r.inUse).toEqual([old.image]);
    expect(r.removedImages).toEqual([]);
    expect(r.failures).toEqual([]);
    expect(first.warnings).toEqual([]); // routine, not an error
    expect(await exists(old.image!)).toBe(true);
    expect((await row(old.id)).image).toBe(old.image);

    await removeContainer(name, { force: true });
    const second = await applyRetention(t.db, { environmentId: s.envId }, quiet());
    expect(second.removedImages).toEqual([old.image]);
    expect(await exists(old.image!)).toBe(false);
    expect((await row(old.id)).image).toBeNull();
  }, 90_000);
});

describe("failure handling", () => {
  it("an image that is already gone counts as removed", async () => {
    const s = await seedEnv();
    const failed = await seedRow(s, "failed");
    await removeImage(failed.image!);
    expect(await exists(failed.image!)).toBe(false);
    const { warnings, warn } = quiet();
    const r = await applyRetention(t.db, { environmentId: s.envId }, { warn });
    expect(warnings).toEqual([]);
    expect(r.removedImages).toEqual([failed.image]);
    expect((await row(failed.id)).image).toBeNull();
  });

  it("B15: the environment's row lock is not held while images are removed, so a switch or a rollback is never held up by Docker", async () => {
    const s = await seedEnv();
    const old = await seedRow(s, "failed");
    let tookLock = false;
    await applyRetention(t.db, { environmentId: s.envId }, {
      removeImage: async (ref) => {
        // A second session asks for the lock at once, without waiting: it fails if retention still holds it.
        await t.db.transaction(async (tx) => {
          await tx.select({ id: environment.id }).from(environment).where(eq(environment.id, s.envId)).for("update", { noWait: true });
          tookLock = true;
        });
        await removeImage(ref);
      },
    });
    expect(tookLock).toBe(true);
    expect((await row(old.id)).image).toBeNull();
  });

  it("never throws: a removal that blows up is reported through warn, the other images are still handled, and the row keeps its image for next time", async () => {
    const s = await seedEnv();
    const bad = await seedRow(s, "failed");
    const good = await seedRow(s, "cancelled");
    const { warnings, warn } = quiet();
    const r = await applyRetention(t.db, { environmentId: s.envId }, {
      warn, removeImage: async (ref) => { if (ref === bad.image) throw new Error("disk on fire"); await removeImage(ref); },
    });
    expect(r.failures).toEqual([{ image: bad.image, reason: "unexpected error" }]);
    expect(warnings).toHaveLength(1);
    expect(JSON.stringify(warnings)).not.toContain("disk on fire"); // internals stay out of the surfaced text
    expect((await row(bad.id)).image).toBe(bad.image);
    expect((await row(good.id)).image).toBeNull();
  });

  it("with a logger and no warn function, failures go to the logger (with a reason that leaves the error's internals out) and not to stderr", async () => {
    const s = await seedEnv();
    const bad = await seedRow(s, "failed");
    const lines: { obj: Record<string, unknown>; msg: string }[] = [];
    const log = { warn: (obj: Record<string, unknown>, msg: string) => { lines.push({ obj, msg }); }, error: () => undefined };
    const written: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => { written.push(String(chunk)); return true; }) as typeof process.stderr.write;
    try {
      await applyRetention(t.db, { environmentId: s.envId }, { log, removeImage: async () => { throw new Error("secret-looking internals"); } });
    } finally {
      process.stderr.write = original;
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]!.obj).toMatchObject({ component: "retention", image: bad.image, reason: "unexpected error" });
    expect(JSON.stringify(lines)).not.toContain("secret-looking internals");
    expect(written.join("")).toBe("");
  });

  it("with neither, it does not throw and writes nothing", async () => {
    const s = await seedEnv();
    await seedRow(s, "failed");
    await expect(applyRetention(t.db, { environmentId: s.envId }, { removeImage: async () => { throw new Error("nope"); } })).resolves.toBeDefined();
  });

  it("the start-up sweep covers every environment and skips ones with nothing to do", async () => {
    const a = await seedEnv();
    const b = await seedEnv();
    const fa = await seedRow(a, "failed");
    const fb = await seedRow(b, "failed");
    const lb = await seedRow(b, "live");
    const r = await applyRetentionEverywhere(t.db, quiet());
    expect(r.removedImages.sort()).toEqual([fa.image, fb.image].sort());
    expect(await exists(lb.image!)).toBe(true);
  });
});

describe("the rules as a pure function", () => {
  const at = (n: number) => new Date(1_700_000_000_000 + n * 1000);
  const r = (id: string, status: string, n: number, image: string | null, wentLive = true) =>
    ({ id, status, image, createdAt: at(n), finishedAt: at(n), steps: steps(wentLive ? "succeeded" : "skipped") });

  it("keep is a parameter, the live row is extra, and rows without an image are ignored", () => {
    const rows = [r("a", "superseded", 1, "i1"), r("b", "superseded", 2, "i2"), r("c", "superseded", 3, "i3"), r("d", "live", 4, "i4"), r("e", "failed", 5, null)];
    const p = planRetention(rows, 2);
    expect([...p.keepIds].sort()).toEqual(["b", "c", "d"]);
    expect(p.removable.map((x) => x.id)).toEqual(["a"]);
    expect(wasLive(r("x", "superseded", 1, "i", false))).toBe(false);
  });

  it("orders by when a deployment went live, not when it was created", () => {
    // `b` was created later than `a` but went live earlier: with keep = 1 the later one to go live is kept.
    const a = { ...r("a", "superseded", 1, "i1"), finishedAt: at(50) };
    const b = { ...r("b", "superseded", 2, "i2"), finishedAt: at(10) };
    expect([...planRetention([a, b], 1).keepIds]).toEqual(["a"]);
  });
});
