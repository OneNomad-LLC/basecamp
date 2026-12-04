import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { serviceAttachedSchema, serviceDetailSchema, serviceDetachedSchema, serviceListSchema, servicePublicAccessSchema, serviceSchema } from "@onenomad/schema/entities/service";
import type { ProjectRole } from "@onenomad/schema/entities/project-role";
import { dryRunPlanSchema } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import { decrypt } from "../src/crypto.ts";
import { app, auditEvent, envVar, job, project, projectMember, service, serviceAttachment } from "../src/db/schema.ts";
import { envVarsFor } from "../src/projects/env-vars.ts";
import { readCredentials } from "../src/services/env.ts";
import { seedDeployable } from "./deploy-seed.ts";
import { withTestApp, type Credentials } from "./app.ts";

// The data service routes (task 6.2): create, list, get with its redaction, change, restart, public access, attach, detach, delete, and what each leaves in the audit log
// and in an app's variables. No container is made here (no job worker runs): provisioning against real Docker is services.e2e.test.ts.
const t = withTestApp();
beforeEach(() => t.reset());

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
const create = (as: Credentials, b: Record<string, unknown> = { kind: "postgres", name: "Main" }, query: { dryRun?: boolean } = {}) => t.call(routes.servicesCreate, { as, params, body: b as never, query });
const get = (as: Credentials, ref = "main") => t.call(routes.servicesGet, { as, params: { ...params, service: ref } });
const attach = (as: Credentials, b: Record<string, unknown> = { app: "web" }, ref = "main", query: { dryRun?: boolean } = {}) => t.call(routes.servicesAttach, { as, params: { ...params, service: ref }, body: b as never, query });
const detach = (as: Credentials, appRef = "web", ref = "main", query: { dryRun?: boolean } = {}) => t.call(routes.servicesDetach, { as, params: { ...params, service: ref, app: appRef }, query });
const remove = (as: Credentials, ref = "main", query: { dryRun?: boolean } = {}) => t.call(routes.servicesDelete, { as, params: { ...params, service: ref }, query });
const actions = async () => (await t.db.select({ a: auditEvent.action }).from(auditEvent).orderBy(auditEvent.createdAt)).map((r) => r.a).filter((a) => a.startsWith("service."));
const jobs = async () => (await t.db.select().from(job)).filter((j) => j.type === "provision_service");
/** Pretends the job has finished: the routes refuse to change a service that is still being set up. */
const settle = (id: string) => t.db.update(service).set({ status: "running", updatedAt: new Date(Date.now() - 1000) }).where(eq(service.id, id));
const made = async (as: Credentials) => { const s = serviceSchema.parse((await create(as)).json()); await settle(s.id); return s; };

describe("creating", () => {
  it("makes a Postgres 18 service of 256 MiB, creating, with its credentials encrypted and a job to provision it", async () => {
    const { owner } = await seed();
    const res = await create(owner);
    expect(res.statusCode, res.body).toBe(202);
    const svc = serviceSchema.parse(res.json());
    expect(svc).toMatchObject({ kind: "postgres", name: "Main", slug: "main", version: "18", status: "creating", statusReason: null, memoryMb: 256, publicAccess: false, attachments: [] });
    expect(svc.updatedBy).toMatchObject({ type: "user", userId: owner.userId });
    const [row] = await t.db.select().from(service);
    expect(row!.credentials).toMatch(/^v1:/);
    const creds = readCredentials(row!.credentials, t.deps.key);
    expect(creds).toMatchObject({ database: "app", user: "app" });
    expect(creds.password).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(creds.tlsCert).toContain("BEGIN CERTIFICATE");
    expect(res.body).not.toContain(creds.password!);
    expect((await jobs()).map((j) => j.payload)).toEqual([{ serviceId: svc.id }]);
    expect(await actions()).toEqual(["service.create"]);
    expect(serviceListSchema.parse((await t.call(routes.servicesList, { as: owner, params })).json()).items.map((s) => s.id)).toEqual([svc.id]);
  });

  it("takes a version and a memory limit, and makes the slug unique in the project", async () => {
    const { owner } = await seed();
    const a = serviceSchema.parse((await create(owner, { kind: "postgres", name: "Main", version: "16", memoryMb: 512 })).json());
    expect(a).toMatchObject({ version: "16", memoryMb: 512, slug: "main" });
    expect(serviceSchema.parse((await create(owner)).json()).slug).toBe("main-2");
  });

  it.each([
    ["a version that is not offered", { kind: "postgres", name: "x", version: "15" }, "version"],
    ["a kind that does not exist", { kind: "mysql", name: "x" }, "kind"],
    ["a memory limit below 128 MiB", { kind: "postgres", name: "x", memoryMb: 64 }, "memoryMb"],
    ["an empty name", { kind: "postgres", name: " " }, "name"],
  ])("refuses %s", async (_what, b, field) => {
    const { owner } = await seed();
    const res = await create(owner, b);
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json().detail.issues.map((i: { path: string }) => i.path)).toContain(field);
    expect(await t.db.select().from(service)).toHaveLength(0);
  });

  it("allows 20 services a project and refuses the 21st", async () => {
    const { owner, s } = await seed();
    for (let i = 0; i < 20; i++) await t.db.insert(service).values({ id: `svc_${String(i).padStart(26, "a")}`, organisationId: owner.organisationId, projectId: s.project.id, kind: "postgres", name: `n${i}`, slug: `n${i}`, version: "18", memoryMb: 256, credentials: "x", actorType: "user", actorUserId: owner.userId });
    const res = await create(owner);
    expect(res.statusCode).toBe(409);
    expect(res.json().detail).toMatchObject({ reason: "too_many_services", limit: 20 });
  });

  it("changes nothing on a dry run", async () => {
    const { owner } = await seed();
    const res = await create(owner, undefined, { dryRun: true });
    expect(res.statusCode, res.body).toBe(200);
    expect(dryRunPlanSchema.parse(res.json()).wouldDo.map((w) => w.action)).toEqual(["create service", "create volume and private network", "start container"]);
    expect(await t.db.select().from(service)).toHaveLength(0);
    expect(await jobs()).toHaveLength(0);
    expect(await actions()).toEqual([]);
  });
});

describe("who may", () => {
  it("lets a project admin create and delete, and refuses a developer and a viewer", async () => {
    const { member } = await seed();
    const admin = await member("admin");
    const developer = await member("developer");
    const viewer = await member("viewer");
    expect((await create(developer)).statusCode).toBe(403);
    expect((await create(viewer)).statusCode).toBe(403);
    const svc = await made(admin);
    expect((await remove(developer)).statusCode).toBe(403);
    expect((await t.call(routes.servicesUpdate, { as: developer, params: { ...params, service: "main" }, body: { memoryMb: 512 } })).statusCode).toBe(403);
    expect((await t.call(routes.servicesRestart, { as: developer, params: { ...params, service: "main" } })).statusCode).toBe(403);
    expect((await remove(admin)).statusCode).toBe(200);
    expect(await t.db.select().from(service).where(eq(service.id, svc.id))).toHaveLength(0);
  });

  it("lets a viewer list and read, a developer attach and detach, and a viewer not", async () => {
    const { owner, member } = await seed();
    await made(owner);
    const viewer = await member("viewer");
    const developer = await member("developer");
    expect((await t.call(routes.servicesList, { as: viewer, params })).statusCode).toBe(200);
    expect((await get(viewer)).statusCode).toBe(200);
    expect((await attach(viewer)).statusCode).toBe(403);
    expect((await attach(developer)).statusCode).toBe(201);
    expect((await detach(viewer)).statusCode).toBe(403);
    expect((await detach(developer)).statusCode).toBe(200);
  });

  it("keeps a person with no role in the project out", async () => {
    const { owner } = await seed();
    await made(owner);
    const stranger = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    expect((await t.call(routes.servicesList, { as: stranger, params })).statusCode).toBe(404);
    expect((await get(stranger)).statusCode).toBe(404);
  });

  it("asks a token for the right scope: delete for deleting, deploy for the rest", async () => {
    const { owner } = await seed();
    await made(owner);
    const deployOnly = await t.tokenFor(owner, { scopes: ["deploy"] });
    const readOnly = await t.tokenFor(owner, { scopes: ["logs:read"] });
    expect((await create(readOnly)).statusCode).toBe(403);
    expect((await remove(deployOnly)).statusCode).toBe(403);
    expect((await remove(deployOnly)).json().code).toBe("missing_scope");
    expect((await attach(deployOnly)).statusCode).toBe(201);
    const withDelete = await t.tokenFor(owner, { scopes: ["delete"] });
    expect((await remove(withDelete)).statusCode).toBe(200);
  });
});

describe("reading the connection", () => {
  it("gives the owner and a project admin the connection with its password, and a developer and a viewer none", async () => {
    const { owner, member } = await seed();
    const svc = await made(owner);
    const creds = readCredentials((await t.db.select().from(service))[0]!.credentials, t.deps.key);
    const url = `postgresql://app:${creds.password}@main:5432/app`;
    for (const who of [owner, await member("admin")]) {
      const d = serviceDetailSchema.parse((await get(who)).json());
      expect(d.connection).toEqual({ host: "main", port: 5432, database: "app", user: "app", password: creds.password, url, publicUrl: null });
      expect(d.id).toBe(svc.id);
    }
    for (const who of [await member("developer"), await member("viewer")]) {
      const res = await get(who);
      expect(res.statusCode).toBe(200);
      expect(serviceDetailSchema.parse(res.json()).connection).toBeNull();
      expect(res.body).not.toContain(creds.password!);
    }
  });

  it("gives a token the connection only with secrets:read, and never lists it", async () => {
    const { owner } = await seed();
    await made(owner);
    const creds = readCredentials((await t.db.select().from(service))[0]!.credentials, t.deps.key);
    expect(serviceDetailSchema.parse((await get(await t.tokenFor(owner, { scopes: ["deploy"] }))).json()).connection).toBeNull();
    expect(serviceDetailSchema.parse((await get(await t.tokenFor(owner, { scopes: ["secrets:read"] }))).json()).connection?.password).toBe(creds.password);
    expect((await t.call(routes.servicesList, { as: owner, params })).body).not.toContain(creds.password!);
  });

  it("finds a service by slug or id, and not another project's", async () => {
    const { owner } = await seed();
    const svc = await made(owner);
    expect((await get(owner, svc.id)).statusCode).toBe(200);
    expect((await get(owner, "nothing")).statusCode).toBe(404);
    await seedDeployable(t.db, owner.organisationId, { projectSlug: "blog", appSlug: "site" }).catch(() => undefined); // a second project
    expect((await t.call(routes.servicesGet, { as: owner, params: { project: "blog", service: "main" } })).statusCode).toBe(404);
  });
});

describe("attaching", () => {
  it("attaches as DATABASE_URL, says it applies on the next deploy, and lists it on the service", async () => {
    const { owner } = await seed();
    const svc = await made(owner);
    const res = await attach(owner);
    expect(res.statusCode, res.body).toBe(201);
    const a = serviceAttachedSchema.parse(res.json());
    expect(a.attachment).toMatchObject({ app: "web", variable: "DATABASE_URL" });
    expect(a.appliesOnNextDeploy).toBe(true);
    expect(a.note).toMatch(/next deploy/);
    expect(serviceDetailSchema.parse((await get(owner)).json()).attachments).toEqual([a.attachment]);
    expect(svc.attachments).toEqual([]);
    expect(await actions()).toEqual(["service.create", "service.attach"]);
  });

  it("attaches one service to several apps, and several services to one app under different names", async () => {
    const { owner } = await seed();
    const second = await t.call(routes.appsCreate, { as: owner, params, body: { name: "Worker" } });
    expect(second.statusCode, second.body).toBe(201);
    await made(owner);
    const other = serviceSchema.parse((await create(owner, { kind: "postgres", name: "Analytics" })).json());
    await settle(other.id);
    expect((await attach(owner, { app: "web" })).statusCode).toBe(201);
    expect((await attach(owner, { app: "worker" })).statusCode).toBe(201);
    expect((await attach(owner, { app: "web", variable: "ANALYTICS_URL" }, "analytics")).statusCode).toBe(201);
    const web = await t.db.select().from(app).where(eq(app.slug, "web"));
    expect((await t.db.select().from(serviceAttachment).where(eq(serviceAttachment.appId, web[0]!.id))).map((a) => a.variable).sort()).toEqual(["ANALYTICS_URL", "DATABASE_URL"]);
  });

  it("refuses the same service twice, and a variable name the app already gets", async () => {
    const { owner } = await seed();
    await made(owner);
    const other = serviceSchema.parse((await create(owner, { kind: "postgres", name: "Analytics" })).json());
    await settle(other.id);
    await attach(owner);
    const twice = await attach(owner);
    expect(twice.statusCode).toBe(409);
    expect(twice.json().detail.reason).toBe("service_attached");
    const taken = await attach(owner, { app: "web" }, "analytics");
    expect(taken.statusCode).toBe(409);
    expect(taken.json().detail).toMatchObject({ reason: "variable_taken", variable: "DATABASE_URL" });
  });

  it.each([["a name with a space", "A B"], ["PORT, which the platform sets", "PORT"]])("refuses %s as the variable", async (_w, variable) => {
    const { owner } = await seed();
    await made(owner);
    const res = await attach(owner, { app: "web", variable });
    expect(res.statusCode, res.body).toBe(400);
    expect(await t.db.select().from(serviceAttachment)).toHaveLength(0);
  });

  it("does not attach an app that is not in the project, or one that does not exist", async () => {
    const { owner } = await seed();
    await made(owner);
    expect((await attach(owner, { app: "ghost" })).statusCode).toBe(404);
    const other = await seedDeployable(t.db, owner.organisationId, { projectSlug: "blog", appSlug: "site" });
    expect((await attach(owner, { app: other.app.id })).statusCode).toBe(404); // an app of another project
  });

  it("detaches, and says the variable goes with the next deploy", async () => {
    const { owner } = await seed();
    await made(owner);
    await attach(owner);
    const res = await detach(owner);
    expect(res.statusCode, res.body).toBe(200);
    expect(serviceDetachedSchema.parse(res.json())).toMatchObject({ detached: true, appliesOnNextDeploy: true });
    expect(await t.db.select().from(serviceAttachment)).toHaveLength(0);
    expect((await detach(owner)).statusCode).toBe(404);
    expect(await actions()).toEqual(["service.create", "service.attach", "service.detach"]);
  });

  it("changes nothing on a dry run, and warns about a variable the app has itself", async () => {
    const { owner, s } = await seed();
    await made(owner);
    await t.db.insert(envVar).values({ id: "evr_aaaaaaaaaaaaaaaaaaaaaaaaaa", organisationId: owner.organisationId, appId: s.app.id, kind: "production", key: "DATABASE_URL", value: "mine", secret: false, actorType: "user", actorUserId: owner.userId });
    const dry = await attach(owner, { app: "web" }, "main", { dryRun: true });
    expect(dry.statusCode, dry.body).toBe(200);
    const plan = dryRunPlanSchema.parse(dry.json());
    expect(plan.wouldDo[0]!.action).toBe("attach service");
    expect(plan.warnings.join(" ")).toMatch(/next deploy/);
    expect(plan.warnings.join(" ")).toMatch(/preview.*same database/);
    expect(plan.warnings.join(" ")).toMatch(/yours wins/);
    expect(await t.db.select().from(serviceAttachment)).toHaveLength(0);
    await attach(owner);
    const d = await detach(owner, "web", "main", { dryRun: true });
    expect(dryRunPlanSchema.parse(d.json()).wouldDo[0]!.action).toBe("detach service");
    expect(await t.db.select().from(serviceAttachment)).toHaveLength(1);
  });
});

describe("what an app gets", () => {
  it("receives the connection string as a secret for production and previews, and not once detached", async () => {
    const { owner, s } = await seed();
    await made(owner);
    await attach(owner);
    const creds = readCredentials((await t.db.select().from(service))[0]!.credentials, t.deps.key);
    for (const kind of ["production", "preview"] as const) {
      const { vars } = await envVarsFor(t.db, t.deps.key, s.app.id, kind);
      expect(vars).toEqual([{ key: "DATABASE_URL", value: `postgresql://app:${creds.password}@main:5432/app`, secret: true, runtimeOnly: true }]);
    }
    await detach(owner);
    expect((await envVarsFor(t.db, t.deps.key, s.app.id, "production")).vars).toEqual([]);
  });

  it("keeps the user's own variable of that name, and changes the hash when the attachment changes", async () => {
    const { owner, s } = await seed();
    await made(owner);
    const before = await envVarsFor(t.db, t.deps.key, s.app.id, "production");
    await attach(owner);
    const after = await envVarsFor(t.db, t.deps.key, s.app.id, "production");
    expect(after.hash).not.toBe(before.hash);
    await t.db.insert(envVar).values({ id: "evr_aaaaaaaaaaaaaaaaaaaaaaaaaa", organisationId: owner.organisationId, appId: s.app.id, kind: "production", key: "DATABASE_URL", value: "mine", secret: false, actorType: "user", actorUserId: owner.userId });
    expect((await envVarsFor(t.db, t.deps.key, s.app.id, "production")).vars).toEqual([{ key: "DATABASE_URL", value: "mine", secret: false }]);
    expect((await envVarsFor(t.db, t.deps.key, s.app.id, "preview")).vars.map((v) => v.key)).toEqual(["DATABASE_URL"]); // the preview has no variable of its own
  });
});

describe("changing, restarting, public access", () => {
  it("changes the memory limit: the service goes back to creating and a job recreates it", async () => {
    const { owner } = await seed();
    const svc = await made(owner);
    const before = (await jobs()).length;
    const res = await t.call(routes.servicesUpdate, { as: owner, params: { ...params, service: "main" }, body: { memoryMb: 512 } });
    expect(res.statusCode, res.body).toBe(202);
    expect(serviceSchema.parse(res.json())).toMatchObject({ id: svc.id, memoryMb: 512, status: "creating" });
    expect(await jobs()).toHaveLength(before + 1);
    expect(await actions()).toEqual(["service.create", "service.update"]);
  });

  it("refuses to change a service that is still being set up, and a dry run says what restarts", async () => {
    const { owner } = await seed();
    await create(owner);
    const res = await t.call(routes.servicesRestart, { as: owner, params: { ...params, service: "main" } });
    expect(res.statusCode).toBe(409);
    expect(res.json().detail).toMatchObject({ reason: "service_busy" });
    await settle((await t.db.select().from(service))[0]!.id);
    const dry = await t.call(routes.servicesUpdate, { as: owner, params: { ...params, service: "main" }, body: { memoryMb: 1024 }, query: { dryRun: true } });
    const plan = dryRunPlanSchema.parse(dry.json());
    expect(plan.warnings.join(" ")).toMatch(/connections drop/);
    expect((await t.db.select().from(service))[0]!.memoryMb).toBe(256);
  });

  it("restarts, and takes a service that failed back to creating", async () => {
    const { owner } = await seed();
    const svc = await made(owner);
    await t.db.update(service).set({ status: "failed", statusReason: "It exited with code 1." }).where(eq(service.id, svc.id));
    const res = await t.call(routes.servicesRestart, { as: owner, params: { ...params, service: "main" } });
    expect(res.statusCode, res.body).toBe(202);
    expect(serviceSchema.parse(res.json())).toMatchObject({ status: "creating", statusReason: null });
    expect(await actions()).toContain("service.restart");
  });

  it("turns public access on for the owner only, with a warning and a published port, and off again", async () => {
    const { owner, member } = await seed();
    const svc = await made(owner);
    const admin = await member("admin");
    const call = (as: Credentials, enabled: boolean, query: { dryRun?: boolean } = {}) => t.call(routes.servicesPublicAccess, { as, params: { ...params, service: "main" }, body: { enabled }, query });
    const refused = await call(admin, true);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().detail).toMatchObject({ reason: "owner_only" });
    expect((await call(owner, true, { dryRun: true })).statusCode).toBe(200);
    expect((await t.db.select().from(service))[0]).toMatchObject({ publicAccess: false, publicPort: null });

    const on = await call(owner, true);
    expect(on.statusCode, on.body).toBe(202);
    const body = servicePublicAccessSchema.parse(on.json());
    expect(body.warning).toMatch(/internet/);
    expect(body.service).toMatchObject({ id: svc.id, publicAccess: true, status: "creating" });
    const [row] = await t.db.select().from(service);
    expect(row!.publicPort).toBeGreaterThan(1023);
    await settle(svc.id);
    const url = serviceDetailSchema.parse((await get(owner)).json()).connection!.publicUrl!;
    expect(url).toMatch(new RegExp(`^postgresql://app:[^@]+@nomad\\.test:${row!.publicPort}/app\\?sslmode=require$`));

    const off = servicePublicAccessSchema.parse((await call(owner, false)).json());
    expect(off).toMatchObject({ warning: null, service: { publicAccess: false } });
    expect((await t.db.select().from(service))[0]!.publicPort).toBeNull();
    expect(serviceDetailSchema.parse((await get(owner)).json()).connection!.publicUrl).toBeNull();
    expect((await actions()).filter((a) => a === "service.public_access")).toHaveLength(2);
  });
});

describe("deleting", () => {
  it("names what is lost on a dry run, then removes the service and detaches its apps", async () => {
    const { owner } = await seed();
    await made(owner);
    await attach(owner);
    const dry = await remove(owner, "main", { dryRun: true });
    expect(dry.statusCode, dry.body).toBe(200);
    const plan = dryRunPlanSchema.parse(dry.json());
    expect(plan.wouldDo.map((w) => w.action)).toEqual(["detach app", "remove container", "delete volume", "remove private network"]);
    expect(plan.warnings.join(" ")).toMatch(/cannot be undone.*lost/);
    expect(plan.warnings.join(" ")).toMatch(/web.*DATABASE_URL/);
    expect(await t.db.select().from(service)).toHaveLength(1);

    const res = await remove(owner);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ deleted: true });
    expect(await t.db.select().from(service)).toHaveLength(0);
    expect(await t.db.select().from(serviceAttachment)).toHaveLength(0);
    const [event] = await t.db.select().from(auditEvent).where(eq(auditEvent.action, "service.delete"));
    expect(event!.detail).toMatchObject({ slug: "main", apps: ["web"] });
  });

  it("refuses to delete a service that is still being set up", async () => {
    const { owner } = await seed();
    await create(owner);
    expect((await remove(owner)).statusCode).toBe(409);
  });

  it("goes with its project, which a dry run lists, and detaches when the app is deleted", async () => {
    const { owner, s } = await seed();
    await made(owner);
    await attach(owner);
    expect((await t.call(routes.appsDelete, { as: owner, params: { project: "shop", app: "web" } })).statusCode).toBe(200);
    expect(await t.db.select().from(serviceAttachment)).toHaveLength(0);
    expect(await t.db.select().from(service)).toHaveLength(1);
    const dry = await t.call(routes.projectsDelete, { as: owner, params: { project: "shop" }, query: { dryRun: true } });
    const plan = dryRunPlanSchema.parse(dry.json());
    expect(plan.wouldDo.map((w) => `${w.action} ${w.target}`)).toContain("delete service shop/main");
    expect((await t.call(routes.projectsDelete, { as: owner, params: { project: "shop" } })).statusCode).toBe(200);
    expect(await t.db.select().from(service)).toHaveLength(0);
    expect(await t.db.select().from(project).where(eq(project.id, s.project.id))).toHaveLength(0);
  });
});

describe("the audit log", () => {
  it("never holds a password, a certificate or a connection string", async () => {
    const { owner } = await seed();
    await made(owner);
    const creds = readCredentials((await t.db.select().from(service))[0]!.credentials, t.deps.key);
    await attach(owner);
    await t.call(routes.servicesPublicAccess, { as: owner, params: { ...params, service: "main" }, body: { enabled: true } });
    const text = JSON.stringify(await t.db.select().from(auditEvent));
    for (const secret of [creds.password!, "BEGIN", "postgresql://", decrypt((await t.db.select().from(service))[0]!.credentials, t.deps.key)]) expect(text).not.toContain(secret);
    expect(await actions()).toEqual(["service.create", "service.attach", "service.public_access"]);
  });
});

