import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { bucketLimits, bucketObjectListSchema, bucketObjectUrlSchema, bucketAttachedSchema, bucketDetachedSchema, bucketDetailSchema, bucketListSchema, bucketSchema } from "@onenomad/schema/entities/bucket";
import { storageListSchema } from "@onenomad/schema/entities/storage";
import type { ProjectRole } from "@onenomad/schema/entities/project-role";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { dryRunPlanSchema } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import { GarageError, type GarageOps } from "../src/buckets/garage-ops.ts";
import { attachPending } from "../src/buckets/provision.job.ts";
import { corsOrigins } from "../src/buckets/view.ts";
import { decrypt } from "../src/crypto.ts";
import { app, auditEvent, bucket, bucketAttachment, domain, envVar, job, project, projectMember } from "../src/db/schema.ts";
import { envVarsFor } from "../src/projects/env-vars.ts";
import { seedDeployable } from "./deploy-seed.ts";
import { withTestApp, type Credentials } from "./app.ts";

// The bucket routes (task 6.5): create, list, get with its redaction, update, attach, detach, delete, and what each leaves in the audit log and in an app's
// variables. Garage is a fake that remembers what it was asked (`Deps.garage`): no container is made here. The real one is buckets.e2e.test.ts.
class FakeGarage implements GarageOps {
  buckets = new Map<string, { alias: string; public: boolean; maxSizeMb: number | null; objects: number; bytes: number }>();
  keys = new Map<string, { secret: string; bucketId?: string }>();
  cors = new Map<string, string[]>();
  down = false;
  private n = 0;
  private up() { if (this.down) throw new GarageError("The storage server could not be reached: fake is down."); }
  async createBucket(alias: string) { this.up(); const id = `g${++this.n}`; this.buckets.set(id, { alias, public: false, maxSizeMb: null, objects: 3, bytes: 3 * 1024 * 1024 }); return id; }
  async configureBucket(id: string, o: { public: boolean; maxSizeMb: number | null }) { this.up(); Object.assign(this.buckets.get(id)!, o); }
  async createKey() { this.up(); const accessKeyId = `GK${++this.n}`; const secret = `secret-${accessKeyId}-0000000000000000`; this.keys.set(accessKeyId, { secret }); return { accessKeyId, secret }; }
  async allowKey(bucketId: string, accessKeyId: string) { this.up(); this.keys.get(accessKeyId)!.bucketId = bucketId; }
  async deleteKey(accessKeyId: string) { this.up(); this.keys.delete(accessKeyId); }
  async setCors(bucketId: string, _alias: string, origins: string[]) { this.up(); this.cors.set(bucketId, origins); }
  async usage(id: string) { this.up(); const b = this.buckets.get(id)!; return { objects: b.objects, bytes: b.bytes }; }
  async deleteBucket(id: string) { this.up(); this.buckets.delete(id); }
  /** What the file browser sees: key -> size. */
  files = new Map<string, number>();
  async platformCredentials() { this.up(); return { accessKeyId: "GKplatform", secret: "platform-secret-0000000000000000", region: "garage" }; }
  async listObjects(_id: string, _alias: string, o: { prefix: string; cursor?: string; limit: number }) {
    this.up();
    const keys = [...this.files.keys()].filter((k) => k.startsWith(o.prefix)).sort();
    const folders = [...new Set(keys.filter((k) => k.slice(o.prefix.length).includes("/")).map((k) => o.prefix + k.slice(o.prefix.length).split("/")[0] + "/"))];
    const direct = keys.filter((k) => !k.slice(o.prefix.length).includes("/") && (!o.cursor || k > o.cursor));
    const page = direct.slice(0, o.limit);
    return { folders: o.cursor ? [] : folders, objects: page.map((key) => ({ key, size: this.files.get(key)!, lastModified: "2026-01-02T03:04:05.000Z" })), nextCursor: direct.length > o.limit ? page.at(-1)! : null };
  }
  async statObject(_id: string, _alias: string, key: string) { this.up(); return this.files.has(key) ? { size: this.files.get(key)!, lastModified: null } : null; }
  async deleteObject(_id: string, _alias: string, key: string) { this.up(); this.files.delete(key); }
}

const t = withTestApp();
let garage: FakeGarage;
beforeEach(async () => { await t.reset(); garage = new FakeGarage(); t.deps.garage = async () => garage; });

async function seed() {
  const owner = await t.signedInOwner();
  const s = await seedDeployable(t.db, owner.organisationId, { projectSlug: "shop", appSlug: "web" });
  const member = async (role: ProjectRole) => {
    const u = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId: s.project.id, userId: u.userId, role });
    return u;
  };
  return { owner, s, member };
}
const params = { project: "shop" };
const create = (as: Credentials, b: Record<string, unknown> = { name: "uploads" }, query: { dryRun?: boolean } = {}) => t.call(routes.bucketsCreate, { as, params, body: b as never, query });
const get = (as: Credentials, ref = "uploads") => t.call(routes.bucketsGet, { as, params: { ...params, bucket: ref } });
const attach = (as: Credentials, b: Record<string, unknown> = { app: "web" }, ref = "uploads", query: { dryRun?: boolean } = {}) => t.call(routes.bucketsAttach, { as, params: { ...params, bucket: ref }, body: b as never, query });
const detach = (as: Credentials, appRef = "web", ref = "uploads", query: { dryRun?: boolean } = {}) => t.call(routes.bucketsDetach, { as, params: { ...params, bucket: ref, app: appRef }, query });
const remove = (as: Credentials, ref = "uploads", query: { dryRun?: boolean; force?: boolean } = {}) => t.call(routes.bucketsDelete, { as, params: { ...params, bucket: ref }, query });
const update = (as: Credentials, body: Record<string, unknown>, query: { dryRun?: boolean } = {}) => t.call(routes.bucketsUpdate, { as, params: { ...params, bucket: "uploads" }, body: body as never, query });
const actions = async () => (await t.db.select({ a: auditEvent.action }).from(auditEvent).orderBy(auditEvent.createdAt)).map((r) => r.a).filter((a) => a.startsWith("bucket."));
const jobs = async () => (await t.db.select().from(job)).filter((j) => j.type === "provision_bucket");
/** Pretends the job has run: the bucket exists in the fake Garage and the row is running. */
async function settle(id: string) {
  const [row] = await t.db.select().from(bucket).where(eq(bucket.id, id));
  const garageId = await garage.createBucket(row!.alias);
  await garage.configureBucket(garageId, { public: row!.public, maxSizeMb: row!.maxSizeMb });
  await t.db.update(bucket).set({ status: "running", garageId }).where(eq(bucket.id, id));
}
const made = async (as: Credentials, body: Record<string, unknown> = { name: "uploads" }) => { const b = bucketSchema.parse((await create(as, body)).json()); await settle(b.id); return b; };

describe("creating", () => {
  it("makes a private bucket, creating, with a job to provision it, and lists it", async () => {
    const { owner } = await seed();
    const res = await create(owner);
    expect(res.statusCode, res.body).toBe(202);
    const b = bucketSchema.parse(res.json());
    expect(b).toMatchObject({ name: "uploads", public: false, maxSizeMb: null, status: "creating", statusReason: null, attachments: [] });
    expect(b.updatedBy).toMatchObject({ type: "user", userId: owner.userId });
    const [row] = await t.db.select().from(bucket);
    expect(row!.alias).toMatch(/^nd-[0-9a-hjkmnp-tv-z]{16}$/);
    expect(row!.alias).toBe(`nd-${b.id.slice(4, 20)}`);
    expect((await jobs()).map((j) => j.payload)).toEqual([{ bucketId: b.id }]);
    expect(await actions()).toEqual(["bucket.create"]);
    // a bucket is the account's: the project lists it once an app of the project is connected to it, the account's list has it at once
    expect(bucketListSchema.parse((await t.call(routes.bucketsList, { as: owner, params })).json()).items).toEqual([]);
    expect(storageListSchema.parse((await t.call(routes.storageList, { as: owner })).json()).buckets.map((x) => x.id)).toEqual([b.id]);
  });

  it("takes public and a size limit, and refuses a taken name, a bad name and a limit of nothing", async () => {
    const { owner } = await seed();
    expect(bucketSchema.parse((await create(owner, { name: "site", public: true, maxSizeMb: 512 })).json())).toMatchObject({ public: true, maxSizeMb: 512 });
    const again = await create(owner, { name: "site" });
    expect(again.statusCode).toBe(409);
    expect(again.json().detail).toMatchObject({ reason: "bucket_exists" });
    for (const bad of [{ name: "Has Capitals" }, { name: "-x" }, { name: "" }, { name: "ok", maxSizeMb: 0 }]) expect((await create(owner, bad)).statusCode, JSON.stringify(bad)).toBe(400);
    expect(await t.db.select().from(bucket)).toHaveLength(1);
  });

  it("allows a limited number of buckets an account and refuses one more", async () => {
    const { owner } = await seed();
    for (let i = 0; i < bucketLimits.perAccount; i++) await t.db.insert(bucket).values({ id: `bkt_${String(i).padStart(26, "a")}`, organisationId: owner.organisationId, name: `n${i}`, alias: `nd-n${i}`, actorType: "user", actorUserId: owner.userId });
    const res = await create(owner);
    expect(res.statusCode).toBe(409);
    expect(res.json().detail).toMatchObject({ reason: "too_many_buckets", limit: bucketLimits.perAccount });
  });

  it("changes nothing on a dry run, and says the first bucket starts the storage", async () => {
    const { owner } = await seed();
    const res = await create(owner, { name: "uploads", public: true }, { dryRun: true });
    expect(res.statusCode, res.body).toBe(200);
    const plan = dryRunPlanSchema.parse(res.json());
    expect(plan.wouldDo.map((w) => w.action)).toEqual(["start storage", "create bucket"]);
    expect(plan.warnings.join(" ")).toMatch(/anyone on the internet/);
    expect(await t.db.select().from(bucket)).toHaveLength(0);
    expect(await jobs()).toHaveLength(0);
    expect(await actions()).toEqual([]);
    await made(owner);
    expect(dryRunPlanSchema.parse((await create(owner, { name: "second" }, { dryRun: true })).json()).wouldDo.map((w) => w.action)).toEqual(["create bucket"]);
  });
});

describe("who may", () => {
  it("lets the owner create, change and delete, and refuses a project admin, a developer and a viewer (the account's buckets are the owner's)", async () => {
    const { owner, member } = await seed();
    const admin = await member("admin");
    const developer = await member("developer");
    const viewer = await member("viewer");
    for (const who of [admin, developer, viewer]) {
      expect((await create(who)).statusCode).toBe(403);
      expect((await t.call(routes.storageBucketsCreate, { as: who, body: { name: "uploads" } })).statusCode).toBe(403);
    }
    const b = await made(owner);
    await attach(owner);
    for (const who of [admin, developer]) {
      expect((await update(who, { public: true })).statusCode).toBe(403);
      expect((await remove(who)).statusCode).toBe(403);
      expect((await t.call(routes.storageBucketsDelete, { as: who, params: { bucket: "uploads" } })).statusCode).toBe(403);
    }
    expect((await update(owner, { public: true })).statusCode).toBe(200);
    expect((await remove(owner, "uploads", { force: true })).statusCode).toBe(200);
    expect(await t.db.select().from(bucket).where(eq(bucket.id, b.id))).toHaveLength(0);
  });

  it("lets a viewer list and read a bucket connected to the project, a developer connect and disconnect one the project already has, and a viewer not", async () => {
    const { owner, s, member } = await seed();
    const blog = await seedDeployable(t.db, owner.organisationId, { projectSlug: "blog", appSlug: "site" });
    await t.db.insert(app).values({ ...s.app, id: newId(idPrefixes.app), slug: "api" });
    await made(owner);
    const viewer = await member("viewer");
    const developer = await member("developer");
    expect((await get(viewer)).statusCode).toBe(404); // not connected to the viewer's project yet: they cannot see it
    expect((await t.call(routes.bucketsList, { as: viewer, params })).statusCode).toBe(200);
    expect((await attach(viewer)).statusCode).toBe(403);
    // Another project's bucket is not a developer's to connect: their app would get keys to it at the next deploy.
    expect((await t.call(routes.storageBucketsAttach, { as: owner, params: { bucket: "uploads" }, body: { app: blog.app.id } })).statusCode).toBe(201);
    expect((await attach(developer)).statusCode).toBe(404);
    expect((await t.call(routes.storageBucketsAttach, { as: developer, params: { bucket: "uploads" }, body: { project: "shop", app: "web" } })).statusCode).toBe(404);
    expect(garage.keys.size).toBe(1);
    // Once it is connected to their project, they connect it to another app of the project.
    expect((await attach(owner)).statusCode).toBe(201);
    expect((await attach(developer, { app: "api", prefix: "API" })).statusCode).toBe(201);
    expect((await get(viewer)).statusCode).toBe(200);
    expect(bucketListSchema.parse((await t.call(routes.bucketsList, { as: viewer, params })).json()).items).toHaveLength(1);
    expect((await detach(viewer)).statusCode).toBe(403);
    expect((await detach(developer)).statusCode).toBe(200);
    expect((await detach(developer, "api")).statusCode).toBe(200);
    expect((await get(viewer)).statusCode).toBe(404);
  });

  it("keeps a person with no role in the project out", async () => {
    const { owner } = await seed();
    await made(owner);
    const stranger = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    expect((await t.call(routes.bucketsList, { as: stranger, params })).statusCode).toBe(404);
    expect((await get(stranger)).statusCode).toBe(404);
  });

  it("keeps an owner's token limited to one project to the buckets connected to it: another project's is not found", async () => {
    const { owner, s } = await seed();
    const blog = await seedDeployable(t.db, owner.organisationId, { projectSlug: "blog", appSlug: "site" });
    await made(owner);
    expect((await t.call(routes.storageBucketsAttach, { as: owner, params: { bucket: "uploads" }, body: { app: blog.app.id } })).statusCode).toBe(201); // connected to blog only
    garage.files.set("a.txt", 5);
    const limited = await t.tokenFor(owner, { scopes: ["deploy", "delete", "secrets:read"], projectIds: [s.project.id] });
    expect((await get(limited)).statusCode).toBe(404);
    expect((await t.call(routes.storageBucketsGet, { as: limited, params: { bucket: "uploads" } })).statusCode).toBe(404);
    expect((await t.call(routes.storageBucketsObjectsList, { as: limited, params: { bucket: "uploads" }, query: {} as never })).statusCode).toBe(404);
    expect((await t.call(routes.bucketsObjectsDelete, { as: limited, params: { ...params, bucket: "uploads" }, body: { key: "a.txt" } })).statusCode).toBe(404);
    expect((await remove(limited, "uploads", { force: true })).statusCode).toBe(404);
    expect(garage.files.has("a.txt")).toBe(true);
    expect(await t.db.select().from(bucket)).toHaveLength(1);
  });

  it("asks a token for the right scope: delete for deleting, deploy for the rest", async () => {
    const { owner } = await seed();
    await made(owner);
    const deployOnly = await t.tokenFor(owner, { scopes: ["deploy"] });
    const readOnly = await t.tokenFor(owner, { scopes: ["logs:read"] });
    expect((await create(readOnly, { name: "x" })).statusCode).toBe(403);
    expect((await remove(deployOnly)).statusCode).toBe(403);
    expect((await remove(deployOnly)).json().code).toBe("missing_scope");
    expect((await attach(deployOnly)).statusCode).toBe(201);
    expect((await remove(await t.tokenFor(owner, { scopes: ["delete"] }), "uploads", { force: true })).statusCode).toBe(200);
  });
});

describe("connecting to another project's app", () => {
  it("lets only someone who may read a connected project's secrets connect its bucket to an app of another project", async () => {
    const { owner, member } = await seed();
    const blog = await seedDeployable(t.db, owner.organisationId, { projectSlug: "blog", appSlug: "site" });
    await made(owner);
    await attach(owner);
    const join = async (role: ProjectRole) => {
      const u = await member(role);
      await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId: blog.project.id, userId: u.userId, role: "developer" });
      return u;
    };
    const into = (as: Credentials) => t.call(routes.storageBucketsAttach, { as, params: { bucket: "uploads" }, body: { project: "blog", app: "site" } });
    expect((await into(await join("viewer"))).statusCode).toBe(403);
    expect((await into(await join("admin"))).statusCode).toBe(201);
  });
});

describe("reading", () => {
  it("shows the endpoint, region, platform name and usage to anyone who may read, and the keys only to those who may read secrets", async () => {
    const { owner, member } = await seed();
    const b = await made(owner);
    await attach(owner);
    const [att] = await t.db.select().from(bucketAttachment);
    const secret = decrypt(att!.secret, t.deps.key);
    const [row] = await t.db.select().from(bucket);
    for (const who of [owner, await member("admin")]) {
      const d = bucketDetailSchema.parse((await get(who)).json());
      expect(d.id).toBe(b.id);
      expect(d.access).toEqual({ endpoint: "http://s3.203-0-113-10.sslip.io", region: "garage", bucket: row!.alias, publicUrl: null, usage: { objects: 3, bytes: 3 * 1024 * 1024 } });
      expect(d.credentials).toEqual([{ app: "web", accessKeyId: att!.accessKeyId, secretAccessKey: secret }]);
    }
    for (const who of [await member("developer"), await member("viewer")]) {
      const res = await get(who);
      expect(res.statusCode).toBe(200);
      expect(bucketDetailSchema.parse(res.json()).credentials).toBeNull();
      expect(res.body).not.toContain(secret);
    }
    expect(bucketDetailSchema.parse((await get(await t.tokenFor(owner, { scopes: ["deploy"] }))).json()).credentials).toBeNull();
    expect(bucketDetailSchema.parse((await get(await t.tokenFor(owner, { scopes: ["secrets:read"] }))).json()).credentials?.[0]?.secretAccessKey).toBe(secret);
    expect((await t.call(routes.bucketsList, { as: owner, params })).body).not.toContain(secret);
  });

  it("gives a public bucket a public address, and reads when the storage is down", async () => {
    const { owner } = await seed();
    await made(owner, { name: "uploads", public: true });
    const [row] = await t.db.select().from(bucket);
    garage.down = true;
    const d = bucketDetailSchema.parse((await get(owner)).json());
    expect(d.access.publicUrl).toBe(`http://s3.203-0-113-10.sslip.io/public/${row!.alias}`);
    expect(d.access.usage).toBeNull();
  });

  it("finds a bucket by name or id, and not another project's", async () => {
    const { owner } = await seed();
    const b = await made(owner);
    expect((await get(owner, b.id)).statusCode).toBe(200);
    expect((await get(owner, "nothing")).statusCode).toBe(404);
  });
});

describe("changing", () => {
  it("makes it public and back, sets and clears the size limit, in Garage and in the row, with an audit line", async () => {
    const { owner } = await seed();
    await made(owner);
    const res = await update(owner, { public: true, maxSizeMb: 100 });
    expect(res.statusCode, res.body).toBe(200);
    expect(bucketSchema.parse(res.json())).toMatchObject({ public: true, maxSizeMb: 100 });
    const [g] = [...garage.buckets.values()];
    expect(g).toMatchObject({ public: true, maxSizeMb: 100 });
    expect(bucketSchema.parse((await update(owner, { public: false, maxSizeMb: null })).json())).toMatchObject({ public: false, maxSizeMb: null });
    expect(garage.buckets.values().next().value).toMatchObject({ public: false, maxSizeMb: null });
    expect(await actions()).toEqual(["bucket.create", "bucket.update", "bucket.update"]);
    expect((await update(owner, {})).statusCode).toBe(400);
  });

  it("changes nothing when the storage cannot be reached", async () => {
    const { owner } = await seed();
    await made(owner);
    garage.down = true;
    const res = await update(owner, { public: true });
    expect(res.statusCode).toBe(500);
    expect(res.json().hint).toMatch(/nothing was changed/);
    expect((await t.db.select().from(bucket))[0]!.public).toBe(false);
  });

  it("refuses a bucket that is not running, and a dry run says what would change", async () => {
    const { owner } = await seed();
    await create(owner);
    const res = await update(owner, { public: true });
    expect(res.statusCode).toBe(409);
    expect(res.json().detail).toMatchObject({ reason: "bucket_busy", status: "creating" });
    await settle((await t.db.select().from(bucket))[0]!.id);
    const plan = dryRunPlanSchema.parse((await update(owner, { public: true }, { dryRun: true })).json());
    expect(plan.wouldDo.map((w) => w.action)).toEqual(["make public"]);
    expect(plan.warnings.join(" ")).toMatch(/anyone on the internet/);
    expect((await t.db.select().from(bucket))[0]!.public).toBe(false);
  });
});

describe("attaching", () => {
  it("makes a key for the app, says it applies on the next deploy, and lists it on the bucket", async () => {
    const { owner } = await seed();
    await made(owner);
    const res = await attach(owner);
    expect(res.statusCode, res.body).toBe(201);
    const a = bucketAttachedSchema.parse(res.json());
    expect(a.attachment).toMatchObject({ app: "web", prefix: "S3" });
    expect(a.variables).toEqual(["S3_ENDPOINT", "S3_REGION", "S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_FORCE_PATH_STYLE", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_REGION", "AWS_ENDPOINT_URL_S3"]);
    expect(a.note).toMatch(/next deploy/);
    expect(garage.keys.size).toBe(1);
    expect([...garage.keys.values()][0]!.bucketId).toBe([...garage.buckets.keys()][0]);
    expect(bucketDetailSchema.parse((await get(owner)).json()).attachments).toEqual([a.attachment]);
    expect(await actions()).toEqual(["bucket.create", "bucket.attach"]);
  });

  it("refuses the same bucket twice, a prefix that is taken, and a bucket that is not running; a second bucket takes another prefix", async () => {
    const { owner } = await seed();
    await made(owner);
    await attach(owner);
    const twice = await attach(owner);
    expect(twice.statusCode).toBe(409);
    expect(twice.json().detail).toMatchObject({ reason: "bucket_already_attached" });
    await made(owner, { name: "second" });
    const clash = await attach(owner, { app: "web" }, "second");
    expect(clash.statusCode).toBe(409);
    expect(clash.json().detail).toMatchObject({ reason: "bucket_prefix_taken", prefix: "S3" });
    const named = bucketAttachedSchema.parse((await attach(owner, { app: "web", prefix: "MEDIA" }, "second")).json());
    expect(named.variables).toEqual(["MEDIA_ENDPOINT", "MEDIA_REGION", "MEDIA_BUCKET", "MEDIA_ACCESS_KEY_ID", "MEDIA_SECRET_ACCESS_KEY", "MEDIA_FORCE_PATH_STYLE"]);
    await create(owner, { name: "pending" });
    expect((await attach(owner, { app: "web", prefix: "OTHER" }, "pending")).json().detail).toMatchObject({ reason: "bucket_busy" });
    expect((await attach(owner, { app: "web", prefix: "lower" })).statusCode).toBe(400);
    expect((await attach(owner, { app: "nothing" }, "uploads")).statusCode).toBe(404);
  });

  it("attaches the apps an import named once the bucket is running: once, skipping an app that is gone", async () => {
    const { owner, s } = await seed();
    const b = bucketSchema.parse((await create(owner)).json());
    const pending = [{ appId: s.app.id, prefix: "MEDIA" }, { appId: "app_gone", prefix: "X" }];
    await attachPending(t.deps, b.id, pending); // still creating: nothing yet
    expect(await t.db.select().from(bucketAttachment)).toHaveLength(0);
    await settle(b.id);
    await attachPending(t.deps, b.id, pending);
    await attachPending(t.deps, b.id, pending); // a job run twice
    expect((await t.db.select().from(bucketAttachment)).map((a) => [a.appId, a.prefix, a.inProduction, a.inPreview, a.sensitive])).toEqual([[s.app.id, "MEDIA", true, true, true]]);
    expect(garage.keys.size).toBe(1);
    expect(garage.cors.size).toBe(1);
  });

  it("keeps no key when the attach cannot be recorded or the storage is down", async () => {
    const { owner } = await seed();
    await made(owner);
    garage.down = true;
    expect((await attach(owner)).statusCode).toBe(500);
    garage.down = false;
    expect(await t.db.select().from(bucketAttachment)).toHaveLength(0);
    expect(garage.keys.size).toBe(0);
  });

  it("allows the app's production and preview addresses and its verified custom domains in the CORS rule, and keeps it in step", async () => {
    const { owner, s } = await seed();
    await made(owner);
    await t.db.insert(domain).values({ id: "dom_aaaaaaaaaaaaaaaaaaaaaaaaaa", organisationId: owner.organisationId, appId: s.app.id, hostname: "shop.example.com", status: "verified" });
    await t.db.insert(domain).values({ id: "dom_bbbbbbbbbbbbbbbbbbbbbbbbbb", organisationId: owner.organisationId, appId: s.app.id, hostname: "unverified.example.com", status: "pending" });
    await attach(owner);
    const gid = [...garage.buckets.keys()][0]!;
    // The dashboard's own address comes first: its file browser uploads from the browser.
    expect(garage.cors.get(gid)).toEqual(["http://nomad.test", "https://shop.example.com", "http://shop.example.com", "https://web-shop.203-0-113-10.sslip.io", "http://web-shop.203-0-113-10.sslip.io"]);
    expect(await corsOrigins(t.db as never, { appsDomain: "apps.example.com", ipTls: false }, (await t.db.select().from(bucket))[0]!.id)).toEqual(["https://shop.example.com", "https://web-shop.203-0-113-10.sslip.io"]);
    await detach(owner);
    expect(garage.cors.get(gid)).toEqual(["http://nomad.test"]);
  });

  it("says what it would do on a dry run, and changes nothing", async () => {
    const { owner } = await seed();
    await made(owner);
    const res = await attach(owner, { app: "web" }, "uploads", { dryRun: true });
    expect(res.statusCode, res.body).toBe(200);
    const plan = dryRunPlanSchema.parse(res.json());
    expect(plan.wouldDo.map((w) => w.action)).toEqual(["create access key", "attach bucket", "update CORS"]);
    expect(garage.keys.size).toBe(0);
    expect(await t.db.select().from(bucketAttachment)).toHaveLength(0);
    await attach(owner);
    const d = await detach(owner, "web", "uploads", { dryRun: true });
    expect(dryRunPlanSchema.parse(d.json()).wouldDo.map((w) => w.action)).toEqual(["delete access key", "detach bucket"]);
    expect(await t.db.select().from(bucketAttachment)).toHaveLength(1);
    expect(garage.keys.size).toBe(1);
  });
});

describe("detaching", () => {
  it("deletes the app's key at once and removes the variables, leaving the bucket", async () => {
    const { owner, s } = await seed();
    await made(owner);
    await attach(owner);
    const res = await detach(owner);
    expect(res.statusCode, res.body).toBe(200);
    expect(bucketDetachedSchema.parse(res.json())).toMatchObject({ detached: true, appliesOnNextDeploy: true });
    expect(garage.keys.size).toBe(0);
    expect(await t.db.select().from(bucketAttachment)).toHaveLength(0);
    expect(garage.buckets.size).toBe(1);
    expect((await envVarsFor(t.db, t.deps.key, s.app.id, "production")).vars).toEqual([]);
    expect((await detach(owner)).statusCode).toBe(404);
    expect(await actions()).toEqual(["bucket.create", "bucket.attach", "bucket.detach"]);
  });
});

describe("what an app gets", () => {
  it("receives the endpoint, region, bucket and keys for production and previews, secrets marked, and nothing once detached", async () => {
    const { owner, s } = await seed();
    await made(owner, { name: "uploads", public: true });
    await attach(owner, { app: "web", sensitive: false });
    const [row] = await t.db.select().from(bucket);
    const [att] = await t.db.select().from(bucketAttachment);
    const secret = decrypt(att!.secret, t.deps.key);
    for (const kind of ["production", "preview"] as const) {
      const { vars } = await envVarsFor(t.db, t.deps.key, s.app.id, kind);
      expect(Object.fromEntries(vars.map((v) => [v.key, v.value]))).toEqual({
        S3_ENDPOINT: "http://s3.203-0-113-10.sslip.io", S3_REGION: "garage", S3_BUCKET: row!.alias, S3_ACCESS_KEY_ID: att!.accessKeyId, S3_SECRET_ACCESS_KEY: secret, S3_FORCE_PATH_STYLE: "true",
        S3_PUBLIC_URL: `http://s3.203-0-113-10.sslip.io/public/${row!.alias}`,
        AWS_ACCESS_KEY_ID: att!.accessKeyId, AWS_SECRET_ACCESS_KEY: secret, AWS_REGION: "garage", AWS_ENDPOINT_URL_S3: "http://s3.203-0-113-10.sslip.io",
      });
      expect(vars.filter((v) => v.secret).map((v) => v.key)).toEqual(["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"]);
      expect(vars.every((v) => v.runtimeOnly)).toBe(true);
    }
    await detach(owner);
    expect((await envVarsFor(t.db, t.deps.key, s.app.id, "production")).vars).toEqual([]);
  });

  it("uses https on a server with a domain, and https in IP mode once the name has a certificate", async () => {
    const { owner, s } = await seed();
    await made(owner);
    await attach(owner);
    const { setHttpsReady } = await import("../src/proxy/certs.ts");
    const endpoint = async (urls: { appsDomain?: string; ipTls?: boolean }) => (await envVarsFor(t.db, t.deps.key, s.app.id, "production", urls)).vars.find((v) => v.key === "S3_ENDPOINT")!.value;
    expect(await endpoint({ appsDomain: "apps.example.com" })).toBe("https://s3.203-0-113-10.sslip.io");
    expect(await endpoint({ ipTls: true })).toBe("http://s3.203-0-113-10.sslip.io");
    setHttpsReady("s3.203-0-113-10.sslip.io");
    try {
      expect(await endpoint({ ipTls: true })).toBe("https://s3.203-0-113-10.sslip.io");
    } finally { setHttpsReady("s3.203-0-113-10.sslip.io", false); }
  });

  it("keeps the user's own variables, and adds no AWS_* alias to an app that has any of its own", async () => {
    const { owner, s } = await seed();
    await made(owner);
    await attach(owner);
    const own = (key: string, value: string) => t.db.insert(envVar).values({ id: `evr_${key.toLowerCase().padEnd(26, "a").slice(0, 26).replace(/[^a-z0-9]/g, "a")}`, organisationId: owner.organisationId, appId: s.app.id, kind: "production", key, value, secret: false, actorType: "user", actorUserId: owner.userId });
    await own("S3_BUCKET", "mine");
    await own("AWS_ACCESS_KEY_ID", "real-aws");
    const vars = Object.fromEntries((await envVarsFor(t.db, t.deps.key, s.app.id, "production")).vars.map((v) => [v.key, v.value]));
    expect(vars.S3_BUCKET).toBe("mine");
    expect(vars.AWS_ACCESS_KEY_ID).toBe("real-aws");
    expect(Object.keys(vars).filter((k) => k.startsWith("AWS_"))).toEqual(["AWS_ACCESS_KEY_ID"]);
    expect(vars.S3_ENDPOINT).toBeTruthy();
  });

  it("changes the variable set's hash when the attachment changes", async () => {
    const { owner, s } = await seed();
    await made(owner);
    const before = await envVarsFor(t.db, t.deps.key, s.app.id, "production");
    await attach(owner);
    expect((await envVarsFor(t.db, t.deps.key, s.app.id, "production")).hash).not.toBe(before.hash);
  });
});

describe("deleting", () => {
  it("names the objects and size lost on a dry run, then empties and removes the bucket and its keys", async () => {
    const { owner } = await seed();
    await made(owner);
    await attach(owner);
    const refused = await remove(owner);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().detail).toMatchObject({ reason: "bucket_attached", apps: ["shop/web"] });

    const dry = await remove(owner, "uploads", { dryRun: true, force: true });
    expect(dry.statusCode, dry.body).toBe(200);
    const plan = dryRunPlanSchema.parse(dry.json());
    expect(plan.summary).toMatch(/3 object\(s\), 3\.0 MiB/);
    expect(plan.wouldDo.map((w) => w.action)).toEqual(["delete access key", "delete objects", "delete bucket"]);
    expect(plan.warnings.join(" ")).toMatch(/cannot be undone/);
    expect(plan.warnings.join(" ")).toMatch(/web/);
    expect(await t.db.select().from(bucket)).toHaveLength(1);
    expect(garage.buckets.size).toBe(1);

    const res = await remove(owner, "uploads", { force: true });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ deleted: true });
    expect(await t.db.select().from(bucket)).toHaveLength(0);
    expect(await t.db.select().from(bucketAttachment)).toHaveLength(0);
    expect(garage.buckets.size).toBe(0);
    expect(garage.keys.size).toBe(0);
    const [event] = await t.db.select().from(auditEvent).where(eq(auditEvent.action, "bucket.delete"));
    expect(event!.detail).toMatchObject({ name: "uploads", objects: 3, bytes: 3 * 1024 * 1024, apps: ["shop/web"] });
  });

  it("deletes a bucket that was never attached without force, and a failed one that never reached Garage", async () => {
    const { owner } = await seed();
    await made(owner);
    expect((await remove(owner)).statusCode).toBe(200);
    const b = bucketSchema.parse((await create(owner, { name: "broken" })).json());
    await t.db.update(bucket).set({ status: "failed", statusReason: "no docker" }).where(eq(bucket.id, b.id));
    garage.down = true; // nothing to ask Garage: it never had this bucket
    expect((await remove(owner, "broken")).statusCode).toBe(200);
    expect(await t.db.select().from(bucket)).toHaveLength(0);
  });

  it("refuses to delete a bucket that is still being set up, and stays when the storage is down", async () => {
    const { owner } = await seed();
    await create(owner);
    expect((await remove(owner)).statusCode).toBe(409);
    await settle((await t.db.select().from(bucket))[0]!.id);
    garage.down = true;
    const res = await remove(owner);
    expect(res.statusCode).toBe(500);
    expect((await t.db.select().from(bucket))[0]!.status).toBe("deleting"); // listed as deleting: deleting again finishes it
    garage.down = false;
    expect((await remove(owner)).statusCode).toBe(200);
  });

  it("stays when its project is deleted (the apps are disconnected), and its key goes when the app is deleted", async () => {
    const { owner, s } = await seed();
    await made(owner);
    await attach(owner);
    expect((await t.call(routes.appsDelete, { as: owner, params: { project: "shop", app: "web" } })).statusCode).toBe(200);
    expect(await t.db.select().from(bucketAttachment)).toHaveLength(0);
    expect(garage.keys.size).toBe(0);
    expect(await t.db.select().from(bucket)).toHaveLength(1);
    const dry = await t.call(routes.projectsDelete, { as: owner, params: { project: "shop" }, query: { dryRun: true } });
    expect(dryRunPlanSchema.parse(dry.json()).wouldDo.map((w) => w.action)).not.toContain("delete bucket");
    expect((await t.call(routes.projectsDelete, { as: owner, params: { project: "shop" } })).statusCode).toBe(200);
    expect(await t.db.select().from(bucket)).toHaveLength(1); // the account's bucket is not the project's to take with it
    expect(garage.buckets.size).toBe(1);
    expect(await t.db.select().from(project).where(eq(project.id, s.project.id))).toHaveLength(0);
    expect(await t.db.select().from(app).where(eq(app.id, s.app.id))).toHaveLength(0);
  });
});

describe("the audit log", () => {
  it("never holds a key or a secret", async () => {
    const { owner } = await seed();
    await made(owner);
    await attach(owner);
    const [att] = await t.db.select().from(bucketAttachment);
    const secret = decrypt(att!.secret, t.deps.key);
    await update(owner, { public: true });
    await remove(owner, "uploads", { force: true });
    const text = JSON.stringify(await t.db.select().from(auditEvent));
    for (const s of [secret, att!.accessKeyId, att!.secret]) expect(text).not.toContain(s);
    expect(await actions()).toEqual(["bucket.create", "bucket.attach", "bucket.update", "bucket.delete"]);
  });
});

describe("the file browser", () => {
  const list = (as: Credentials, query: Record<string, unknown> = {}) => t.call(routes.bucketsObjectsList, { as, params: { ...params, bucket: "uploads" }, query: query as never });
  const down = (as: Credentials, key: string) => t.call(routes.bucketsObjectsDownload, { as, params: { ...params, bucket: "uploads" }, query: { key } });
  const up = (as: Credentials, key: string, query: { dryRun?: boolean } = {}) => t.call(routes.bucketsObjectsUpload, { as, params: { ...params, bucket: "uploads" }, body: { key }, query });
  const del = (as: Credentials, key: string, query: { dryRun?: boolean } = {}) => t.call(routes.bucketsObjectsDelete, { as, params: { ...params, bucket: "uploads" }, body: { key }, query });

  it("lists a folder level at a time, with a page cursor", async () => {
    const { owner } = await seed();
    await made(owner);
    for (const k of ["a.txt", "b.txt", "c.txt", "photos/1.png", "photos/2.png", "docs/readme.md"]) garage.files.set(k, k.length);
    const top = bucketObjectListSchema.parse((await list(owner, { limit: 2 })).json());
    expect(top).toMatchObject({ prefix: "", folders: ["docs/", "photos/"], nextCursor: "b.txt" });
    expect(top.items.map((i) => i.key)).toEqual(["a.txt", "b.txt"]);
    const more = bucketObjectListSchema.parse((await list(owner, { limit: 2, cursor: "b.txt" })).json());
    expect(more.items.map((i) => i.key)).toEqual(["c.txt"]);
    expect(more.nextCursor).toBeNull();
    expect(bucketObjectListSchema.parse((await list(owner, { prefix: "photos/" })).json()).items.map((i) => i.key)).toEqual(["photos/1.png", "photos/2.png"]);
    expect((await list(owner, { prefix: "photos" })).statusCode).toBe(400); // a folder ends in a slash
  });

  it("gives a viewer the list and a download address, a developer an upload address, and only an admin delete", async () => {
    const { owner, member } = await seed();
    await made(owner);
    await attach(owner);
    garage.files.set("a.txt", 5);
    const [viewer, developer, admin] = [await member("viewer"), await member("developer"), await member("admin")];
    expect((await list(viewer)).statusCode).toBe(200);
    expect((await down(viewer, "a.txt")).statusCode).toBe(200);
    expect((await up(viewer, "a.txt")).statusCode).toBe(403);
    expect((await up(developer, "a.txt")).statusCode).toBe(200);
    expect((await del(developer, "a.txt")).statusCode).toBe(403);
    expect((await del(admin, "a.txt")).statusCode).toBe(200);
  });

  it("signs addresses on the storage's name that last 15 minutes, and refuses a key that is not a file", async () => {
    const { owner } = await seed();
    await made(owner);
    garage.files.set("photos/cat 1.png", 9);
    const d = bucketObjectUrlSchema.parse((await down(owner, "photos/cat 1.png")).json());
    const u = new URL(d.url);
    expect(d.method).toBe("GET");
    expect(u.host).toMatch(/^s3\./);
    expect(u.pathname).toMatch(/^\/nd-[0-9a-z]+\/photos\/cat%201\.png$/);
    expect(u.searchParams.get("X-Amz-Expires")).toBe("900");
    expect(u.searchParams.get("X-Amz-Credential")).toMatch(/^GKplatform\//);
    expect(u.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
    const p = bucketObjectUrlSchema.parse((await up(owner, "new/file.bin")).json());
    expect(p.method).toBe("PUT");
    expect(Date.parse(p.expiresAt) - Date.now()).toBeGreaterThan(14 * 60_000);
    expect((await down(owner, "missing.txt")).statusCode).toBe(404);
    for (const bad of ["/lead", "folder/"]) expect((await up(owner, bad)).statusCode, bad).toBe(400);
    // The dashboard's own address is in the bucket's CORS rule, so its browser upload is let through.
    expect(garage.cors.get([...garage.buckets.keys()][0]!)).toEqual(["http://nomad.test"]);
  });

  it("deletes one object after a dry run that says how big it is, and records who", async () => {
    const { owner } = await seed();
    await made(owner);
    garage.files.set("a.txt", 3 * 1024 * 1024);
    const dry = dryRunPlanSchema.parse((await del(owner, "a.txt", { dryRun: true })).json());
    expect(dry.summary).toContain("a.txt");
    expect(dry.wouldDo).toMatchObject([{ action: "delete object", detail: { bytes: 3 * 1024 * 1024 } }]);
    expect(garage.files.has("a.txt")).toBe(true);
    expect((await del(owner, "a.txt")).json()).toEqual({ key: "a.txt", deleted: true });
    expect(garage.files.has("a.txt")).toBe(false);
    expect((await del(owner, "a.txt")).statusCode).toBe(404);
    expect(await actions()).toEqual(["bucket.create", "bucket.object_delete"]);
  });

  it("says so while the bucket is not running, and names the storage when it is down", async () => {
    const { owner } = await seed();
    await create(owner);
    expect((await list(owner)).json().detail).toMatchObject({ reason: "bucket_busy" });
    await t.db.update(bucket).set({ status: "running", garageId: "g1" });
    garage.down = true;
    const res = await list(owner);
    expect(res.statusCode).toBe(500);
    expect(res.json().detail).toMatchObject({ cause: "storage" });
  });
});
