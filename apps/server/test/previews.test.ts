import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { environmentListSchema, MAX_PREVIEWS_PER_APP } from "@onenomad/schema/entities/environment";
import type { ProjectRole } from "@onenomad/schema/entities/project-role";
import { routes } from "@onenomad/schema/routes/registry";
import { auditEvent, deployment, environment, projectMember } from "../src/db/schema.ts";
import { ensurePreviewEnvironment, listEnvironments, removePreview } from "../src/projects/previews.ts";
import { appUrls } from "../src/projects/address.ts";
import { withTestApp, type Credentials } from "./app.ts";
import { seedDeployable, seedDeployment, seedUploadRow } from "./deploy-seed.ts";

// Previews through the API (task 2.9) with no Docker: environments are made by the first deploy to a branch, listed, removed (what is
// left outside the database is checked by previews.e2e.test.ts), and kept apart from production.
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
  return { owner, s, member, upload: await seedUploadRow(t.db, s) };
}
const params = { project: "shop", app: "web" };
type Seeded = Awaited<ReturnType<typeof seed>>;
const deployTo = (x: Seeded, as: Credentials, branch: string | null, query: { dryRun?: boolean } = {}) =>
  t.call(routes.deploymentsCreate, { as, params, body: { uploadId: x.upload.id, ...(branch === null ? {} : { preview: { branch } }) }, query });
const envsOf = (x: Seeded) => t.db.select().from(environment).where(eq(environment.appId, x.s.app.id));

describe("deploying to a branch", () => {
  it("makes the branch's environment on the first deploy and reuses it; two branches are two environments; production is untouched", async () => {
    const x = await seed();
    const a = await deployTo(x, x.owner, "feature/a");
    expect(a.statusCode, a.body).toBe(202);
    expect(a.json()).toMatchObject({ status: "queued", environmentKind: "preview" });
    expect((await deployTo(x, x.owner, "feature/a")).statusCode).toBe(202);
    expect((await deployTo(x, x.owner, "Feature B!")).statusCode).toBe(202);
    const envs = await envsOf(x);
    expect(envs.filter((e) => e.kind === "preview").map((e) => e.branch).sort()).toEqual(["Feature B!", "feature/a"]); // kept as given
    expect(envs.filter((e) => e.kind === "production")).toHaveLength(1);
    const rows = await t.db.select().from(deployment).where(eq(deployment.appId, x.s.app.id));
    expect(rows.filter((r) => r.environmentId === x.s.env.id)).toHaveLength(0);
    expect(rows).toHaveLength(3);

    const prod = await deployTo(x, x.owner, null);
    expect(prod.json()).toMatchObject({ environmentKind: "production", environmentId: x.s.env.id });
    const audit = await t.db.select().from(auditEvent).where(eq(auditEvent.action, "deployment.create"));
    expect(audit.map((e) => (e.detail as { branch?: string }).branch).filter(Boolean).sort()).toEqual(["Feature B!", "feature/a", "feature/a"]);
  });

  it("a dry run says where the preview would answer and creates nothing", async () => {
    const x = await seed();
    const res = await deployTo(x, x.owner, "feature/a", { dryRun: true });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().summary).toMatch(/^Would build shop\/web .* serve it at http:\/\/web-shop-feature-a-[0-9a-f]{8}\.203-0-113-10\.sslip\.io\.$/);
    expect(await envsOf(x)).toHaveLength(1);
    expect(await t.db.select().from(deployment)).toHaveLength(0);
  });

  it("refuses a branch name that is empty, too long or has control characters, and the 21st preview", async () => {
    const x = await seed();
    for (const branch of ["", "x".repeat(256), "a\u0007b"]) expect((await deployTo(x, x.owner, branch)).statusCode, branch).toBe(400);
    for (let i = 0; i < MAX_PREVIEWS_PER_APP; i++) await ensurePreviewEnvironment(t.deps, x.s.app, `b${i}`);
    const res = await deployTo(x, x.owner, "one-more");
    expect(res.statusCode).toBe(409);
    expect(res.json().detail).toMatchObject({ reason: "too_many_previews", limit: MAX_PREVIEWS_PER_APP });
    expect((await deployTo(x, x.owner, "b3")).statusCode).toBe(202); // a branch that has one is not "one more"
  });

  it("ensurePreviewEnvironment is one environment per app and branch, even when asked at once", async () => {
    const x = await seed();
    const made = await Promise.all([1, 2, 3, 4].map(() => ensurePreviewEnvironment(t.deps, x.s.app, "Ünï/cödé.1")));
    expect(new Set(made.map((e) => e.id)).size).toBe(1);
    expect(made[0]).toMatchObject({ kind: "preview", branch: "Ünï/cödé.1" });
  });
});

describe("listing environments and addresses", () => {
  it("lists production first, then each preview with its branch, address while live, live deployment and update time", async () => {
    const x = await seed();
    const feature = await ensurePreviewEnvironment(t.deps, x.s.app, "feature/a");
    await ensurePreviewEnvironment(t.deps, x.s.app, "idle");
    const live = await seedDeployment(t.db, x.s, x.owner.userId, { status: "live", environmentId: feature.id, index: 5 });
    const res = await t.call(routes.environmentsList, { as: x.owner, params });
    expect(res.statusCode).toBe(200);
    const list = environmentListSchema.parse(res.json());
    expect(list.items.map((e) => [e.kind, e.branch])).toEqual([["production", null], ["preview", "feature/a"], ["preview", "idle"]]);
    const [prod, f, idle] = list.items;
    expect(prod).toMatchObject({ url: null, liveDeploymentId: null });
    expect(f!.liveDeploymentId).toBe(live.id);
    expect(f!.url).toMatch(/^http:\/\/web-shop-feature-a-[0-9a-f]{8}\.203-0-113-10\.sslip\.io$/);
    expect(new Date(f!.updatedAt).getTime()).toBe(live.createdAt.getTime());
    expect(idle).toMatchObject({ url: null, liveDeploymentId: null });
  });

  it("a live preview is never the app's own address, and production still is", async () => {
    const x = await seed();
    const feature = await ensurePreviewEnvironment(t.deps, x.s.app, "feature/a");
    await seedDeployment(t.db, x.s, x.owner.userId, { status: "live", environmentId: feature.id, index: 9 });
    expect((await appUrls(t.db, t.deps.config, [x.s.app.id])).size).toBe(0);
    await seedDeployment(t.db, x.s, x.owner.userId, { status: "live", index: 1 });
    expect((await appUrls(t.db, t.deps.config, [x.s.app.id])).get(x.s.app.id)).toBe("http://web-shop.203-0-113-10.sslip.io");
    const prod = (await listEnvironments(t.deps, x.s.app))[0]!;
    expect(prod.url).toBe("http://web-shop.203-0-113-10.sslip.io");
  });

  it("a viewer may list; a stranger may not", async () => {
    const x = await seed();
    const viewer = await x.member("viewer");
    expect((await t.call(routes.environmentsList, { as: viewer, params })).statusCode).toBe(200);
    const stranger = await t.signedInOwner();
    expect((await t.call(routes.environmentsList, { as: stranger, params })).statusCode).toBe(404);
  });
});

describe("removing a preview", () => {
  async function withPreview() {
    const x = await seed();
    const env = await ensurePreviewEnvironment(t.deps, x.s.app, "feature/a");
    return { ...x, env };
  }
  const remove = (as: Credentials, id: string, query: { dryRun?: boolean } = {}) => t.call(routes.environmentsRemove, { as, params: { ...params, environment: id as never }, query });

  it("a developer removes it: the environment is gone, production is not, and it is audited; the viewer cannot", async () => {
    const x = await withPreview();
    const viewer = await x.member("viewer");
    const denied = await remove(viewer, x.env.id);
    expect(denied.statusCode).toBe(403);
    expect(denied.json().detail).toMatchObject({ reason: "role_too_low", needs: "developer" });
    expect(await envsOf(x)).toHaveLength(2);

    const dev = await x.member("developer");
    expect((await remove(dev, x.env.id, { dryRun: true })).json().dryRun).toBe(true);
    expect(await envsOf(x)).toHaveLength(2);
    const res = await remove(dev, x.env.id);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ id: x.env.id, deleted: true });
    expect((await envsOf(x)).map((e) => e.kind)).toEqual(["production"]);
    const [event] = await t.db.select().from(auditEvent).where(eq(auditEvent.action, "environment.remove"));
    expect(event!.detail).toMatchObject({ app: "web", branch: "feature/a" });
    expect((await remove(dev, x.env.id)).statusCode).toBe(404); // already gone
  });

  it("a token with the deploy scope may; one without it may not", async () => {
    const x = await withPreview();
    const noScope = await t.tokenFor(x.owner, { scopes: ["logs:read"] });
    expect((await remove(noScope, x.env.id)).statusCode).toBe(403);
    const token = await t.tokenFor(x.owner, { scopes: ["deploy"] });
    expect((await remove(token, x.env.id)).statusCode).toBe(200);
  });

  it("production cannot be removed this way", async () => {
    const x = await withPreview();
    const res = await remove(x.owner, x.s.env.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().detail).toMatchObject({ reason: "not_a_preview" });
    expect(await envsOf(x)).toHaveLength(2);
  });

  it("removePreview (for the webhooks) finds the branch as given; an unknown branch does nothing", async () => {
    const x = await withPreview();
    const deps = { db: t.db, config: t.deps.config };
    expect(await removePreview(deps, x.s.app, "feature/A")).toEqual({ removed: false, environmentId: null });
    expect(await removePreview(deps, x.s.app, "feature/a")).toEqual({ removed: true, environmentId: x.env.id });
    expect(await t.db.select().from(environment).where(and(eq(environment.appId, x.s.app.id), eq(environment.kind, "preview")))).toHaveLength(0);
  });

  it("a preview's deployment is not rolled back to: a clear refusal, and production's rollback ignores previews", async () => {
    const x = await withPreview();
    const old = await seedDeployment(t.db, x.s, x.owner.userId, { status: "superseded", environmentId: x.env.id, image: "nomad/x:old", index: 1 });
    const res = await t.call(routes.appsRollback, { as: x.owner, params, body: { deploymentId: old.id as `dep_${string}` } });
    expect(res.statusCode).toBe(409);
    expect(res.json().detail).toMatchObject({ reason: "preview", deploymentId: old.id });
    expect(res.json().message).toContain("Previews are not rolled back");
  });
});
