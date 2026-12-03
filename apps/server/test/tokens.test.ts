import { beforeEach, describe, expect, it } from "vitest";
import { brand } from "@nomad-deploy/schema/brand";
import { idPrefixes, newId } from "@nomad-deploy/schema/ids";
import type { ProjectRole } from "@nomad-deploy/schema/entities/project-role";
import { tokenCreatedSchema, tokenListItemSchema, tokenSchema } from "@nomad-deploy/schema/entities/token";
import { dryRunPlanSchema, pageOf } from "@nomad-deploy/schema/routes/define";
import { routes } from "@nomad-deploy/schema/routes/registry";
import { adminCommand } from "../src/admin/cli.ts";
import { createToken } from "../src/auth/tokens.ts";
import { auditEvent, projectMember, token } from "../src/db/schema.ts";
import { seedProject } from "./db.ts";
import { withTestApp, type Credentials, type SignedIn } from "./app.ts";

const t = withTestApp();
const page = pageOf(tokenListItemSchema);
const future = () => new Date(Date.now() + 86_400_000).toISOString();
const seen: string[] = []; // every response body this file produces, checked for hashes and secrets at the end

const call: typeof t.call = async (route, req) => {
  const res = await t.call(route, req);
  seen.push(res.body);
  return res;
};
const create = (as: Credentials, body: Record<string, unknown>, query: { dryRun?: string } = {}) =>
  call(routes.tokensCreate, { as, body: { name: "agent", ...body } as never, query });
const revoke = (as: Credentials, tokenId: string, query: { dryRun?: string } = {}) =>
  call(routes.tokensRevoke, { as, params: { tokenId } as never, query });

/** A person in the owner's organisation, with a role on each given project. */
async function person(owner: SignedIn, memberships: [string, ProjectRole][] = []): Promise<SignedIn> {
  const p = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
  for (const [projectId, role] of memberships) await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId, userId: p.userId, role });
  return p;
}
const counts = async () => ({ tokens: (await t.db.select().from(token)).length, audit: (await t.db.select().from(auditEvent)).length });

describe("tokensCreate", () => {
  beforeEach(() => t.reset());

  it("returns the secret once, stores only a hash, and audits without either", async () => {
    const owner = await t.signedInOwner();
    const res = await create(owner, { name: "ci", scopes: ["deploy"], expiresAt: future() });
    expect(res.statusCode).toBe(201);
    const body = tokenCreatedSchema.parse(res.json());
    expect(body.secret.startsWith(brand.tokenPrefix)).toBe(true);
    expect(body).toMatchObject({ name: "ci", scopes: ["deploy"], projectIds: null, userId: owner.userId, createdFrom: "api", revokedAt: null });
    const [row] = await t.db.select().from(token);
    expect(row!.tokenHash).not.toBe(body.secret);
    const [a] = await t.db.select().from(auditEvent);
    expect(a).toMatchObject({ action: "token.create", targetType: "token", targetId: body.id, actorUserId: owner.userId, actorType: "user" });
    expect(a!.detail).toEqual({ tokenId: body.id, name: "ci", scopes: ["deploy"], projectIds: null });
    expect(JSON.stringify(a)).not.toContain(body.secret);
    expect(JSON.stringify(a)).not.toContain(row!.tokenHash);
  });

  it("defaults to the default scopes and every project", async () => {
    const owner = await t.signedInOwner();
    const body = tokenCreatedSchema.parse((await create(owner, {})).json());
    expect(body.scopes).toEqual(["deploy", "logs:read", "rollback"]);
    expect(body.projectIds).toBeNull();
  });

  it("refuses an expiry in the past, an empty project list, and an unknown scope", async () => {
    const owner = await t.signedInOwner();
    const past = await create(owner, { expiresAt: new Date(Date.now() - 1000).toISOString() });
    expect(past.statusCode).toBe(400);
    expect(past.json().code).toBe("validation_failed");
    expect((await create(owner, { projectIds: [] })).statusCode).toBe(400);
    expect((await create(owner, { scopes: ["root"] })).statusCode).toBe(400);
    expect(await counts()).toEqual({ tokens: 0, audit: 0 });
  });

  it("lets a viewer make a default-scope token and refuses an elevated one, naming the role", async () => {
    const owner = await t.signedInOwner();
    const p = await seedProject(t.db, owner.organisationId);
    const viewer = await person(owner, [[p.id, "viewer"]]);
    expect((await create(viewer, { scopes: ["deploy"] })).statusCode).toBe(201);
    expect((await create(viewer, { scopes: ["deploy"], projectIds: [p.id] })).statusCode).toBe(201);
    const wide = await create(viewer, { scopes: ["delete"] });
    expect(wide.statusCode).toBe(403);
    expect(wide.json()).toMatchObject({ code: "forbidden", detail: { needs: "owner" } });
    const narrow = await create(viewer, { scopes: ["secrets:read"], projectIds: [p.id] });
    expect(narrow.statusCode).toBe(403);
    expect(narrow.json()).toMatchObject({ code: "forbidden", detail: { needs: "admin" } });
    expect(narrow.json().message).toContain("admin");
  });

  it("lets a project admin make an elevated token for their project, but not one that includes a project where they are a developer", async () => {
    const owner = await t.signedInOwner();
    const a = await seedProject(t.db, owner.organisationId);
    const b = await seedProject(t.db, owner.organisationId);
    const admin = await person(owner, [[a.id, "admin"], [b.id, "developer"]]);
    const ok = tokenCreatedSchema.parse((await create(admin, { scopes: ["deploy", "domains"], projectIds: [a.id] })).json());
    expect(ok.projectIds).toEqual([a.id]);
    const refused = await create(admin, { scopes: ["domains"], projectIds: [a.id, b.id] });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().detail.needs).toBe("admin");
    // Not limited to projects: only the owner.
    expect((await create(admin, { scopes: ["domains"] })).statusCode).toBe(403);
  });

  it("lets the owner make an elevated token, limited or not", async () => {
    const owner = await t.signedInOwner();
    const p = await seedProject(t.db, owner.organisationId);
    expect((await create(owner, { scopes: ["delete", "domains", "secrets:read"] })).statusCode).toBe(201);
    expect((await create(owner, { scopes: ["delete"], projectIds: [p.id] })).statusCode).toBe(201);
  });

  it("answers a project the person cannot see like one that does not exist", async () => {
    const owner = await t.signedInOwner();
    const mine = await seedProject(t.db, owner.organisationId);
    const hidden = await seedProject(t.db, owner.organisationId);
    const other = await t.signedInOwner();
    const foreign = await seedProject(t.db, other.organisationId);
    const dev = await person(owner, [[mine.id, "developer"]]);
    const unknown = await create(dev, { projectIds: [newId(idPrefixes.project)] });
    const notMember = await create(dev, { projectIds: [mine.id, hidden.id] });
    const otherOrg = await create(owner, { projectIds: [foreign.id] });
    for (const res of [unknown, notMember, otherOrg]) {
      expect(res.statusCode).toBe(404);
      expect(res.json().code).toBe("not_found");
    }
    expect(unknown.json()).toEqual(notMember.json());
    expect(await counts()).toEqual({ tokens: 0, audit: 0 });
  });

  it("a dry run returns a plan and changes nothing", async () => {
    const owner = await t.signedInOwner();
    const res = await create(owner, { scopes: ["deploy"] }, { dryRun: "true" });
    expect(res.statusCode).toBe(200);
    expect(dryRunPlanSchema.parse(res.json()).wouldDo.length).toBe(1);
    expect(res.body).not.toContain(brand.tokenPrefix);
    expect(await counts()).toEqual({ tokens: 0, audit: 0 });
    // A dry run is refused the same way a real request would be.
    const viewer = await person(owner);
    expect((await create(viewer, { scopes: ["delete"] }, { dryRun: "true" })).statusCode).toBe(403);
  });
});

describe("tokensList", () => {
  beforeEach(() => t.reset());

  it("lists only the caller's own tokens, newest first, paged, with revoked state and no secrets", async () => {
    const owner = await t.signedInOwner();
    const other = await person(owner);
    const ids: string[] = [];
    for (const name of ["one", "two", "three"]) ids.push(tokenCreatedSchema.parse((await create(owner, { name })).json()).id);
    await create(other, { name: "theirs" });
    await revoke(owner, ids[0]!);

    const first = page.parse((await call(routes.tokensList, { as: owner, query: { limit: 2 } as never })).json());
    expect(first.items.map((i) => i.name)).toEqual(["three", "two"]);
    expect(first.nextCursor).not.toBeNull();
    const second = page.parse((await call(routes.tokensList, { as: owner, query: { limit: 2, cursor: first.nextCursor! } as never })).json());
    expect(second.items.map((i) => i.name)).toEqual(["one"]);
    expect(second.items[0]!.revokedAt).not.toBeNull();
    expect(second.nextCursor).toBeNull();
    const mine = page.parse((await call(routes.tokensList, { as: other })).json());
    expect(mine.items.map((i) => i.name)).toEqual(["theirs"]);
    expect(mine.items[0]!.owner).toEqual({ id: other.userId, email: expect.any(String) });
  });

  it("lets the owner list every token in the organisation with its owner; anyone else is forbidden, with a hint", async () => {
    const owner = await t.signedInOwner();
    const other = await person(owner);
    await create(owner, { name: "mine" });
    await create(other, { name: "theirs" });
    const elsewhere = await t.signedInOwner(); // another organisation: never in the list
    await create(elsewhere, { name: "foreign" });

    const all = page.parse((await call(routes.tokensList, { as: owner, query: { everyone: "true" } as never })).json());
    expect(all.items.map((i) => [i.name, i.owner.id])).toEqual([["theirs", other.userId], ["mine", owner.userId]]);
    expect(all.items.every((i) => /@/.test(i.owner.email))).toBe(true);
    // the owner's plain list is still only their own
    expect(page.parse((await call(routes.tokensList, { as: owner })).json()).items.map((i) => i.name)).toEqual(["mine"]);
    expect(page.parse((await call(routes.tokensList, { as: owner, query: { everyone: "false" } as never })).json()).items).toHaveLength(1);

    const refused = await call(routes.tokensList, { as: other, query: { everyone: "true" } as never });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ code: "forbidden", detail: { needs: "owner" }, hint: expect.stringContaining("everyone") });
  });
});

describe("tokensRevoke", () => {
  beforeEach(() => t.reset());

  it("revokes your own token, audits once, and answers the same the second time", async () => {
    const owner = await t.signedInOwner();
    const made = tokenCreatedSchema.parse((await create(owner, {})).json());
    const first = await revoke(owner, made.id);
    expect(first.statusCode).toBe(200);
    const body = tokenSchema.parse(first.json());
    expect(body.revokedAt).not.toBeNull();
    const second = await revoke(owner, made.id);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());
    const audits = (await t.db.select().from(auditEvent)).filter((a) => a.action === "token.revoke");
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ targetId: made.id, actorUserId: owner.userId });
  });

  it("refuses the token on its very next request after revocation", async () => {
    const owner = await t.signedInOwner();
    const p = await seedProject(t.db, owner.organisationId, { member: { userId: owner.userId } });
    const made = tokenCreatedSchema.parse((await create(owner, { scopes: ["deploy"] })).json());
    const bearer = { headers: { authorization: `Bearer ${made.secret}` } } as unknown as Credentials;
    const use = () => t.call(routes.projectsGet, { as: bearer, params: { project: p.id } as never });
    expect((await use()).statusCode).toBe(200);
    await revoke(owner, made.id);
    const after = await use();
    expect(after.statusCode).toBe(401);
    expect(after.json().code).toBe("auth_required");
  });

  it("refuses an expired token at use", async () => {
    const owner = await t.signedInOwner();
    const p = await seedProject(t.db, owner.organisationId, { member: { userId: owner.userId } });
    const old = await createToken(t.db, { organisationId: owner.organisationId, userId: owner.userId, name: "old", scopes: ["deploy"], projectIds: null, expiresAt: new Date(Date.now() - 1000), createdFrom: "api" });
    const res = await t.call(routes.projectsGet, { as: { headers: { authorization: `Bearer ${old.secret}` } } as never, params: { project: p.id } as never });
    expect(res.statusCode).toBe(401);
  });

  it("a token limited to project A is forbidden on project B", async () => {
    const owner = await t.signedInOwner();
    const a = await seedProject(t.db, owner.organisationId, { member: { userId: owner.userId } });
    const b = await seedProject(t.db, owner.organisationId, { member: { userId: owner.userId } });
    const made = tokenCreatedSchema.parse((await create(owner, { projectIds: [a.id] })).json());
    const as = { headers: { authorization: `Bearer ${made.secret}` } } as never;
    expect((await t.call(routes.projectsGet, { as, params: { project: a.id } as never })).statusCode).toBe(200);
    const denied = await t.call(routes.projectsGet, { as, params: { project: b.id } as never });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().code).toBe("forbidden");
  });

  it("the owner can revoke anyone's token in the organisation; another person cannot see it", async () => {
    const owner = await t.signedInOwner();
    const alice = await person(owner);
    const bob = await person(owner);
    const made = tokenCreatedSchema.parse((await create(alice, {})).json());
    const hidden = await revoke(bob, made.id);
    expect(hidden.statusCode).toBe(404);
    expect(hidden.json()).toEqual((await revoke(bob, newId(idPrefixes.token))).json());
    expect((await t.db.select().from(token))[0]!.revokedAt).toBeNull();
    const res = await revoke(owner, made.id);
    expect(res.statusCode).toBe(200);
    expect(tokenSchema.parse(res.json())).toMatchObject({ id: made.id, userId: alice.userId });
    const [a] = (await t.db.select().from(auditEvent)).filter((x) => x.action === "token.revoke");
    expect(a).toMatchObject({ actorUserId: owner.userId, targetId: made.id });
    expect(a!.detail).toMatchObject({ ownerUserId: alice.userId });
  });

  it("a dry run returns a plan and changes nothing", async () => {
    const owner = await t.signedInOwner();
    const made = tokenCreatedSchema.parse((await create(owner, {})).json());
    const before = await counts();
    const res = await revoke(owner, made.id, { dryRun: "true" });
    expect(res.statusCode).toBe(200);
    dryRunPlanSchema.parse(res.json());
    expect(await counts()).toEqual(before);
    expect((await t.db.select().from(token))[0]!.revokedAt).toBeNull();
  });

  it("a second organisation's owner cannot see or revoke the first's tokens", async () => {
    const one = await t.signedInOwner();
    const two = await t.signedInOwner();
    const made = tokenCreatedSchema.parse((await create(one, {})).json());
    expect((await revoke(two, made.id)).statusCode).toBe(404);
    expect(page.parse((await call(routes.tokensList, { as: two })).json()).items).toEqual([]);
    expect((await t.db.select().from(token))[0]!.revokedAt).toBeNull();
  });
});

describe("session-only", () => {
  beforeEach(() => t.reset());

  it("refuses a bearer token on all three, pointing to the dashboard and the server command", async () => {
    const owner = await t.signedInOwner();
    const made = await t.tokenFor(owner, { scopes: ["deploy"] });
    const target = tokenCreatedSchema.parse((await create(owner, {})).json());
    const before = await counts();
    const results = [
      await call(routes.tokensCreate, { as: made, body: { name: "x" } as never }),
      await call(routes.tokensCreate, { as: made, body: { name: "x" } as never, query: { dryRun: "true" } }),
      await call(routes.tokensList, { as: made }),
      await call(routes.tokensRevoke, { as: made, params: { tokenId: target.id } as never }),
    ];
    for (const res of results) {
      expect(res.statusCode).toBe(403);
      const e = res.json();
      expect(e).toMatchObject({ code: "forbidden", detail: { needs: "person" } });
      expect(e.hint).toContain("dashboard");
      expect(e.hint).toContain(adminCommand);
    }
    expect(await counts()).toEqual(before);
  });

  it("never returns a stored hash, and only creation returns a secret", async () => {
    const owner = await t.signedInOwner();
    const made = tokenCreatedSchema.parse((await create(owner, {})).json());
    await call(routes.tokensList, { as: owner });
    await revoke(owner, made.id);
    await create(owner, {}, { dryRun: "true" });
    const hashes = (await t.db.select().from(token)).map((r) => r.tokenHash);
    expect(hashes.length).toBeGreaterThan(0);
    for (const body of seen) for (const h of hashes) expect(body).not.toContain(h);
    const secretBodies = seen.filter((b) => b.includes(brand.tokenPrefix));
    // Only the create responses (the first one here) carry anything with the prefix.
    for (const b of secretBodies) expect(JSON.parse(b)).toHaveProperty("secret");
  });
});
