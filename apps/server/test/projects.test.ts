import { beforeEach, describe, expect, it } from "vitest";
import type { ProjectRole } from "@onenomad/schema/entities/project-role";
import { projectSchema } from "@onenomad/schema/entities/project";
import { dryRunPlanSchema, pageOf } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import { app, auditEvent, deployment, environment, project, projectMember } from "../src/db/schema.ts";
import { seedOrganisation, seedProject, seedServer } from "./db.ts";
import { withTestApp, type Credentials, type SignedIn } from "./app.ts";
import { seedDeployable, seedDeployment } from "./deploy-seed.ts";
import { eq } from "drizzle-orm";
import { idPrefixes, newId } from "@onenomad/schema/ids";

const t = withTestApp();
const page = pageOf(projectSchema);
const projectListPage = routes.projectsList.response;

/** A person in the owner's organisation with this role on one project (no role: a person with no membership). */
async function person(owner: SignedIn, projectId: string, role?: ProjectRole): Promise<SignedIn> {
  const p = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
  if (role) await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId, userId: p.userId, role });
  return p;
}
const create = (as: Credentials, body: { name: string; slug?: string }, query: { dryRun?: boolean } = {}) =>
  t.call(routes.projectsCreate, { as, body, query });
const counts = async () => ({
  projects: (await t.db.select().from(project)).length,
  members: (await t.db.select().from(projectMember)).length,
  audit: (await t.db.select().from(auditEvent)).length,
});

describe("projectsCreate", () => {
  beforeEach(() => t.reset());

  it("creates a project with a slug from the name, makes the creator its admin and audits it", async () => {
    const owner = await t.signedInOwner();
    const res = await create(owner, { name: "Café Web App!" });
    expect(res.statusCode).toBe(201);
    const body = projectSchema.parse(res.json());
    expect(body).toMatchObject({ name: "Café Web App!", slug: "cafe-web-app", organisationId: owner.organisationId });
    const [m] = await t.db.select().from(projectMember);
    expect(m).toMatchObject({ projectId: body.id, userId: owner.userId, role: "admin" });
    const [a] = await t.db.select().from(auditEvent);
    expect(a).toMatchObject({ action: "project.create", targetId: body.id, projectId: body.id, actorUserId: owner.userId });
  });

  it("adds a suffix when the slug is taken, and refuses an explicit slug that is taken", async () => {
    const owner = await t.signedInOwner();
    const slugs = [];
    for (let i = 0; i < 3; i++) slugs.push(projectSchema.parse((await create(owner, { name: "Shop" })).json()).slug);
    expect(slugs).toEqual(["shop", "shop-2", "shop-3"]);
    const clash = await create(owner, { name: "Other", slug: "shop" });
    expect(clash.statusCode).toBe(409);
    expect(clash.json().code).toBe("conflict");
    expect(projectSchema.parse((await create(owner, { name: "x", slug: "mine" })).json()).slug).toBe("mine");
    expect(projectSchema.parse((await create(owner, { name: "!!!" })).json()).slug).toBe("project");
  });

  it("the same name in another organisation does not clash", async () => {
    const a = await t.signedInOwner();
    const b = await t.signedInOwner();
    await create(a, { name: "Shop" });
    expect(projectSchema.parse((await create(b, { name: "Shop" })).json()).slug).toBe("shop");
  });

  it("a dry run says what it would create and changes nothing", async () => {
    const owner = await t.signedInOwner();
    await create(owner, { name: "Shop" });
    const before = await counts();
    const res = await create(owner, { name: "Shop" }, { dryRun: true });
    expect(res.statusCode).toBe(200);
    const plan = dryRunPlanSchema.parse(res.json());
    expect(plan.wouldDo.map((w) => [w.action, w.target])).toEqual([["create project", "shop-2"], ["add project admin", owner.userId]]);
    expect(await counts()).toEqual(before);
  });

  it("only the owner may create: a project admin, and a token for a limited list, may not", async () => {
    const owner = await t.signedInOwner();
    const p = await seedProject(t.db, owner.organisationId, { member: { userId: owner.userId } });
    const admin = await person(owner, p.id, "admin");
    expect((await create(admin, { name: "X" })).json()).toMatchObject({ code: "forbidden" });
    expect((await create(await t.tokenFor(owner, { scopes: ["logs:read"] }), { name: "X" })).json()).toMatchObject({ code: "missing_scope" });
    expect((await create(await t.tokenFor(owner, { projectIds: [p.id] }), { name: "X" })).json()).toMatchObject({ code: "forbidden" });
    expect((await create(await t.tokenFor(owner), { name: "X" })).statusCode).toBe(201);
    expect((await create({ headers: {}, userId: "", organisationId: "" }, { name: "X" })).statusCode).toBe(401);
  });
});

describe("projectsList and projectsGet", () => {
  beforeEach(() => t.reset());

  it("lists newest first with paging, only what the person may see", async () => {
    const owner = await t.signedInOwner();
    const ids = [];
    for (const name of ["one", "two", "three"]) ids.push(projectSchema.parse((await create(owner, { name })).json()).id);
    const first = page.parse((await t.call(routes.projectsList, { as: owner, query: { limit: 2 } })).json());
    expect(first.items.map((p) => p.id)).toEqual([ids[2], ids[1]]);
    expect(first.nextCursor).toBeTruthy();
    const second = page.parse((await t.call(routes.projectsList, { as: owner, query: { limit: 2, cursor: first.nextCursor! } })).json());
    expect(second.items.map((p) => p.id)).toEqual([ids[0]]);
    expect(second.nextCursor).toBeNull();
    expect((await t.call(routes.projectsList, { as: owner, query: { cursor: "nonsense" } })).json().code).toBe("validation_failed");
  });

  it("carries each project's apps with their address and the status of the newest deployment", async () => {
    const owner = await t.signedInOwner();
    const one = await seedDeployable(t.db, owner.organisationId, { projectSlug: "alpha", appSlug: "web" });
    const two = await seedDeployable(t.db, owner.organisationId, { projectSlug: "beta", appSlug: "api" });
    await seedDeployment(t.db, one, owner.userId, { status: "superseded", index: 0 });
    await seedDeployment(t.db, one, owner.userId, { status: "live", index: 1 });
    await seedDeployment(t.db, one, owner.userId, { status: "building", index: 2 });
    const items = projectListPage.parse((await t.call(routes.projectsList, { as: owner })).json()).items;
    const alpha = items.find((p) => p.slug === "alpha")!;
    const beta = items.find((p) => p.slug === "beta")!;
    // The older one still serves, so there is an address, while the newest deployment is still building.
    expect(alpha.apps).toEqual([{ id: one.app.id, slug: "web", name: "Web", url: expect.stringMatching(/^http:\/\/web-alpha\./), downSince: null, latestDeploymentStatus: "building" }]);
    expect(beta.apps).toEqual([{ id: two.app.id, slug: "api", name: "Web", url: null, downSince: null, latestDeploymentStatus: null }]);
  });

  it("takes the newest status from production only, so a failed preview does not mark the app failed", async () => {
    const owner = await t.signedInOwner();
    const s = await seedDeployable(t.db, owner.organisationId, { projectSlug: "gamma", appSlug: "web" });
    await seedDeployment(t.db, s, owner.userId, { status: "live", index: 0 });
    const [preview] = await t.db.insert(environment).values({
      id: newId(idPrefixes.environment), organisationId: owner.organisationId, appId: s.app.id, kind: "preview", branch: "feature",
    }).returning();
    await seedDeployment(t.db, s, owner.userId, { status: "failed", index: 1, environmentId: preview!.id });
    const items = projectListPage.parse((await t.call(routes.projectsList, { as: owner })).json()).items;
    expect(items.find((p) => p.slug === "gamma")!.apps[0]!.latestDeploymentStatus).toBe("live");
  });

  it("a member sees only their project; a token also only the projects on its list; another organisation sees none", async () => {
    const owner = await t.signedInOwner();
    const a = await seedProject(t.db, owner.organisationId, { name: "A" });
    const b = await seedProject(t.db, owner.organisationId, { name: "B" });
    await t.db.update(project).set({ slug: "a" }).where(eq(project.id, a.id));
    await t.db.update(project).set({ slug: "b" }).where(eq(project.id, b.id));
    const viewer = await person(owner, a.id, "viewer");
    const names = async (as: Credentials) => page.parse((await t.call(routes.projectsList, { as })).json()).items.map((p) => p.name).sort();
    expect(await names(owner)).toEqual(["A", "B"]);
    expect(await names(viewer)).toEqual(["A"]);
    expect(await names(await t.tokenFor(owner, { projectIds: [b.id] }))).toEqual(["B"]);
    expect(await names(await person(owner, a.id))).toEqual([]);
    expect(await names(await t.signedInOwner())).toEqual([]);
  });

  it("gets by id and by slug; a non-member and another organisation get not_found", async () => {
    const owner = await t.signedInOwner();
    const p = projectSchema.parse((await create(owner, { name: "Shop" })).json());
    for (const ref of [p.id, p.slug]) {
      const res = await t.call(routes.projectsGet, { as: owner, params: { project: ref } });
      expect(projectSchema.parse(res.json()).id).toBe(p.id);
    }
    const viewer = await person(owner, p.id, "viewer");
    expect((await t.call(routes.projectsGet, { as: viewer, params: { project: "shop" } })).statusCode).toBe(200);
    const stranger = await person(owner, p.id);
    expect((await t.call(routes.projectsGet, { as: stranger, params: { project: "shop" } })).statusCode).toBe(404);
    const other = await t.signedInOwner();
    expect((await t.call(routes.projectsGet, { as: other, params: { project: p.id } })).statusCode).toBe(404);
    expect((await t.call(routes.projectsGet, { as: owner, params: { project: "nope" } })).statusCode).toBe(404);
    const limited = await t.tokenFor(owner, { projectIds: [(await seedProject(t.db, owner.organisationId)).id] });
    expect((await t.call(routes.projectsGet, { as: limited, params: { project: p.id } })).json().code).toBe("forbidden");
  });
});

describe("projectsUpdate", () => {
  beforeEach(() => t.reset());

  it("renames, keeps the slug, audits, and refuses a slug in the input", async () => {
    const owner = await t.signedInOwner();
    const p = projectSchema.parse((await create(owner, { name: "Shop" })).json());
    const res = await t.call(routes.projectsUpdate, { as: owner, params: { project: p.slug }, body: { name: "Store" } });
    expect(projectSchema.parse(res.json())).toMatchObject({ id: p.id, name: "Store", slug: "shop" });
    const bad = await t.call(routes.projectsUpdate, { as: owner, params: { project: p.slug }, body: { slug: "store" } as never });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ code: "validation_failed" });
    expect(JSON.stringify(bad.json().detail.issues)).toContain("slug");
    const audits = await t.db.select().from(auditEvent).where(eq(auditEvent.action, "project.update"));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ targetId: p.id, projectId: p.id });
  });

  it("a dry run changes nothing", async () => {
    const owner = await t.signedInOwner();
    const p = projectSchema.parse((await create(owner, { name: "Shop" })).json());
    const before = await counts();
    const res = await t.call(routes.projectsUpdate, { as: owner, params: { project: p.slug }, body: { name: "Store" }, query: { dryRun: true } });
    expect(dryRunPlanSchema.parse(res.json()).wouldDo[0]).toMatchObject({ action: "rename project", detail: { from: "Shop", to: "Store" } });
    expect((await t.db.select().from(project))[0]!.name).toBe("Shop");
    expect(await counts()).toEqual(before);
  });

  it("needs the project admin role: developer and viewer are forbidden, a non-member gets not_found", async () => {
    const owner = await t.signedInOwner();
    const p = await seedProject(t.db, owner.organisationId);
    const update = (as: Credentials) => t.call(routes.projectsUpdate, { as, params: { project: p.id }, body: { name: "New" } });
    expect((await update(await person(owner, p.id, "developer"))).json().code).toBe("forbidden");
    expect((await update(await person(owner, p.id, "viewer"))).json().code).toBe("forbidden");
    expect((await update(await person(owner, p.id))).json().code).toBe("not_found");
    expect((await update(await t.signedInOwner())).json().code).toBe("not_found");
    expect((await update(await t.tokenFor(owner, { scopes: ["logs:read"] }))).json().code).toBe("missing_scope");
    expect((await update(await person(owner, p.id, "admin"))).statusCode).toBe(200);
  });
});

describe("projectsDelete", () => {
  beforeEach(() => t.reset());

  /** A project with two apps; the first has two deployments. Nothing exists outside the database. */
  async function seedTree(owner: SignedIn) {
    const server = await seedServer(t.db, owner.organisationId);
    const p = await seedProject(t.db, owner.organisationId, { name: "Shop" });
    await t.db.update(project).set({ slug: "shop" }).where(eq(project.id, p.id));
    p.slug = "shop";
    const apps = [];
    for (const slug of ["web", "api"]) {
      const [a] = await t.db.insert(app).values({
        id: newId(idPrefixes.app), organisationId: owner.organisationId, projectId: p.id, serverId: server.id, name: slug, slug,
        source: { type: "upload" }, buildSettings: { builder: "auto", rootDirectory: ".", installCommand: null, buildCommand: null, startCommand: null },
      }).returning();
      const [env] = await t.db.insert(environment).values({ id: newId(idPrefixes.environment), organisationId: owner.organisationId, appId: a!.id, kind: "production", branch: null }).returning();
      apps.push({ app: a!, env: env! });
    }
    return { project: p, apps };
  }
  const del = (as: Credentials, ref: string, query: { dryRun?: boolean } = {}) => t.call(routes.projectsDelete, { as, params: { project: ref }, query });

  it("deletes the project and its apps when nothing exists outside the database, and audits it", async () => {
    const owner = await t.signedInOwner();
    const tree = await seedTree(owner);
    const res = await del(owner, "shop");
    expect(res.statusCode).toBe(200);
    expect(routes.projectsDelete.response.parse(res.json())).toEqual({ id: tree.project.id, deleted: true });
    expect(await t.db.select().from(project)).toHaveLength(0);
    expect(await t.db.select().from(app)).toHaveLength(0);
    expect(await t.db.select().from(environment)).toHaveLength(0);
    const [a] = await t.db.select().from(auditEvent).where(eq(auditEvent.action, "project.delete"));
    expect(a).toMatchObject({ targetId: tree.project.id, projectId: null, detail: { slug: "shop", apps: expect.arrayContaining(["web", "api"]) } });
    expect((await del(owner, "shop")).statusCode).toBe(404);
  });

  it("a dry run lists every app and the deployment count, and deletes nothing", async () => {
    const owner = await t.signedInOwner();
    const tree = await seedTree(owner);
    for (let i = 0; i < 2; i++) {
      await t.db.insert(deployment).values({
        id: newId(idPrefixes.deployment), organisationId: owner.organisationId, appId: tree.apps[0]!.app.id, environmentId: tree.apps[0]!.env.id,
        ref: "r", status: "failed", actorType: "user", actorUserId: owner.userId,
      });
    }
    const before = await counts();
    const res = await del(owner, "shop", { dryRun: true });
    expect(res.statusCode).toBe(200);
    const plan = dryRunPlanSchema.parse(res.json());
    const deletes = plan.wouldDo.filter((w) => w.action === "delete app").sort((a, b) => b.target.localeCompare(a.target));
    expect(deletes.map((w) => [w.target, w.detail?.deployments])).toEqual([["shop/web", 2], ["shop/api", 0]]);
    for (const word of ["images", "deployment logs", "uploaded sources"]) expect(JSON.stringify(deletes[0]!.detail)).toContain(word);
    expect(plan.warnings.join(" ")).toMatch(/cannot be undone/);
    expect(await counts()).toEqual(before);
    expect(await t.db.select().from(app)).toHaveLength(2);
  });

  it("needs admin and the delete scope", async () => {
    const owner = await t.signedInOwner();
    const tree = await seedTree(owner);
    const id = tree.project.id;
    expect((await del(await person(owner, id, "developer"), id)).json().code).toBe("forbidden");
    expect((await del(await person(owner, id, "viewer"), id)).json().code).toBe("forbidden");
    expect((await del(await person(owner, id), id)).json().code).toBe("not_found");
    expect((await del(await t.signedInOwner(), id)).json().code).toBe("not_found");
    expect((await del(await t.tokenFor(owner), id)).json().code).toBe("missing_scope");
    expect((await del(await t.tokenFor(owner, { scopes: ["delete"], projectIds: [(await seedProject(t.db, owner.organisationId)).id] }), id)).json().code).toBe("forbidden");
    expect(await t.db.select().from(project).where(eq(project.id, id))).toHaveLength(1);
    expect((await del(await t.tokenFor(owner, { scopes: ["delete"], projectIds: [id] }), id)).statusCode).toBe(200);
  });

  it("a project admin who is not the owner may delete", async () => {
    const owner = await t.signedInOwner();
    const tree = await seedTree(owner);
    const admin = await person(owner, tree.project.id, "admin");
    expect((await del(admin, tree.project.slug)).statusCode).toBe(200);
  });

  it("another organisation's project is not found and survives", async () => {
    const owner = await t.signedInOwner();
    const org2 = await seedOrganisation(t.db);
    const foreign = await seedProject(t.db, org2.id);
    expect((await del(owner, foreign.id)).statusCode).toBe(404);
    expect(await t.db.select().from(project).where(eq(project.id, foreign.id))).toHaveLength(1);
  });
});
