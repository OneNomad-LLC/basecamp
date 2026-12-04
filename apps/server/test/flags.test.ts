import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { evaluateFlagsSchema, flagDefinitionsSchema, flagListSchema, flagSchema, flagsTokenSchema } from "@onenomad/schema/entities/flag";
import type { ProjectRole } from "@onenomad/schema/entities/project-role";
import { evaluateFlag } from "@onenomad/schema/flags/evaluate";
import { dryRunPlanSchema } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import { decrypt } from "../src/crypto.ts";
import { auditEvent, flag, flagToken, projectMember } from "../src/db/schema.ts";
import { seedDeployable } from "./deploy-seed.ts";
import { withTestApp, type Credentials } from "./app.ts";

// The flag routes (task 8.5): the model, the permissions and scopes, the evaluate route, the app's definitions with its token and ETag.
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
const P = { project: "shop" };
const params = { project: "shop", app: "web" };
type Q = { dryRun?: boolean };
const create = (as: Credentials, b: Record<string, unknown> = { slug: "new-checkout", type: "boolean" }, query: Q = {}) => t.call(routes.flagsCreate, { as, params: P, body: b as never, query });
const get = (as: Credentials, flagRef = "new-checkout") => t.call(routes.flagsGet, { as, params: { ...P, flag: flagRef } });
const setEnv = (as: Credentials, b: Record<string, unknown>, environment: "production" | "preview" = "production", flagRef = "new-checkout", query: Q = {}) =>
  t.call(routes.flagsEnvironmentUpdate, { as, params: { ...P, flag: flagRef, environment }, body: b as never, query });
const definitions = (secret: string, environment: "production" | "preview" = "production", headers: Record<string, string> = {}) =>
  t.call(routes.flagsDefinitions, { query: { environment }, headers: { authorization: `Bearer ${secret}`, ...headers } });
const tokenFor = async (as: Credentials, environment: "production" | "preview" = "production") =>
  flagsTokenSchema.parse((await t.call(routes.flagsTokenGet, { as, params, query: { environment } as never })).json()).token;
const actions = async () => (await t.db.select({ a: auditEvent.action }).from(auditEvent).orderBy(auditEvent.createdAt)).map((r) => r.a).filter((a) => a.startsWith("flag."));

describe("creating a flag", () => {
  it("makes a boolean flag with on and off variants, off in both environments", async () => {
    const { owner } = await seed();
    const res = await create(owner, { slug: "new-checkout", type: "boolean", description: "The new flow" });
    expect(res.statusCode, res.body).toBe(201);
    const f = flagSchema.parse(res.json());
    expect(f).toMatchObject({ slug: "new-checkout", type: "boolean", description: "The new flow", archivedAt: null, variants: [{ name: "off", value: false }, { name: "on", value: true }] });
    expect(f.environments.map((e) => [e.environment, e.enabled, e.offVariant, e.fallthrough])).toEqual([["production", false, "off", "on"], ["preview", false, "off", "on"]]);
    expect(flagListSchema.parse((await t.call(routes.flagsList, { as: owner, params: P })).json()).items.map((x) => x.id)).toEqual([f.id]);
    expect(await actions()).toEqual(["flag.create"]);
  });

  it("needs variants for the other types, and checks their values against the type", async () => {
    const { owner } = await seed();
    const none = await create(owner, { slug: "plan", type: "string" });
    expect(none.statusCode).toBe(400);
    const wrong = await create(owner, { slug: "plan", type: "number", variants: [{ name: "small", value: "ten" }] });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().detail.issues[0].path).toBe("variants.0.value");
    const ok = await create(owner, { slug: "limits", type: "json", variants: [{ name: "low", value: { max: 5 } }, { name: "high", value: { max: 50 } }], fallthrough: "high" });
    expect(ok.statusCode, ok.body).toBe(201);
    expect(flagSchema.parse(ok.json()).environments[0]).toMatchObject({ offVariant: "low", fallthrough: "high" });
  });

  it("refuses a taken slug, even an archived one's, a bad slug, and a dry run changes nothing", async () => {
    const { owner } = await seed();
    expect((await create(owner)).statusCode).toBe(201);
    const again = await create(owner);
    expect(again.statusCode).toBe(409);
    expect(again.json().detail).toMatchObject({ reason: "slug_taken", slug: "new-checkout" });
    expect((await create(owner, { slug: "Bad Slug", type: "boolean" })).statusCode).toBe(400);
    const plan = await create(owner, { slug: "other", type: "boolean" }, { dryRun: true });
    expect(plan.statusCode).toBe(200);
    expect(dryRunPlanSchema.parse(plan.json()).summary).toContain("other");
    expect(await t.db.select().from(flag)).toHaveLength(1);
  });

  it("answers slug_taken, not a server error, when two creates of one slug race", async () => {
    const { owner } = await seed();
    const codes = (await Promise.all([create(owner), create(owner), create(owner)])).map((r) => r.statusCode).sort();
    expect(codes).toEqual([201, 409, 409]);
    expect(await t.db.select().from(flag)).toHaveLength(1);
  });
});

describe("a flag's settings in an environment", () => {
  it("keeps both changes when two editors change different settings at once", async () => {
    const { owner } = await seed();
    await create(owner);
    const rs = await Promise.all([setEnv(owner, { enabled: true }), setEnv(owner, { fallthrough: "off" })]);
    expect(rs.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(flagSchema.parse((await get(owner)).json()).environments[0]).toMatchObject({ environment: "production", enabled: true, fallthrough: "off" });
  });

  it("turns it on, sets ordered rules and a rollout, gives rules ids, and leaves the other environment alone", async () => {
    const { owner } = await seed();
    await create(owner);
    const res = await setEnv(owner, {
      enabled: true,
      rules: [{ attribute: "plan", operator: "one_of", values: ["pro", "team"], variant: "on" }, { id: "beta", attribute: "appVersion", operator: "semver_greater", values: ["2.0.0"], variant: "on" }],
      rollout: { split: [{ variant: "on", percent: 25 }, { variant: "off", percent: 75 }] },
    });
    expect(res.statusCode, res.body).toBe(200);
    const [prod, preview] = flagSchema.parse(res.json()).environments;
    expect(prod!.enabled).toBe(true);
    expect(prod!.rules.map((r) => r.id)[1]).toBe("beta");
    expect(prod!.rules[0]!.id).toMatch(/^r_/);
    expect(prod!.rollout).toEqual({ by: "userId", split: [{ variant: "on", percent: 25 }, { variant: "off", percent: 75 }] });
    expect(preview).toMatchObject({ enabled: false, rules: [], rollout: null });
    expect(await actions()).toEqual(["flag.create", "flag.environment_update"]);
  });

  it("keeps what is not sent, removes a rollout with null, and refuses what the evaluator could not serve", async () => {
    const { owner } = await seed();
    await create(owner);
    await setEnv(owner, { enabled: true, rollout: { by: "orgId", split: [{ variant: "on", percent: 100 }] } });
    const after = flagSchema.parse((await setEnv(owner, { rollout: null })).json());
    expect(after.environments[0]).toMatchObject({ enabled: true, rollout: null });
    for (const bad of [
      { rollout: { split: [{ variant: "on", percent: 60 }, { variant: "off", percent: 30 }] } },
      { rollout: { split: [{ variant: "maybe", percent: 100 }] } },
      { offVariant: "nope" },
      { rules: [{ attribute: "n", operator: "greater_than", values: ["many"], variant: "on" }] },
      { rules: [{ attribute: "v", operator: "semver_less", values: ["x.y"], variant: "on" }] },
    ]) {
      const r = await setEnv(owner, bad);
      expect(r.statusCode, JSON.stringify(bad)).toBe(400);
    }
    expect(flagSchema.parse((await get(owner)).json()).environments[0]!.offVariant).toBe("off");
  });

  it("a dry run says what would change and writes nothing", async () => {
    const { owner } = await seed();
    await create(owner);
    const plan = await setEnv(owner, { enabled: true }, "production", "new-checkout", { dryRun: true });
    expect(plan.statusCode).toBe(200);
    expect(dryRunPlanSchema.parse(plan.json()).summary).toContain("enabled");
    expect(flagSchema.parse((await get(owner)).json()).environments[0]!.enabled).toBe(false);
  });

  it("will not drop a variant that something still uses, and can replace the list otherwise", async () => {
    const { owner } = await seed();
    await create(owner, { slug: "tier", type: "string", variants: [{ name: "a", value: "A" }, { name: "b", value: "B" }, { name: "c", value: "C" }] });
    const dropped = await t.call(routes.flagsUpdate, { as: owner, params: { ...P, flag: "tier" }, body: { variants: [{ name: "a", value: "A" }] } });
    expect(dropped.statusCode).toBe(400); // the fallthrough is b
    const ok = await t.call(routes.flagsUpdate, { as: owner, params: { ...P, flag: "tier" }, body: { description: "Tiers", variants: [{ name: "a", value: "A" }, { name: "b", value: "BB" }] } });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(flagSchema.parse(ok.json())).toMatchObject({ description: "Tiers", variants: [{ name: "a", value: "A" }, { name: "b", value: "BB" }] });
  });
});

describe("archiving", () => {
  it("hides the flag from the list and the definitions, refuses changes, and brings it back", async () => {
    const { owner } = await seed();
    await create(owner);
    await setEnv(owner, { enabled: true });
    const secret = await tokenFor(owner);
    expect(flagDefinitionsSchema.parse((await definitions(secret)).json()).flags.map((f) => f.slug)).toEqual(["new-checkout"]);

    const archived = await t.call(routes.flagsArchive, { as: owner, params: { ...P, flag: "new-checkout" } });
    expect(flagSchema.parse(archived.json()).archivedAt).not.toBeNull();
    expect(flagListSchema.parse((await t.call(routes.flagsList, { as: owner, params: P })).json()).items).toEqual([]);
    expect(flagListSchema.parse((await t.call(routes.flagsList, { as: owner, params: P, query: { archived: true } as never })).json()).items).toHaveLength(1);
    expect(flagDefinitionsSchema.parse((await definitions(secret)).json()).flags).toEqual([]);
    const refused = await setEnv(owner, { enabled: false });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().detail.reason).toBe("flag_archived");

    const back = await t.call(routes.flagsUnarchive, { as: owner, params: { ...P, flag: "new-checkout" } });
    expect(flagSchema.parse(back.json())).toMatchObject({ archivedAt: null });
    expect(flagDefinitionsSchema.parse((await definitions(secret)).json()).flags[0]).toMatchObject({ slug: "new-checkout", enabled: true });
    expect(await actions()).toEqual(["flag.create", "flag.environment_update", "flag.token_reveal", "flag.archive", "flag.unarchive"]);
  });
});

describe("evaluating", () => {
  const evaluate = (as: Credentials, b: Record<string, unknown>) => t.call(routes.flagsEvaluate, { as, body: b as never });

  it("answers what the shared evaluator answers, with the reason, per environment", async () => {
    const { owner } = await seed();
    await create(owner);
    await create(owner, { slug: "banner", type: "string", variants: [{ name: "none", value: "" }, { name: "sale", value: "50% off" }] });
    await setEnv(owner, { enabled: true, rules: [{ id: "pro", attribute: "plan", operator: "is", values: ["pro"], variant: "on" }], fallthrough: "off" });
    await setEnv(owner, { enabled: true, fallthrough: "sale" }, "production", "banner");
    const res = await evaluate(owner, { project: "shop", environment: "production", context: { plan: "pro", userId: "u1" } });
    expect(res.statusCode, res.body).toBe(200);
    const out = evaluateFlagsSchema.parse(res.json());
    expect(out.results).toEqual([
      { slug: "banner", value: "50% off", variant: "sale", reason: "fallthrough" },
      { slug: "new-checkout", value: true, variant: "on", reason: "rule", ruleId: "pro" },
    ]);
    const free = evaluateFlagsSchema.parse((await evaluate(owner, { project: "shop", environment: "production", context: { plan: "free" }, flags: ["new-checkout", "missing"] })).json());
    expect(free.results[0]).toMatchObject({ value: false, reason: "fallthrough" });
    expect(free.results[1]).toMatchObject({ slug: "missing", reason: "error", value: null });
    // preview was never turned on
    const preview = evaluateFlagsSchema.parse((await evaluate(owner, { project: "shop", environment: "preview", context: { plan: "pro" }, flags: ["new-checkout"] })).json());
    expect(preview.results[0]).toMatchObject({ value: false, reason: "off" });
  });

  it("the definitions route and the evaluate route agree, key by key", async () => {
    const { owner } = await seed();
    await create(owner);
    await setEnv(owner, { enabled: true, rollout: { split: [{ variant: "on", percent: 40 }, { variant: "off", percent: 60 }] } });
    const defs = flagDefinitionsSchema.parse((await definitions(await tokenFor(owner))).json()).flags;
    for (const userId of ["a", "b", "c", "d", "e", "f", "g", "h"]) {
      const served = evaluateFlagsSchema.parse((await evaluate(owner, { project: "shop", environment: "production", context: { userId } })).json()).results[0]!;
      expect(served).toEqual(evaluateFlag(defs[0]!, { userId }));
    }
  });
});

describe("who may do what", () => {
  it("a viewer reads and evaluates but changes nothing; a developer changes flags but cannot see the token; an admin can", async () => {
    const { owner, member } = await seed();
    await create(owner);
    const viewer = await member("viewer");
    const dev = await member("developer");
    const admin = await member("admin");
    expect((await get(viewer)).statusCode).toBe(200);
    expect((await t.call(routes.flagsList, { as: viewer, params: P })).statusCode).toBe(200);
    expect((await t.call(routes.flagsEvaluate, { as: viewer, body: { project: "shop", environment: "production" } as never })).statusCode).toBe(200);
    expect((await create(viewer, { slug: "x", type: "boolean" })).statusCode).toBe(403);
    expect((await setEnv(viewer, { enabled: true })).statusCode).toBe(403);
    expect((await t.call(routes.flagsArchive, { as: viewer, params: { ...P, flag: "new-checkout" } })).statusCode).toBe(403);
    expect((await t.call(routes.flagsTokenGet, { as: viewer, params, query: {} as never })).statusCode).toBe(403);

    expect((await create(dev, { slug: "dev-made", type: "boolean" })).statusCode).toBe(201);
    expect((await setEnv(dev, { enabled: true })).statusCode).toBe(200);
    expect((await t.call(routes.flagsTokenGet, { as: dev, params, query: {} as never })).statusCode).toBe(403);
    expect((await t.call(routes.flagsTokenRotate, { as: dev, params, query: {} as never })).statusCode).toBe(403);
    expect((await t.call(routes.flagsTokenGet, { as: admin, params, query: {} as never })).statusCode).toBe(200);
  });

  it("someone with no access to the project does not learn it exists", async () => {
    const { owner } = await seed();
    const stranger = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    expect((await t.call(routes.flagsList, { as: stranger, params: P })).statusCode).toBe(404);
    expect((await t.call(routes.flagsEvaluate, { as: stranger, body: { project: "shop", environment: "production" } as never })).statusCode).toBe(404);
  });

  it("tokens: flags:read reads and evaluates, flags:write also reads, the default scopes do neither; secrets:read shows the token", async () => {
    const { owner } = await seed();
    await create(owner);
    const read = await t.tokenFor(owner, { scopes: ["flags:read"] });
    const write = await t.tokenFor(owner, { scopes: ["flags:write"] });
    const plain = await t.tokenFor(owner);
    expect((await get(read)).statusCode).toBe(200);
    expect((await setEnv(read, { enabled: true })).statusCode).toBe(403);
    expect((await get(write)).statusCode).toBe(200);
    expect((await setEnv(write, { enabled: true })).statusCode).toBe(200);
    const denied = await get(plain);
    expect(denied.statusCode).toBe(403);
    expect(denied.json().detail.scope).toBe("flags:read");
    expect((await t.call(routes.flagsEvaluate, { as: plain, body: { project: "shop", environment: "production" } as never })).statusCode).toBe(403);
    expect((await t.call(routes.flagsEvaluate, { as: read, body: { project: "shop", environment: "production" } as never })).statusCode).toBe(200);
    expect((await t.call(routes.flagsTokenGet, { as: write, params, query: {} as never })).statusCode).toBe(403);
    const secrets = await t.tokenFor(owner, { scopes: ["secrets:read"] });
    expect((await t.call(routes.flagsTokenGet, { as: secrets, params, query: {} as never })).statusCode).toBe(200);
  });

  it("a token limited to one project evaluates there and nowhere else", async () => {
    const { owner, s } = await seed();
    const other = await seedDeployable(t.db, owner.organisationId, { projectSlug: "blog", appSlug: "site" });
    const limited = await t.tokenFor(owner, { scopes: ["flags:read"], projectIds: [s.project.id] });
    const body = { environment: "production" };
    expect((await t.call(routes.flagsEvaluate, { as: limited, body: { ...body, project: "shop" } as never })).statusCode).toBe(200);
    const elsewhere = await t.call(routes.flagsEvaluate, { as: limited, body: { ...body, project: "blog" } as never });
    expect(elsewhere.statusCode).toBe(403);
    expect(elsewhere.json().detail.reason).toBe("token_project_limit");
    expect(other.project.slug).toBe("blog");
  });
});

describe("the app's flags token and the definitions route", () => {
  it("is made on first use, stored encrypted and hashed, the same each time, one per environment", async () => {
    const { owner, s } = await seed();
    const first = await tokenFor(owner);
    expect(first).toMatch(/^cfl_/);
    expect(await tokenFor(owner)).toBe(first);
    const preview = await tokenFor(owner, "preview");
    expect(preview).not.toBe(first);
    const rows = await t.db.select().from(flagToken).where(eq(flagToken.appId, s.app.id));
    expect(rows).toHaveLength(2);
    const prod = rows.find((r) => r.environment === "production")!;
    expect(prod.secret).toMatch(/^v1:/);
    expect(decrypt(prod.secret, t.deps.key)).toBe(first);
    expect(prod.tokenHash).not.toContain(first);
    // the audit log records that it was shown, never the value
    const events = await t.db.select().from(auditEvent).where(eq(auditEvent.action, "flag.token_reveal"));
    expect(events).toHaveLength(3);
    expect(JSON.stringify(events)).not.toContain(first);
  });

  it("rotating makes the old token stop working", async () => {
    const { owner } = await seed();
    const old = await tokenFor(owner);
    expect((await definitions(old)).statusCode).toBe(200);
    const rotated = flagsTokenSchema.parse((await t.call(routes.flagsTokenRotate, { as: owner, params, query: { environment: "production" } as never })).json());
    expect(rotated.token).not.toBe(old);
    expect((await definitions(old)).statusCode).toBe(401);
    expect((await definitions(rotated.token)).statusCode).toBe(200);
    expect(await actions()).toContain("flag.token_rotate");
    const plan = await t.call(routes.flagsTokenRotate, { as: owner, params, query: { environment: "production", dryRun: true } as never });
    expect(plan.statusCode).toBe(200);
    expect((await definitions(rotated.token)).statusCode).toBe(200);
  });

  it("refuses a missing, a wrong, an API or a wrong-environment token", async () => {
    const { owner } = await seed();
    const secret = await tokenFor(owner);
    expect((await t.call(routes.flagsDefinitions, { query: { environment: "production" } })).statusCode).toBe(401);
    expect((await definitions("cfl_notarealtoken")).statusCode).toBe(401);
    const api = await t.tokenFor(owner, { scopes: ["flags:read", "flags:write", "secrets:read"] });
    expect((await definitions(api.secret)).statusCode).toBe(401);
    const wrong = await definitions(secret, "preview");
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().detail.issues[0].message).toContain("production");
    // and a flags token opens nothing else
    const asApi = await t.call(routes.flagsList, { params: P, headers: { authorization: `Bearer ${secret}` } });
    expect(asApi.statusCode).toBe(401);
  });

  it("answers with the project's flags in that environment only, and no one else's", async () => {
    const { owner } = await seed();
    const other = await seedDeployable(t.db, owner.organisationId, { projectSlug: "blog", appSlug: "site" });
    await create(owner);
    await t.call(routes.flagsCreate, { as: owner, params: { project: "blog" }, body: { slug: "blog-only", type: "boolean" } as never });
    await setEnv(owner, { enabled: true }, "preview");
    const prod = flagDefinitionsSchema.parse((await definitions(await tokenFor(owner))).json());
    const preview = flagDefinitionsSchema.parse((await definitions(await tokenFor(owner, "preview"), "preview")).json());
    expect(prod).toMatchObject({ environment: "production", flags: [{ slug: "new-checkout", enabled: false }] });
    expect(preview).toMatchObject({ environment: "preview", flags: [{ slug: "new-checkout", enabled: true }] });
    expect(other.app.slug).toBe("site");
  });

  it("changes without a redeploy: a new ETag after each edit, 304 when nothing changed", async () => {
    const { owner } = await seed();
    await create(owner);
    const secret = await tokenFor(owner);
    const first = await definitions(secret);
    const etag = first.headers.etag as string;
    expect(etag).toMatch(/^"[0-9a-f]{16}"$/);
    expect(flagDefinitionsSchema.parse(first.json()).version).toBe(etag.slice(1, -1));

    const same = await definitions(secret, "production", { "if-none-match": etag });
    expect(same.statusCode).toBe(304);
    expect(same.body).toBe("");
    expect(same.headers.etag).toBe(etag);

    await setEnv(owner, { enabled: true, rules: [{ attribute: "plan", operator: "is", values: ["pro"], variant: "on" }] });
    const changed = await definitions(secret, "production", { "if-none-match": etag });
    expect(changed.statusCode).toBe(200);
    expect(changed.headers.etag).not.toBe(etag);
    expect(flagDefinitionsSchema.parse(changed.json()).flags[0]).toMatchObject({ enabled: true, rules: [{ attribute: "plan" }] });
    // an edit to the other environment leaves production's version alone
    await setEnv(owner, { enabled: true }, "preview");
    expect((await definitions(secret, "production", { "if-none-match": changed.headers.etag as string })).statusCode).toBe(304);
  });
});
