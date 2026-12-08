import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { envVarDeletedSchema, envVarListSchema, envVarsChangedSchema, envVarChangeNote, envVarLimits } from "@onenomad/schema/entities/env-var";
import type { EnvironmentKind } from "@onenomad/schema/entities/environment";
import type { ProjectRole } from "@onenomad/schema/entities/project-role";
import { dryRunPlanSchema } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import { auditEvent, envVar, project, projectMember } from "../src/db/schema.ts";
import { serverLoggerOptions } from "../src/logger.ts";
import { envVarsFor } from "../src/projects/env-vars.ts";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { decrypt } from "../src/crypto.ts";
import { seedProject, seedServer } from "./db.ts";
import { withTestApp, type Credentials, type SignedIn } from "./app.ts";

const logLines: string[] = [];
const t = withTestApp({ logger: { ...serverLoggerOptions("trace"), stream: { write: (l: string) => { logLines.push(l); } } } });

const SECRET = "s3cr3t-value-DO-NOT-LEAK";
const PLAIN = "plain-value-123";

async function seed() {
  const owner = await t.signedInOwner();
  await seedServer(t.db, owner.organisationId);
  const p = await seedProject(t.db, owner.organisationId, { name: "shop" });
  await t.db.update(project).set({ slug: "shop" }).where(eq(project.id, p.id));
  const created = await t.call(routes.appsCreate, { as: owner, params: { project: "shop" }, body: { name: "Web" } as never });
  expect(created.statusCode).toBe(201);
  const member = async (role: ProjectRole): Promise<SignedIn> => {
    const u = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId: p.id, userId: u.userId, role });
    return u;
  };
  return { owner, project: p, appId: created.json().id as string, member };
}
const params = (kind: EnvironmentKind = "production") => ({ project: "shop", app: "web", kind });
const set = (as: Credentials, body: { key: string; value: string; secret?: boolean; branch?: string }, kind: EnvironmentKind = "production", query: { dryRun?: boolean } = {}) =>
  t.call(routes.envSet, { as, params: params(kind), body, query });
const setMany = (as: Credentials, variables: { key: string; value: string; secret?: boolean }[], kind: EnvironmentKind = "production") =>
  t.call(routes.envSetMany, { as, params: params(kind), body: { variables } });
const list = async (as: Credentials, kind: EnvironmentKind = "production") => {
  const res = await t.call(routes.envList, { as, params: params(kind) });
  expect(res.statusCode, res.body).toBe(200);
  return envVarListSchema.parse(res.json()).items;
};
const remove = (as: Credentials, key: string, kind: EnvironmentKind = "production", query: { dryRun?: boolean; branch?: string } = {}) =>
  t.call(routes.envDelete, { as, params: { ...params(kind), key }, query });

describe("environment variables", () => {
  beforeEach(async () => { await t.reset(); logLines.length = 0; });

  it("stores a secret encrypted: the column never holds the value, and the plain one is stored as it is", async () => {
    const { owner } = await seed();
    expect((await set(owner, { key: "TOKEN", value: SECRET, secret: true })).statusCode).toBe(200);
    expect((await set(owner, { key: "MODE", value: PLAIN })).statusCode).toBe(200);
    const rows = await t.db.select().from(envVar);
    const secretRow = rows.find((r) => r.key === "TOKEN")!;
    expect(secretRow.secret).toBe(true);
    expect(secretRow.value).toMatch(/^v1:/);
    expect(secretRow.value).not.toContain(SECRET);
    expect(decrypt(secretRow.value, t.deps.key)).toBe(SECRET);
    expect(rows.find((r) => r.key === "MODE")!.value).toBe(PLAIN);
    // nowhere in the table dump, nor in the audit table
    expect(JSON.stringify(await t.db.select().from(envVar))).not.toContain(SECRET);
    expect(JSON.stringify(await t.db.select().from(auditEvent))).not.toContain(SECRET);
  });

  it("a token without the deploy scope cannot list variables", async () => {
    const { owner } = await seed();
    const res = await t.call(routes.envList, { as: await t.tokenFor(owner, { scopes: ["logs:read"] }), params: params() });
    expect(res.json().code).toBe("missing_scope");
  });

  it("every change answers with the next-deploy note; the owner reads secrets, sorted by name", async () => {
    const { owner } = await seed();
    const res = await set(owner, { key: "B", value: "2", secret: true });
    expect(envVarsChangedSchema.parse(res.json())).toMatchObject({ appliesOnNextDeploy: true, note: envVarChangeNote });
    const many = envVarsChangedSchema.parse((await setMany(owner, [{ key: "A", value: "1" }, { key: "C", value: "3" }])).json());
    expect(many.note).toBe(envVarChangeNote);
    const del = envVarDeletedSchema.parse((await remove(owner, "C")).json());
    expect(del).toMatchObject({ key: "C", kind: "production", deleted: true, note: envVarChangeNote });
    const items = await list(owner);
    expect(items.map((i) => [i.key, i.value, i.secret])).toEqual([["A", "1", false], ["B", "2", true]]);
    expect(items[0]!.updatedBy).toMatchObject({ type: "user", userId: owner.userId });
  });

  it("keeps production and preview apart, and a replace keeps the secret flag when it is left out", async () => {
    const { owner } = await seed();
    await set(owner, { key: "K", value: "prod", secret: true });
    await set(owner, { key: "K", value: "prev" }, "preview");
    await set(owner, { key: "K", value: "prod2" });
    expect((await list(owner)).map((i) => [i.value, i.secret])).toEqual([["prod2", true]]);
    expect((await list(owner, "preview")).map((i) => [i.value, i.secret])).toEqual([["prev", false]]);
  });

  describe("who sees secret values", () => {
    it("sessions: owner and admin yes; a developer sees the variable with value null and secret true; a viewer may not list", async () => {
      const { owner, member } = await seed();
      await setMany(owner, [{ key: "PUB", value: PLAIN }, { key: "SEC", value: SECRET, secret: true }]);
      for (const role of ["admin"] as const) expect((await list(await member(role))).find((i) => i.key === "SEC")!.value).toBe(SECRET);
      expect((await list(owner)).find((i) => i.key === "SEC")!.value).toBe(SECRET);
      for (const role of ["developer"] as const) {
        const items = await list(await member(role));
        expect(items.find((i) => i.key === "SEC")).toMatchObject({ value: null, secret: true });
        expect(items.find((i) => i.key === "PUB")!.value).toBe(PLAIN);
      }
    });

    it("a viewer may not list variables, and neither may a token of a viewer", async () => {
      const { owner, member } = await seed();
      const viewer = await member("viewer");
      for (const as of [viewer, await t.tokenFor(viewer)]) {
        const res = await t.call(routes.envList, { as, params: params() });
        expect(res.statusCode).toBe(403);
        expect(res.json()).toMatchObject({ code: "forbidden", detail: { reason: "role_too_low", needs: "developer" } });
      }
      expect((await list(owner))).toEqual([]);
    });

    it("tokens: only one holding secrets:read (for a person who may), on the project", async () => {
      const { owner, project: p, member } = await seed();
      await set(owner, { key: "SEC", value: SECRET, secret: true });
      const value = async (c: Credentials) => (await list(c)).find((i) => i.key === "SEC")!.value;
      expect(await value(await t.tokenFor(owner))).toBeNull();
      expect(await value(await t.tokenFor(owner, { scopes: ["deploy", "secrets:read"] }))).toBe(SECRET);
      expect(await value(await t.tokenFor(owner, { scopes: ["deploy", "secrets:read"], projectIds: [p.id] }))).toBe(SECRET);
      const admin = await member("admin");
      expect(await value(await t.tokenFor(admin, { scopes: ["deploy", "secrets:read"] }))).toBe(SECRET);
      expect(await value(await t.tokenFor(admin))).toBeNull();
      // a developer's token cannot exceed the developer
      expect(await value(await t.tokenFor(await member("developer"), { scopes: ["deploy", "secrets:read"] }))).toBeNull();
    });

    it("the answer to a change shows the value only to those who may read it", async () => {
      const { owner, member } = await seed();
      expect((await set(owner, { key: "S1", value: SECRET, secret: true })).json().items[0].value).toBe(SECRET);
      const dev = await member("developer");
      const res = await set(dev, { key: "S2", value: SECRET, secret: true });
      expect(res.statusCode).toBe(200);
      expect(res.json().items[0]).toMatchObject({ value: null, secret: true });
      expect(res.body).not.toContain(SECRET);
    });
  });

  describe("who may change what", () => {
    it("a developer creates and replaces variables, secrets too, without reading a secret back, but cannot delete one", async () => {
      const { owner, member } = await seed();
      const dev = await member("developer");
      await set(owner, { key: "OLD", value: "x", secret: true });
      await set(owner, { key: "PLAIN", value: "x" });
      expect((await set(dev, { key: "NEW", value: SECRET, secret: true })).statusCode).toBe(200);
      expect((await set(dev, { key: "PLAIN", value: "y" })).statusCode).toBe(200);
      expect((await setMany(dev, [{ key: "PLAIN", value: "z" }, { key: "FRESH", value: "1" }])).statusCode).toBe(200);
      // Replacing a secret reveals nothing: it stays secret and the answer hides the value.
      const replaced = await set(dev, { key: "OLD", value: SECRET });
      expect(replaced.statusCode).toBe(200);
      expect(replaced.json().items[0]).toMatchObject({ value: null, secret: true });
      expect(replaced.body).not.toContain(SECRET);
      expect((await setMany(dev, [{ key: "FRESH", value: "2" }, { key: "OLD", value: "y" }])).statusCode).toBe(200);
      expect((await list(owner)).find((i) => i.key === "OLD")).toMatchObject({ value: "y", secret: true });
      expect((await remove(dev, "OLD")).statusCode).toBe(403);
      expect((await remove(dev, "PLAIN")).statusCode).toBe(200);
      // an admin may delete it
      expect((await remove(await member("admin"), "OLD")).statusCode).toBe(200);
    });

    it("a viewer cannot change anything; a token needs `deploy`, which replaces a secret, and `secrets:read` to delete one", async () => {
      const { owner, member } = await seed();
      await set(owner, { key: "OLD", value: "x", secret: true });
      expect((await set(await member("viewer"), { key: "A", value: "1" })).statusCode).toBe(403);
      expect((await set(await t.tokenFor(owner, { scopes: ["logs:read"] }), { key: "A", value: "1" })).json().code).toBe("missing_scope");
      const plain = await t.tokenFor(owner);
      expect((await set(plain, { key: "A", value: "1" })).statusCode).toBe(200);
      expect((await set(plain, { key: "OLD", value: "y" })).json().items[0]).toMatchObject({ value: null, secret: true });
      expect((await remove(plain, "OLD")).statusCode).toBe(403);
      expect((await remove(await t.tokenFor(owner, { scopes: ["deploy", "secrets:read"] }), "OLD")).statusCode).toBe(200);
    });

    it("a stranger gets not_found, and a missing variable is not_found", async () => {
      const { owner } = await seed();
      const stranger = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
      expect((await set(stranger, { key: "A", value: "1" })).statusCode).toBe(404);
      expect((await remove(owner, "NOPE")).statusCode).toBe(404);
    });
  });

  it("audits every change with names and kinds, never values", async () => {
    const { owner } = await seed();
    await set(owner, { key: "TOKEN", value: SECRET, secret: true });
    await setMany(owner, [{ key: "MODE", value: PLAIN }, { key: "TOKEN", value: SECRET + "2" }], "preview");
    await remove(owner, "TOKEN");
    const events = (await t.db.select().from(auditEvent)).filter((e) => e.action.startsWith("env."));
    expect(events.map((e) => e.action).sort()).toEqual(["env.delete", "env.set", "env.set"]);
    const first = events.find((e) => e.action === "env.set" && (e.detail as { kind: string }).kind === "production")!;
    expect(first.detail).toMatchObject({ kind: "production", changes: [{ name: "TOKEN", change: "created", visibility: "secret" }] });
    expect(events.find((e) => e.action === "env.delete")!.detail).toMatchObject({ changes: [{ name: "TOKEN", change: "deleted", visibility: "secret" }] });
    const dump = JSON.stringify(events);
    for (const v of [SECRET, PLAIN]) expect(dump).not.toContain(v);
  });

  it("a dry run changes nothing and says it takes effect on the next deploy", async () => {
    const { owner } = await seed();
    await set(owner, { key: "K", value: "1" });
    const before = JSON.stringify(await t.db.select().from(envVar));
    const audited = (await t.db.select().from(auditEvent)).length;
    const plan = dryRunPlanSchema.parse((await set(owner, { key: "K", value: "2", secret: true }, "production", { dryRun: true })).json());
    expect(plan.warnings).toContain(envVarChangeNote);
    expect(dryRunPlanSchema.parse((await remove(owner, "K", "production", { dryRun: true })).json()).wouldDo).toHaveLength(1);
    expect(JSON.stringify(await t.db.select().from(envVar))).toBe(before);
    expect((await t.db.select().from(auditEvent)).length).toBe(audited);
  });

  describe("validation", () => {
    const rejected = async (res: Awaited<ReturnType<typeof set>>) => {
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json()).toMatchObject({ code: "validation_failed" });
      return JSON.stringify(res.json());
    };

    it("refuses bad names, the platform's own names, and oversize or NUL values, in words that never repeat the value", async () => {
      const { owner } = await seed();
      for (const key of ["1A", "A-B", "A B", "", "é", "A".repeat(envVarLimits.keyMaxLength + 1)]) await rejected(await set(owner, { key, value: SECRET }));
      expect(await rejected(await set(owner, { key: "PORT", value: SECRET }))).toMatch(/set by the platform/);
      expect((await set(owner, { key: "A".repeat(envVarLimits.keyMaxLength), value: "1" })).statusCode).toBe(200);
      expect(await rejected(await set(owner, { key: "BIG", value: "x".repeat(envVarLimits.valueMaxBytes + 1) }))).toMatch(/64 KiB/);
      expect((await set(owner, { key: "EDGE", value: "x".repeat(envVarLimits.valueMaxBytes) })).statusCode).toBe(200);
      // the limit is in bytes: 32769 two-byte characters is over
      await rejected(await set(owner, { key: "WIDE", value: "é".repeat(envVarLimits.valueMaxBytes / 2 + 1) }));
      await rejected(await set(owner, { key: "NUL", value: `a\u0000${SECRET}` }));
      await rejected(await setMany(owner, [{ key: "D", value: SECRET }, { key: "D", value: "2" }]));
      expect((await t.db.select().from(envVar)).map((r) => r.key).sort()).toEqual(["A".repeat(envVarLimits.keyMaxLength), "EDGE"]);
    });

    it("allows 500 variables per app and kind, and refuses the 501st (a replace is still fine)", async () => {
      const { owner } = await seed();
      const fill = Array.from({ length: envVarLimits.perAppAndKind }, (_, i) => ({ key: `V${i}`, value: "1" }));
      expect((await setMany(owner, fill)).statusCode).toBe(200);
      expect(await rejected(await set(owner, { key: "ONE_MORE", value: "1" }))).toMatch(/at most 500/);
      expect((await set(owner, { key: "V0", value: "2" })).statusCode).toBe(200);
      expect((await set(owner, { key: "ONE_MORE", value: "1" }, "preview")).statusCode).toBe(200);
      expect((await t.call(routes.envSetMany, { as: owner, params: params(), body: { variables: [...fill, { key: "X", value: "1" }] } })).statusCode).toBe(400);
    });

    it("never puts a value in the server log, for a refusal or a success", async () => {
      const { owner } = await seed();
      await set(owner, { key: "PORT", value: SECRET });
      await set(owner, { key: "OK", value: SECRET, secret: true });
      await set(owner, { key: "BAD NAME", value: SECRET });
      await t.call(routes.envSet, { as: owner, params: params(), body: { key: "A", value: 5 } as never });
      await t.app.inject({ method: "POST", url: "/v1/projects/shop/apps/web/env/production", headers: { ...owner.headers, "content-type": "application/json" }, payload: `{"key":"A","value":"${SECRET}` });
      expect(logLines.length).toBeGreaterThan(0);
      expect(logLines.join("\n")).not.toContain(SECRET);
    });
  });

  describe("variables for one branch", () => {
    it("set, list and delete address a variable by name and branch; old calls without a branch work as before", async () => {
      const { owner } = await seed();
      await set(owner, { key: "API", value: "general" }, "preview");
      expect((await set(owner, { key: "API", value: "feature", branch: "feature/x" }, "preview")).statusCode).toBe(200);
      await set(owner, { key: "API", value: "general-2" }, "preview"); // replaces the general one only
      const items = await list(owner, "preview");
      expect(items.map((i) => [i.key, i.branch, i.value])).toEqual([["API", null, "general-2"], ["API", "feature/x", "feature"]]);
      // an unrelated variable of production has no branch
      await set(owner, { key: "P", value: "1" });
      expect((await list(owner))[0]!.branch).toBeNull();

      const gone = envVarDeletedSchema.parse((await remove(owner, "API", "preview", { branch: "feature/x" })).json());
      expect(gone).toMatchObject({ key: "API", branch: "feature/x" });
      expect((await list(owner, "preview")).map((i) => [i.branch, i.value])).toEqual([[null, "general-2"]]);
      expect((await remove(owner, "API", "preview", { branch: "feature/x" })).statusCode).toBe(404);
      expect(envVarDeletedSchema.parse((await remove(owner, "API", "preview")).json()).branch).toBeNull();
    });

    it("set-many takes a branch per variable; the same name for two branches is fine, twice for one is not", async () => {
      const { owner } = await seed();
      const body = (variables: object[]) => t.call(routes.envSetMany, { as: owner, params: params("preview"), body: { variables } as never });
      expect((await body([{ key: "A", value: "1" }, { key: "A", value: "2", branch: "b1" }, { key: "A", value: "3", branch: "b2" }])).statusCode).toBe(200);
      expect((await list(owner, "preview")).map((i) => i.branch)).toEqual([null, "b1", "b2"]);
      expect((await body([{ key: "A", value: "1", branch: "b1" }, { key: "A", value: "2", branch: "b1" }])).statusCode).toBe(400);
    });

    it("refuses a branch on a production variable, and an invalid branch name, with a message that names the problem", async () => {
      const { owner } = await seed();
      const res = await set(owner, { key: "A", value: SECRET, branch: "feature/x" }, "production");
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain("must be a preview variable");
      expect(res.body).not.toContain(SECRET);
      const many = await t.call(routes.envSetMany, { as: owner, params: params(), body: { variables: [{ key: "A", value: "1" }, { key: "B", value: "2", branch: "feature/x" }] } as never });
      expect(many.statusCode).toBe(400);
      expect(many.json().detail.issues).toEqual([expect.objectContaining({ path: "variables.1.branch" })]);
      expect((await set(owner, { key: "A", value: "1", branch: "bad branch" }, "preview")).statusCode).toBe(400);
      expect(await t.db.select().from(envVar)).toHaveLength(0);
    });

    it("the database keeps one row per name and branch, and treats no branch as a value of its own", async () => {
      const { owner, appId } = await seed();
      const row = (branch: string | null, key = "K") => t.db.insert(envVar).values({ id: newId(idPrefixes.envVar), organisationId: owner.organisationId, appId, kind: "preview", key, branch, value: "v", secret: false, actorType: "user", actorUserId: owner.userId });
      await row(null);
      await row("b1");
      await expect(row(null)).rejects.toThrow();
      await expect(row("b1")).rejects.toThrow();
      await row(null, "OTHER");
    });

    it("a preview of a branch gets the general preview variables and its own, its own winning; production ignores branches", async () => {
      const { owner, appId } = await seed();
      await setMany(owner, [{ key: "SAME", value: "prod" }, { key: "PROD_ONLY", value: "p" }]);
      await t.call(routes.envSetMany, { as: owner, params: params("preview"), body: { variables: [
        { key: "SAME", value: "general" }, { key: "GENERAL_ONLY", value: "g" },
        { key: "SAME", value: "branch-x", branch: "feature/x" }, { key: "X_ONLY", value: "x", branch: "feature/x" },
        { key: "SAME", value: "branch-y", branch: "feature/y" }, { key: "SECRET", value: SECRET, secret: true, branch: "feature/x" },
      ] } as never });
      const pairs = async (kind: EnvironmentKind, branch?: string | null) => Object.fromEntries((await envVarsFor(t.db, t.deps.key, appId, kind, {}, branch)).vars.map((v) => [v.key, v.value]));
      expect(await pairs("preview", "feature/x")).toEqual({ SAME: "branch-x", GENERAL_ONLY: "g", X_ONLY: "x", SECRET });
      expect(await pairs("preview", "feature/y")).toEqual({ SAME: "branch-y", GENERAL_ONLY: "g" });
      expect(await pairs("preview", "other")).toEqual({ SAME: "general", GENERAL_ONLY: "g" });
      expect(await pairs("preview", null)).toEqual({ SAME: "general", GENERAL_ONLY: "g" });
      expect(await pairs("preview")).toEqual({ SAME: "general", GENERAL_ONLY: "g" });
      expect(await pairs("production", "feature/x")).toEqual({ SAME: "prod", PROD_ONLY: "p" });
      // each variable once, hash follows the merged set
      const x = await envVarsFor(t.db, t.deps.key, appId, "preview", {}, "feature/x");
      expect(x.vars.filter((v) => v.key === "SAME")).toHaveLength(1);
      expect(x.hash).not.toBe((await envVarsFor(t.db, t.deps.key, appId, "preview")).hash);
    });
  });

  describe("envVarsFor", () => {
    it("returns decrypted pairs sorted by name with a stable hash that changes with any change", async () => {
      const { owner, appId } = await seed();
      await setMany(owner, [{ key: "B", value: SECRET, secret: true }, { key: "A", value: "1" }]);
      await set(owner, { key: "P", value: "preview" }, "preview");
      const one = await envVarsFor(t.db, t.deps.key, appId, "production");
      expect(one.vars).toEqual([{ key: "A", value: "1", secret: false }, { key: "B", value: SECRET, secret: true }]);
      expect(one.hash).toMatch(/^[0-9a-f]{64}$/);
      await set(owner, { key: "B", value: SECRET, secret: true }); // the same set again: encrypted with a new nonce, same hash
      expect((await envVarsFor(t.db, t.deps.key, appId, "production")).hash).toBe(one.hash);
      expect((await envVarsFor(t.db, t.deps.key, appId, "preview")).hash).not.toBe(one.hash);
      await set(owner, { key: "A", value: "2" });
      const two = await envVarsFor(t.db, t.deps.key, appId, "production");
      expect(two.hash).not.toBe(one.hash);
      await set(owner, { key: "A", value: "2", secret: true });
      expect((await envVarsFor(t.db, t.deps.key, appId, "production")).hash).not.toBe(two.hash);
      expect((await envVarsFor(t.db, t.deps.key, "app_00000000000000000000000000", "production"))).toMatchObject({ vars: [] });
    });
  });
});
