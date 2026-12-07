import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { EnvironmentKind } from "@onenomad/schema/entities/environment";
import type { ProjectRole } from "@onenomad/schema/entities/project-role";
import { sharedEnvVarDeletedSchema, sharedEnvVarListSchema, sharedEnvVarsChangedSchema } from "@onenomad/schema/entities/shared-env-var";
import { dryRunPlanSchema } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import { decrypt, encrypt } from "../src/crypto.ts";
import { auditEvent, cronSecret, project, projectMember, sharedEnvVar } from "../src/db/schema.ts";
import { envVarsFor, snapshotEnv } from "../src/projects/env-vars.ts";
import { seedProject, seedServer } from "./db.ts";
import { withTestApp, type Credentials } from "./app.ts";

const t = withTestApp();
const SECRET = "shared-s3cr3t-DO-NOT-LEAK";

type Body = { key: string; value?: string; secret?: boolean; environments?: EnvironmentKind[]; projects?: string[] };
const set = (as: Credentials, b: Body, query: { dryRun?: boolean } = {}) =>
  t.call(routes.envSharedSet, { as, body: { environments: ["production"], projects: ["shop"], ...b }, query });
const list = async (as: Credentials) => {
  const res = await t.call(routes.envSharedList, { as });
  expect(res.statusCode, res.body).toBe(200);
  return sharedEnvVarListSchema.parse(res.json()).items;
};

async function seed() {
  const owner = await t.signedInOwner();
  await seedServer(t.db, owner.organisationId);
  const shop = await seedProject(t.db, owner.organisationId, { name: "shop" });
  await t.db.update(project).set({ slug: "shop" }).where(eq(project.id, shop.id));
  const blog = await seedProject(t.db, owner.organisationId, { name: "blog" });
  await t.db.update(project).set({ slug: "blog" }).where(eq(project.id, blog.id));
  const web = (await t.call(routes.appsCreate, { as: owner, params: { project: "shop" }, body: { name: "Web" } as never })).json().id as string;
  const docs = (await t.call(routes.appsCreate, { as: owner, params: { project: "blog" }, body: { name: "Docs" } as never })).json().id as string;
  const member = async (role: ProjectRole, projectId = shop.id) => {
    const u = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId, userId: u.userId, role });
    return u;
  };
  return { owner, web, docs, member, blogId: blog.id };
}

describe("shared variables", () => {
  beforeEach(async () => { await t.reset(); });

  it("stores a secret encrypted and never returns it; a plain value is returned", async () => {
    const { owner } = await seed();
    const res = await set(owner, { key: "TOKEN", value: SECRET, secret: true });
    expect(res.statusCode, res.body).toBe(200);
    expect(sharedEnvVarsChangedSchema.parse(res.json()).items[0]).toMatchObject({ key: "TOKEN", value: null, secret: true, projects: [{ slug: "shop" }] });
    await set(owner, { key: "MODE", value: "plain" });
    const [row] = await t.db.select().from(sharedEnvVar).where(eq(sharedEnvVar.key, "TOKEN"));
    expect(row!.value).not.toContain(SECRET);
    expect(decrypt(row!.value, t.deps.key)).toBe(SECRET);
    const items = await list(owner);
    expect(items.map((i) => [i.key, i.value])).toEqual([["MODE", "plain"], ["TOKEN", null]]);
    expect(JSON.stringify(items)).not.toContain(SECRET);
  });

  it("editing links without a value keeps the value; a new variable needs one", async () => {
    const { owner } = await seed();
    await set(owner, { key: "A", value: "1" });
    expect((await set(owner, { key: "A", environments: ["production", "preview"], projects: ["shop", "blog"] })).statusCode).toBe(200);
    const [a] = await list(owner);
    expect(a).toMatchObject({ value: "1", environments: ["production", "preview"], projects: [{ slug: "blog" }, { slug: "shop" }] });
    expect((await set(owner, { key: "NEW" })).statusCode).toBe(400);
    expect((await set(owner, { key: "A", projects: ["nope"] })).statusCode).toBe(400);
  });

  it("only the owner changes them; a member lists those linked to their projects, with only their projects", async () => {
    const { owner, member, blogId } = await seed();
    await set(owner, { key: "BOTH", value: "1", projects: ["shop", "blog"] });
    await set(owner, { key: "BLOGONLY", value: "2", projects: ["blog"] });
    await set(owner, { key: "NONE", value: "3", projects: [] });
    const dev = await member("developer");
    expect((await set(dev, { key: "X", value: "1" })).statusCode).toBe(403);
    expect((await t.call(routes.envSharedDelete, { as: dev, params: { key: "BOTH" } })).statusCode).toBe(403);
    expect((await set(await t.tokenFor(owner, { scopes: ["logs:read"] }), { key: "X", value: "1" })).json().code).toBe("missing_scope");
    const seen = await list(dev);
    expect(seen.map((i) => i.key)).toEqual(["BOTH"]);
    expect(seen[0]!.projects.map((p) => p.slug)).toEqual(["shop"]);
    expect((await list(owner)).map((i) => i.key)).toEqual(["BLOGONLY", "BOTH", "NONE"]);
    expect((await list(await member("viewer", blogId))).map((i) => i.key)).toEqual(["BLOGONLY", "BOTH"]);
  });

  describe("at deploy", () => {
    it("every app of a linked project gets it; an app's own variable of the same name wins; kinds are respected", async () => {
      const { owner, web, docs } = await seed();
      await set(owner, { key: "SHARED", value: "from-shared" });
      await set(owner, { key: "SECRETY", value: SECRET, secret: true, environments: ["production", "preview"] });
      await set(owner, { key: "OVERRIDDEN", value: "shared" });
      await t.call(routes.envSet, { as: owner, params: { project: "shop", app: "web", kind: "production" }, body: { key: "OVERRIDDEN", value: "own" } });

      const prod = await snapshotEnv(t.db, t.deps.key, web, "production");
      expect(prod.vars.map((v) => [v.key, v.value, v.shared ?? false])).toEqual([
        ["OVERRIDDEN", "own", false], ["SECRETY", SECRET, true], ["SHARED", "from-shared", true],
      ]);
      expect(prod.vars.find((v) => v.key === "SECRETY")!.secret).toBe(true);
      expect(prod.stored).not.toContain(SECRET);
      // preview: only the one that applies there
      expect((await envVarsFor(t.db, t.deps.key, web, "preview")).vars.map((v) => v.key)).toEqual(["SECRETY"]);
      // an app of a project that is not linked gets nothing
      expect((await envVarsFor(t.db, t.deps.key, docs, "production")).vars).toEqual([]);
    });

    it("what is attached to the app wins over a shared variable: a shared CRON_SECRET does not replace the app's own", async () => {
      const { owner, web } = await seed();
      await t.db.insert(cronSecret).values({ appId: web, organisationId: owner.organisationId, secret: encrypt("the-apps-own", t.deps.key) });
      await set(owner, { key: "CRON_SECRET", value: "account-wide", secret: true });
      const prod = await envVarsFor(t.db, t.deps.key, web, "production");
      expect(prod.vars.find((v) => v.key === "CRON_SECRET")).toMatchObject({ value: "the-apps-own" });
      expect(prod.vars.find((v) => v.key === "CRON_SECRET")!.shared).toBeUndefined();
    });

    it("a change to a shared value changes the set's hash; deleting the variable or the project link removes it", async () => {
      const { owner, web } = await seed();
      await set(owner, { key: "S", value: "1" });
      const one = await envVarsFor(t.db, t.deps.key, web, "production");
      await set(owner, { key: "S", value: "2" });
      expect((await envVarsFor(t.db, t.deps.key, web, "production")).hash).not.toBe(one.hash);
      await set(owner, { key: "S", projects: [] });
      expect((await envVarsFor(t.db, t.deps.key, web, "production")).vars).toEqual([]);
      await set(owner, { key: "S", projects: ["shop"] });
      expect((await t.call(routes.envSharedDelete, { as: owner, params: { key: "S" } })).statusCode).toBe(200);
      expect((await envVarsFor(t.db, t.deps.key, web, "production")).vars).toEqual([]);
    });
  });

  it("audits names, environments and projects, never values; a dry run changes nothing", async () => {
    const { owner } = await seed();
    await set(owner, { key: "TOKEN", value: SECRET, secret: true });
    const before = JSON.stringify(await t.db.select().from(sharedEnvVar));
    const plan = dryRunPlanSchema.parse((await set(owner, { key: "TOKEN", value: "x" }, { dryRun: true })).json());
    expect(plan.wouldDo).toHaveLength(1);
    expect(JSON.stringify(await t.db.select().from(sharedEnvVar))).toBe(before);
    const del = await t.call(routes.envSharedDelete, { as: owner, params: { key: "TOKEN" } });
    expect(sharedEnvVarDeletedSchema.parse(del.json()).key).toBe("TOKEN");
    expect((await t.call(routes.envSharedDelete, { as: owner, params: { key: "TOKEN" } })).statusCode).toBe(404);
    const events = (await t.db.select().from(auditEvent)).filter((e) => e.action.startsWith("env.shared"));
    expect(events.map((e) => e.action).sort()).toEqual(["env.shared_delete", "env.shared_set"]);
    expect(events.find((e) => e.action === "env.shared_set")!.detail).toMatchObject({ changes: [{ name: "TOKEN", change: "created", visibility: "secret", environments: ["production"], projects: ["shop"] }] });
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });
});
