import { totalmem } from "node:os";
import { eq } from "drizzle-orm";
import { KEEP_PREVIOUS_LIVE_DEPLOYMENTS } from "../src/deploy/retention.ts";
import { beforeEach, describe, expect, it } from "vitest";
import { appSchema } from "@onenomad/schema/entities/app";
import type { ProjectRole } from "@onenomad/schema/entities/project-role";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { dryRunPlanSchema, pageOf } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import type { RouteBody } from "@onenomad/schema/routes/define";
import { app, auditEvent, deployment, environment, project, projectMember } from "../src/db/schema.ts";
import { seedOrganisation, seedProject, seedServer } from "./db.ts";
import { withTestApp, type Credentials, type SignedIn } from "./app.ts";

const t = withTestApp();
const page = pageOf(appSchema);
type CreateBody = RouteBody<typeof routes.appsCreate>;

async function person(owner: SignedIn, projectId: string, role?: ProjectRole): Promise<SignedIn> {
  const p = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
  if (role) await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId, userId: p.userId, role });
  return p;
}
/** A project with a readable slug, in the owner's organisation, with one server. */
async function seedShop(owner: SignedIn, slug = "shop") {
  await seedServer(t.db, owner.organisationId);
  const p = await seedProject(t.db, owner.organisationId, { name: slug });
  await t.db.update(project).set({ slug }).where(eq(project.id, p.id));
  return { ...p, slug };
}
const create = (as: Credentials, proj: string, body: Partial<CreateBody> & { name: string }, query: { dryRun?: boolean } = {}) =>
  t.call(routes.appsCreate, { as, params: { project: proj }, body: body as CreateBody, query });
const counts = async () => ({
  apps: (await t.db.select().from(app)).length,
  envs: (await t.db.select().from(environment)).length,
  audit: (await t.db.select().from(auditEvent)).length,
});

describe("appsCreate", () => {
  beforeEach(() => t.reset());

  it("creates an app with defaults, a production environment, the organisation's server, and an audit row", async () => {
    const owner = await t.signedInOwner();
    const shop = await seedShop(owner);
    const res = await create(owner, shop.slug, { name: "My Web App" });
    expect(res.statusCode).toBe(201);
    const body = appSchema.parse(res.json());
    expect(body).toMatchObject({
      name: "My Web App", slug: "my-web-app", projectId: shop.id, organisationId: owner.organisationId,
      source: { type: "upload" }, port: 3000, healthCheckPath: "/", cpuLimit: 1, memoryLimitMb: 512,
      buildSettings: { builder: "auto", rootDirectory: ".", installCommand: null, buildCommand: null, startCommand: null },
    });
    expect(body.rollbackVersionsKept).toBe(KEEP_PREVIOUS_LIVE_DEPLOYMENTS); // the number retention keeps, from the same constant
    const [srv] = await t.db.query.server.findMany();
    expect(body.serverId).toBe(srv!.id);
    const [env] = await t.db.select().from(environment);
    expect(env).toMatchObject({ appId: body.id, kind: "production", branch: null, organisationId: owner.organisationId });
    const [a] = await t.db.select().from(auditEvent);
    expect(a).toMatchObject({ action: "app.create", targetId: body.id, projectId: shop.id });
  });

  it("keeps given settings and adds a suffix on a slug clash", async () => {
    const owner = await t.signedInOwner();
    const shop = await seedShop(owner);
    const first = appSchema.parse((await create(owner, shop.slug, { name: "Api", port: 8080, memoryLimitMb: 256 })).json());
    expect(first).toMatchObject({ slug: "api", port: 8080, memoryLimitMb: 256, source: { type: "upload" } });
    expect((await t.db.select().from(environment))[0]!.branch).toBeNull();
    expect(appSchema.parse((await create(owner, shop.slug, { name: "API" })).json()).slug).toBe("api-2");
    // the same name in another project does not clash
    const other = await seedProject(t.db, owner.organisationId);
    expect(appSchema.parse((await create(owner, other.id, { name: "Api" })).json()).slug).toBe("api");
  });

  it("refuses what the server cannot honour, in words, and creates nothing: a github source, a root directory outside the upload, an absurd limit", async () => {
    const owner = await t.signedInOwner();
    const shop = await seedShop(owner);
    const before = await counts();
    const github = await create(owner, shop.slug, { name: "Gh", source: { type: "github", repo: "acme/api", branch: "main", repositoryId: 1, installationId: 2 } });
    expect(github.statusCode).toBe(400);
    expect(github.json()).toMatchObject({ code: "validation_failed", detail: { reason: "invalid_request" } });
    expect(JSON.stringify(github.json().detail.issues)).toMatch(/apps import/);
    for (const bad of [{ buildSettings: { rootDirectory: "../x" } }, { buildSettings: { rootDirectory: "/etc" } }, { buildSettings: { rootDirectory: "a\b" } }, { memoryLimitMb: 99_999_999 }, { cpuLimit: 0.0001 }, { healthCheckPath: "/a b" }, { buildSettings: { startCommand: "x".repeat(5000) } }]) {
      const res = await create(owner, shop.slug, { name: "Bad", ...(bad as Partial<CreateBody>) });
      expect(res.statusCode, JSON.stringify(bad).slice(0, 60)).toBe(400);
      expect(res.json().detail.reason).toBe("invalid_request");
    }
    expect(await counts()).toEqual(before);
  });

  it("trims the name, and derives the slug from the trimmed name", async () => {
    const owner = await t.signedInOwner();
    const shop = await seedShop(owner);
    const body = appSchema.parse((await create(owner, shop.slug, { name: "   My App  " })).json());
    expect(body).toMatchObject({ name: "My App", slug: "my-app" });
    expect((await create(owner, shop.slug, { name: "    " })).statusCode).toBe(400);
  });

  it("a new app has the build limits unset (the server defaults apply), and they can be set, within bounds", async () => {
    const owner = await t.signedInOwner();
    const shop = await seedShop(owner);
    const plain = appSchema.parse((await create(owner, shop.slug, { name: "Plain" })).json());
    expect(plain.buildSettings).toMatchObject({ buildMemoryLimitMb: null, buildTimeoutMinutes: null });
    const set = appSchema.parse((await create(owner, shop.slug, { name: "Big", memoryLimitMb: 128, buildSettings: { buildMemoryLimitMb: 2048, buildTimeoutMinutes: 45 } as CreateBody["buildSettings"] })).json());
    expect(set).toMatchObject({ memoryLimitMb: 128, buildSettings: { buildMemoryLimitMb: 2048, buildTimeoutMinutes: 45 } });
    for (const buildSettings of [{ buildMemoryLimitMb: 255 }, { buildMemoryLimitMb: 65537 }, { buildMemoryLimitMb: 512.5 }, { buildTimeoutMinutes: 0 }, { buildTimeoutMinutes: 241 }]) {
      const res = await create(owner, shop.slug, { name: "Bad", buildSettings: buildSettings as CreateBody["buildSettings"] });
      expect(res.json().code, JSON.stringify(buildSettings)).toBe("validation_failed");
    }
  });

  it("refuses a memory limit above the host's memory, for the app and for its build", async () => {
    const owner = await t.signedInOwner();
    const shop = await seedShop(owner);
    const above = Math.ceil(totalmem() / 1048576) + 1;
    for (const body of [{ memoryLimitMb: above }, { buildSettings: { buildMemoryLimitMb: above } as CreateBody["buildSettings"] }]) {
      const res = await create(owner, shop.slug, { name: "Huge", ...body });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: "validation_failed", detail: { reason: "invalid_request" } });
    }
  });

  it("refuses bad settings and says there is no server when the organisation has none", async () => {
    const owner = await t.signedInOwner();
    const p = await seedProject(t.db, owner.organisationId);
    expect((await create(owner, p.id, { name: "A", port: 0 })).json().code).toBe("validation_failed");
    expect((await create(owner, p.id, { name: "A" })).json()).toMatchObject({ code: "conflict", message: expect.stringMatching(/no server/) });
  });

  it("a dry run names what it would create and changes nothing", async () => {
    const owner = await t.signedInOwner();
    const shop = await seedShop(owner);
    await create(owner, shop.slug, { name: "Web" });
    const before = await counts();
    const res = await create(owner, shop.slug, { name: "Web" }, { dryRun: true });
    expect(res.statusCode).toBe(200);
    const plan = dryRunPlanSchema.parse(res.json());
    expect(plan.wouldDo.map((w) => [w.action, w.target])).toEqual([["create app", "shop/web-2"], ["create environment", "shop/web-2"]]);
    expect(await counts()).toEqual(before);
  });

  it("needs project admin and the deploy scope", async () => {
    const owner = await t.signedInOwner();
    const shop = await seedShop(owner);
    expect((await create(await person(owner, shop.id, "developer"), shop.slug, { name: "A" })).json().code).toBe("forbidden");
    expect((await create(await person(owner, shop.id, "viewer"), shop.slug, { name: "A" })).json().code).toBe("forbidden");
    expect((await create(await person(owner, shop.id), shop.slug, { name: "A" })).json().code).toBe("not_found");
    expect((await create(await t.signedInOwner(), shop.slug, { name: "A" })).json().code).toBe("not_found");
    expect((await create(await t.tokenFor(owner, { scopes: ["logs:read"] }), shop.slug, { name: "A" })).json().code).toBe("missing_scope");
    const elsewhere = await seedProject(t.db, owner.organisationId);
    expect((await create(await t.tokenFor(owner, { projectIds: [elsewhere.id] }), shop.slug, { name: "A" })).json().code).toBe("forbidden");
    expect(await t.db.select().from(app)).toHaveLength(0);
    expect((await create(await person(owner, shop.id, "admin"), shop.slug, { name: "A" })).statusCode).toBe(201);
    expect((await create(await t.tokenFor(owner, { projectIds: [shop.id] }), shop.slug, { name: "B" })).statusCode).toBe(201);
  });
});

describe("appsList and appsGet", () => {
  beforeEach(() => t.reset());

  it("lists a project's apps newest first with paging, and only for someone who may see the project", async () => {
    const owner = await t.signedInOwner();
    const shop = await seedShop(owner);
    const ids = [];
    for (const name of ["one", "two", "three"]) ids.push(appSchema.parse((await create(owner, shop.slug, { name })).json()).id);
    const list = (as: Credentials, query = {}) => t.call(routes.appsList, { as, params: { project: shop.slug }, query });
    const first = page.parse((await list(owner, { limit: 2 })).json());
    expect(first.items.map((a) => a.id)).toEqual([ids[2], ids[1]]);
    const second = page.parse((await list(owner, { limit: 2, cursor: first.nextCursor! })).json());
    expect(second.items.map((a) => a.id)).toEqual([ids[0]]);
    expect(second.nextCursor).toBeNull();
    expect(page.parse((await list(await person(owner, shop.id, "viewer"))).json()).items).toHaveLength(3);
    expect((await list(await person(owner, shop.id))).statusCode).toBe(404);
    expect((await list(await t.signedInOwner())).statusCode).toBe(404);
  });

  it("does not list another project's apps", async () => {
    const owner = await t.signedInOwner();
    const shop = await seedShop(owner);
    const other = await seedProject(t.db, owner.organisationId);
    await create(owner, other.id, { name: "Hidden" });
    await create(owner, shop.slug, { name: "Shown" });
    const res = await t.call(routes.appsList, { as: owner, params: { project: shop.slug } });
    expect(page.parse(res.json()).items.map((a) => a.name)).toEqual(["Shown"]);
  });

  it("gets by slug and by id, in a project given by slug or id; a wrong pair is not_found", async () => {
    const owner = await t.signedInOwner();
    const shop = await seedShop(owner);
    const other = await seedProject(t.db, owner.organisationId);
    const a = appSchema.parse((await create(owner, shop.slug, { name: "Web" })).json());
    for (const [pr, ar] of [[shop.slug, "web"], [shop.id, a.id], [shop.slug, a.id]] as const) {
      const res = await t.call(routes.appsGet, { as: owner, params: { project: pr, app: ar } });
      expect(appSchema.parse(res.json()).id).toBe(a.id);
    }
    expect((await t.call(routes.appsGet, { as: owner, params: { project: other.id, app: "web" } })).statusCode).toBe(404);
    expect((await t.call(routes.appsGet, { as: owner, params: { project: shop.slug, app: "nope" } })).statusCode).toBe(404);
    const viewer = await person(owner, shop.id, "viewer");
    expect((await t.call(routes.appsGet, { as: viewer, params: { project: shop.slug, app: "web" } })).statusCode).toBe(200);
    expect((await t.call(routes.appsGet, { as: await person(owner, shop.id), params: { project: shop.slug, app: "web" } })).statusCode).toBe(404);
    expect((await t.call(routes.appsGet, { as: await t.signedInOwner(), params: { project: shop.slug, app: "web" } })).statusCode).toBe(404);
  });
});

describe("appsUpdate", () => {
  beforeEach(() => t.reset());
  const update = (as: Credentials, body: RouteBody<typeof routes.appsUpdate>, query: { dryRun?: boolean } = {}) =>
    t.call(routes.appsUpdate, { as, params: { project: "shop", app: "web" }, body, query });

  it("changes only what was sent, merges build settings, keeps the slug, and audits what changed", async () => {
    const owner = await t.signedInOwner();
    const shop = await seedShop(owner);
    await create(owner, shop.slug, { name: "Web", buildSettings: { builder: "auto", rootDirectory: "web", installCommand: null, buildCommand: "make", startCommand: null } });
    const res = await update(owner, { name: "Website", port: 8080, buildSettings: { startCommand: "node server.js" } });
    expect(res.statusCode).toBe(200);
    expect(appSchema.parse(res.json())).toMatchObject({
      name: "Website", slug: "web", port: 8080, memoryLimitMb: 512,
      buildSettings: { rootDirectory: "web", buildCommand: "make", startCommand: "node server.js" },
    });
    const [a] = await t.db.select().from(auditEvent).where(eq(auditEvent.action, "app.update"));
    expect(a).toMatchObject({ projectId: shop.id, detail: { changes: { name: { from: "Web", to: "Website" }, port: { from: 3000, to: 8080 } } } });
    // a setting waits for the next deploy and the answer says so; a rename alone does not
    expect(res.json()).toMatchObject({ appliesOnNextDeploy: true, note: expect.stringContaining("next deploy") });
    expect((await update(owner, { name: "Site" })).json()).toMatchObject({ name: "Site", appliesOnNextDeploy: false, note: null });
    // sending what is already set changes nothing and writes no audit row
    expect((await update(owner, { port: 8080 })).json()).toMatchObject({ appliesOnNextDeploy: false, note: null });
    expect(await t.db.select().from(auditEvent).where(eq(auditEvent.action, "app.update"))).toHaveLength(2);
  });

  it("sets and clears the build limits as a true partial, validates them, and reads an old row (saved without them) as the defaults", async () => {
    const owner = await t.signedInOwner();
    const shop = await seedShop(owner);
    await create(owner, shop.slug, { name: "Web", buildSettings: { builder: "auto", rootDirectory: "web", installCommand: null, buildCommand: "make", startCommand: null } as CreateBody["buildSettings"] });
    // An app saved before the build limits existed: its stored settings lack both keys.
    await t.db.update(app).set({ buildSettings: { builder: "auto", rootDirectory: "web", installCommand: null, buildCommand: "make", startCommand: null } });
    const old = await t.call(routes.appsGet, { as: owner, params: { project: "shop", app: "web" } });
    expect(appSchema.parse(old.json()).buildSettings).toEqual({ builder: "auto", rootDirectory: "web", installCommand: null, buildCommand: "make", startCommand: null, buildMemoryLimitMb: null, buildTimeoutMinutes: null });
    // Setting one limit leaves the other settings, and the other limit, alone.
    const one = await update(owner, { buildSettings: { buildMemoryLimitMb: 2048 } });
    expect(appSchema.parse(one.json()).buildSettings).toMatchObject({ rootDirectory: "web", buildCommand: "make", buildMemoryLimitMb: 2048, buildTimeoutMinutes: null });
    expect(one.json()).toMatchObject({ appliesOnNextDeploy: true });
    expect(appSchema.parse((await update(owner, { buildSettings: { buildTimeoutMinutes: 60 } })).json()).buildSettings).toMatchObject({ buildMemoryLimitMb: 2048, buildTimeoutMinutes: 60 });
    // Sending what is already set changes nothing; null goes back to the default.
    expect((await update(owner, { buildSettings: { buildTimeoutMinutes: 60 } })).json()).toMatchObject({ appliesOnNextDeploy: false });
    expect(appSchema.parse((await update(owner, { buildSettings: { buildMemoryLimitMb: null } })).json()).buildSettings).toMatchObject({ buildMemoryLimitMb: null, buildTimeoutMinutes: 60 });
    for (const buildSettings of [{ buildMemoryLimitMb: 100 }, { buildMemoryLimitMb: 70000 }, { buildTimeoutMinutes: 0 }, { buildTimeoutMinutes: 1000 }, { buildTimeoutMinutes: 1.5 }]) {
      expect((await update(owner, { buildSettings })).json().code, JSON.stringify(buildSettings)).toBe("validation_failed");
    }
    // Clearing a limit on an old row that never had it is not a change.
    await t.db.update(app).set({ buildSettings: { builder: "auto", rootDirectory: "web", installCommand: null, buildCommand: "make", startCommand: null } });
    expect((await update(owner, { buildSettings: { buildTimeoutMinutes: null } })).json()).toMatchObject({ appliesOnNextDeploy: false });
  });

  it("skewProtectionMinutes: 60 by default, 0 turns it off, 1440 is the most; it is audited, waits for the next deploy, and the developer role may set it (task 5.3)", async () => {
    const owner = await t.signedInOwner();
    const shop = await seedShop(owner);
    expect(appSchema.parse((await create(owner, shop.slug, { name: "Web" })).json()).skewProtectionMinutes).toBe(60);
    const off = await update(owner, { skewProtectionMinutes: 0 });
    expect(appSchema.parse(off.json())).toMatchObject({ skewProtectionMinutes: 0 });
    expect(off.json()).toMatchObject({ appliesOnNextDeploy: true });
    expect((await t.db.select().from(app))[0]!.skewProtectionMinutes).toBe(0);
    expect((await t.db.select().from(auditEvent).where(eq(auditEvent.action, "app.update")))[0]).toMatchObject({ detail: { changes: { skewProtectionMinutes: { from: 60, to: 0 } } } });
    expect(appSchema.parse((await update(owner, { skewProtectionMinutes: 1440 })).json()).skewProtectionMinutes).toBe(1440);
    expect((await update(owner, { skewProtectionMinutes: 1440 })).json()).toMatchObject({ appliesOnNextDeploy: false }); // already so
    for (const bad of [-1, 1441, 1.5, "60"]) {
      expect((await update(owner, { skewProtectionMinutes: bad as number })).json().code, String(bad)).toBe("validation_failed");
    }
    expect((await t.db.select().from(app))[0]!.skewProtectionMinutes).toBe(1440);
    expect((await update(await person(owner, shop.id, "viewer"), { skewProtectionMinutes: 5 })).json().code).toBe("forbidden");
    expect((await update(await person(owner, shop.id, "developer"), { skewProtectionMinutes: 5 })).statusCode).toBe(200);
    expect(appSchema.parse((await t.call(routes.appsGet, { as: owner, params: { project: "shop", app: "web" } })).json()).skewProtectionMinutes).toBe(5);
  });

  it("a dry run lists the changes, says they apply on the next deploy, and changes nothing", async () => {
    const owner = await t.signedInOwner();
    const shop = await seedShop(owner);
    await create(owner, shop.slug, { name: "Web" });
    const before = await counts();
    const res = await update(owner, { memoryLimitMb: 1024 }, { dryRun: true });
    const plan = dryRunPlanSchema.parse(res.json());
    expect(plan.wouldDo[0]).toMatchObject({ action: "update app", target: "shop/web", detail: { memoryLimitMb: { from: 512, to: 1024 } } });
    expect(plan.warnings.join(" ")).toMatch(/next deploy/);
    expect((await t.db.select().from(app))[0]!.memoryLimitMb).toBe(512);
    expect(await counts()).toEqual(before);
  });

  it("needs the developer role: a viewer is forbidden, a non-member gets not_found, a token needs deploy", async () => {
    const owner = await t.signedInOwner();
    const shop = await seedShop(owner);
    await create(owner, shop.slug, { name: "Web" });
    expect((await update(await person(owner, shop.id, "viewer"), { port: 81 })).json().code).toBe("forbidden");
    expect((await update(await person(owner, shop.id), { port: 81 })).json().code).toBe("not_found");
    expect((await update(await t.signedInOwner(), { port: 81 })).json().code).toBe("not_found");
    expect((await update(await t.tokenFor(owner, { scopes: ["logs:read"] }), { port: 81 })).json().code).toBe("missing_scope");
    expect((await update(await person(owner, shop.id, "developer"), { port: 81 })).statusCode).toBe(200);
    expect((await update(await t.tokenFor(owner), { port: 82 })).statusCode).toBe(200);
  });
});

describe("appsDelete", () => {
  beforeEach(() => t.reset());
  const del = (as: Credentials, query: { dryRun?: boolean } = {}) => t.call(routes.appsDelete, { as, params: { project: "shop", app: "web" }, query });

  async function seedWeb(owner: SignedIn, deployments = 0) {
    const shop = await seedShop(owner);
    const a = appSchema.parse((await create(owner, shop.slug, { name: "Web" })).json());
    const [env] = await t.db.select().from(environment).where(eq(environment.appId, a.id));
    for (let i = 0; i < deployments; i++) {
      await t.db.insert(deployment).values({
        id: newId(idPrefixes.deployment), organisationId: owner.organisationId, appId: a.id, environmentId: env!.id,
        ref: "r", status: "failed", actorType: "user", actorUserId: owner.userId,
      });
    }
    return { shop, app: a };
  }

  it("deletes the app, its environments and deployments when nothing exists outside the database, and audits it", async () => {
    const owner = await t.signedInOwner();
    const { shop, app: a } = await seedWeb(owner);
    const other = await create(owner, shop.slug, { name: "Keep" });
    const res = await del(owner);
    expect(res.statusCode).toBe(200);
    expect(routes.appsDelete.response.parse(res.json())).toEqual({ id: a.id, deleted: true });
    expect((await t.db.select().from(app)).map((r) => r.slug)).toEqual([other.json().slug]);
    expect(await t.db.select().from(environment)).toHaveLength(1);
    const [audit] = await t.db.select().from(auditEvent).where(eq(auditEvent.action, "app.delete"));
    expect(audit).toMatchObject({ targetId: a.id, projectId: shop.id, detail: { slug: "web", project: "shop" } });
    expect((await del(owner)).statusCode).toBe(404);
  });

  it("a dry run says what would be lost and deletes nothing", async () => {
    const owner = await t.signedInOwner();
    await seedWeb(owner, 3);
    const before = await counts();
    const res = await del(owner, { dryRun: true });
    expect(res.statusCode).toBe(200);
    const plan = dryRunPlanSchema.parse(res.json());
    expect(plan.summary).toMatch(/3 deployment/);
    for (const word of ["images", "logs", "uploaded sources", "build cache"]) expect(JSON.stringify(plan.wouldDo)).toContain(word);
    expect(plan.warnings.join(" ")).toMatch(/cannot be undone/);
    expect(await counts()).toEqual(before);
    expect(await t.db.select().from(deployment)).toHaveLength(3);
  });

  it("when the proxy cannot be reached the delete fails, keeps the app, and can be repeated", async () => {
    const owner = await t.signedInOwner();
    await seedWeb(owner, 1); // a deployment means a route may exist, so Caddy is asked; the test config points at a dead port
    const res = await del(owner);
    expect(res.statusCode).toBe(500);
    expect(res.json().message).toMatch(/proxy/i);
    expect(await t.db.select().from(app)).toHaveLength(1);
    expect(await t.db.select().from(auditEvent).where(eq(auditEvent.action, "app.delete"))).toHaveLength(0);
  });

  it("needs project admin and the delete scope", async () => {
    const owner = await t.signedInOwner();
    const { shop } = await seedWeb(owner);
    expect((await del(await person(owner, shop.id, "developer"))).json().code).toBe("forbidden");
    expect((await del(await person(owner, shop.id, "viewer"))).json().code).toBe("forbidden");
    expect((await del(await person(owner, shop.id))).json().code).toBe("not_found");
    expect((await del(await t.signedInOwner())).json().code).toBe("not_found");
    expect((await del(await t.tokenFor(owner))).json().code).toBe("missing_scope");
    const elsewhere = await seedProject(t.db, owner.organisationId);
    expect((await del(await t.tokenFor(owner, { scopes: ["delete"], projectIds: [elsewhere.id] }))).json().code).toBe("forbidden");
    expect(await t.db.select().from(app)).toHaveLength(1);
    expect((await del(await t.tokenFor(owner, { scopes: ["delete"], projectIds: [shop.id] }))).statusCode).toBe(200);
  });

  it("a project admin who is not the owner may delete; another organisation's app survives", async () => {
    const owner = await t.signedInOwner();
    const { shop } = await seedWeb(owner);
    const org2 = await seedOrganisation(t.db);
    const srv2 = await seedServer(t.db, org2.id);
    const p2 = await seedProject(t.db, org2.id);
    await t.db.update(project).set({ slug: "shop" }).where(eq(project.id, p2.id));
    await t.db.insert(app).values({
      id: newId(idPrefixes.app), organisationId: org2.id, projectId: p2.id, serverId: srv2.id, name: "Web", slug: "web", source: { type: "upload" },
      buildSettings: { builder: "auto", rootDirectory: ".", installCommand: null, buildCommand: null, startCommand: null },
    });
    expect((await del(await person(owner, shop.id, "admin"))).statusCode).toBe(200);
    expect((await t.db.select().from(app)).map((a) => a.organisationId)).toEqual([org2.id]);
  });
});
