import { beforeEach, describe, expect, it } from "vitest";
import type { ProjectRole } from "@onenomad/schema/entities/project-role";
import { tokenCreatedSchema, tokenListItemSchema, tokenSchema } from "@onenomad/schema/entities/token";
import { pageOf } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import { createToken } from "../src/auth/tokens.ts";
import { auditEvent, projectMember } from "../src/db/schema.ts";
import { seedProject } from "./db.ts";
import { withTestApp, type Credentials, type SignedIn } from "./app.ts";

// Q-8: the elevated scope tokens:manage. A token holding it manages tokens, within what it holds itself.

const t = withTestApp();
beforeEach(() => t.reset());

const day = 86_400_000;
const page = pageOf(tokenListItemSchema);
const create = (as: Credentials, body: Record<string, unknown>) => t.call(routes.tokensCreate, { as, body: { name: "child", ...body } as never });
const list = (as: Credentials, query: Record<string, unknown> = {}) => t.call(routes.tokensList, { as, query: query as never });
const revoke = (as: Credentials, tokenId: string) => t.call(routes.tokensRevoke, { as, params: { token: tokenId } as never });

/** A token for `user` with the given scopes, projects and expiry (the test helper cannot set an expiry). */
async function tokenOf(user: SignedIn, scopes: string[], projectIds: string[] | null = null, expiresAt: Date | null = null, name = "manager"): Promise<Credentials & { tokenId: string }> {
  const made = await createToken(t.db, { organisationId: user.organisationId, userId: user.userId, name, scopes, projectIds, expiresAt, createdFrom: "api" });
  return { ...user, tokenId: made.id, secret: made.secret, headers: { authorization: `Bearer ${made.secret}` } } as never;
}
async function member(owner: SignedIn, memberships: [string, ProjectRole][]): Promise<SignedIn> {
  const p = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
  for (const [projectId, role] of memberships) await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId, userId: p.userId, role });
  return p;
}
const forbidden = (res: { statusCode: number; json(): { code: string; detail?: unknown } }, code: string, detail: object) => {
  expect(res.statusCode).toBeGreaterThanOrEqual(400);
  expect(res.json().code).toBe(code);
  expect(res.json().detail).toMatchObject(detail);
};

describe("tokens:manage on tokensCreate", () => {
  it("creates a narrower token and audits the token as the actor", async () => {
    const owner = await t.signedInOwner();
    const manager = await tokenOf(owner, ["deploy", "logs:read", "tokens:manage"]);
    const res = await create(manager, { scopes: ["deploy"] });
    expect(res.statusCode).toBe(201);
    const child = tokenCreatedSchema.parse(res.json());
    expect(child).toMatchObject({ scopes: ["deploy"], userId: owner.userId, createdFrom: "api" });
    const audits = (await t.db.select().from(auditEvent)).filter((a) => a.action === "token.create");
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorType: "token", actorTokenId: manager.tokenId, actorUserId: owner.userId, targetId: child.id });
    expect(JSON.stringify(audits[0])).not.toContain(child.secret);
  });

  it("refuses a token without the scope, on all three routes", async () => {
    const owner = await t.signedInOwner();
    const plain = await tokenOf(owner, ["deploy"]);
    for (const res of [await create(plain, {}), await list(plain), await revoke(plain, plain.tokenId)]) {
      forbidden(res, "missing_scope", { scope: "tokens:manage" });
    }
  });

  it("refuses a scope the creating token does not hold, and grants tokens:manage only because it holds it", async () => {
    const owner = await t.signedInOwner();
    const manager = await tokenOf(owner, ["deploy", "tokens:manage"]);
    forbidden(await create(manager, { scopes: ["deploy", "logs:read"] }), "missing_scope", { scope: "logs:read" });
    forbidden(await create(manager, { scopes: ["delete"] }), "missing_scope", { scope: "delete" });
    expect((await create(manager, { scopes: ["deploy", "tokens:manage"] })).statusCode).toBe(201);
    // A token that lacks it cannot hand it on: it cannot reach the route at all.
    const plain = await tokenOf(owner, ["deploy"]);
    forbidden(await create(plain, { scopes: ["tokens:manage"] }), "missing_scope", { scope: "tokens:manage" });
  });

  it("never gives more than the person could hold: a non-admin's elevated grant is refused, even through a token", async () => {
    const owner = await t.signedInOwner();
    const p = await seedProject(t.db, owner.organisationId);
    const dev = await member(owner, [[p.id, "developer"]]);
    // From a session: the scope is elevated, so a developer cannot grant it.
    forbidden(await create(dev, { scopes: ["tokens:manage"], projectIds: [p.id] }), "forbidden", { reason: "elevated_scope", needs: "admin" });
    // A token the owner made for them with it, limited to the project, cannot get around that.
    const manager = await tokenOf(dev, ["deploy", "tokens:manage"], [p.id]);
    forbidden(await create(manager, { scopes: ["tokens:manage"], projectIds: [p.id] }), "forbidden", { reason: "elevated_scope", needs: "admin" });
    expect((await create(manager, { scopes: ["deploy"], projectIds: [p.id] })).statusCode).toBe(201);
  });

  it("an admin of every project the token covers may grant it, from a session or from a token that holds it", async () => {
    const owner = await t.signedInOwner();
    const p = await seedProject(t.db, owner.organisationId);
    const admin = await member(owner, [[p.id, "admin"]]);
    expect((await create(admin, { scopes: ["tokens:manage"], projectIds: [p.id] })).statusCode).toBe(201);
    forbidden(await create(admin, { scopes: ["tokens:manage"] }), "forbidden", { reason: "elevated_scope", needs: "owner" });
    const manager = await tokenOf(admin, ["tokens:manage"], [p.id]);
    expect((await create(manager, { scopes: ["tokens:manage"], projectIds: [p.id] })).statusCode).toBe(201);
  });

  it("a project-limited token creates only tokens limited to a subset of its projects", async () => {
    const owner = await t.signedInOwner();
    const a = await seedProject(t.db, owner.organisationId);
    const b = await seedProject(t.db, owner.organisationId);
    const c = await seedProject(t.db, owner.organisationId);
    const manager = await tokenOf(owner, ["deploy", "tokens:manage"], [a.id, b.id]);
    expect(tokenSchema.parse((await create(manager, { scopes: ["deploy"], projectIds: [a.id] })).json()).projectIds).toEqual([a.id]);
    expect((await create(manager, { scopes: ["deploy"], projectIds: [a.id, b.id] })).statusCode).toBe(201);
    forbidden(await create(manager, { scopes: ["deploy"] }), "forbidden", { reason: "token_project_limit" });
    forbidden(await create(manager, { scopes: ["deploy"], projectIds: [a.id, c.id] }), "forbidden", { reason: "token_project_limit" });
  });

  it("a created token may not outlive a creating token that expires", async () => {
    const owner = await t.signedInOwner();
    const ends = new Date(Date.now() + 2 * day);
    const manager = await tokenOf(owner, ["deploy", "tokens:manage"], null, ends);
    const bad = { code: "validation_failed", detail: { reason: "invalid_request" } };
    for (const expiresAt of [undefined, null, new Date(Date.now() + 3 * day).toISOString()]) {
      forbidden(await create(manager, { scopes: ["deploy"], ...(expiresAt !== undefined && { expiresAt }) }), bad.code, bad.detail);
    }
    const ok = await create(manager, { scopes: ["deploy"], expiresAt: new Date(Date.now() + day).toISOString() });
    expect(ok.statusCode).toBe(201);
    // A creating token that never expires leaves the choice free.
    const forever = await tokenOf(owner, ["deploy", "tokens:manage"], null, null, "forever");
    expect((await create(forever, { scopes: ["deploy"] })).statusCode).toBe(201);
  });
});

describe("tokens:manage on tokensList and tokensRevoke", () => {
  it("lists only its own user's tokens, and refuses everyone, even for the owner's token", async () => {
    const owner = await t.signedInOwner();
    const other = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    const theirs = await tokenOf(other, ["deploy"], null, null, "theirs");
    const manager = await tokenOf(owner, ["tokens:manage"]);
    const res = await list(manager);
    expect(res.statusCode).toBe(200);
    const ids = page.parse(res.json()).items.map((i) => i.id);
    expect(ids).toContain(manager.tokenId);
    expect(ids).not.toContain(theirs.tokenId);
    forbidden(await list(manager, { everyone: true }), "forbidden", { reason: "person_only", needs: "person" });
    // The owner's session still can.
    expect(page.parse((await list(owner, { everyone: true })).json()).items.map((i) => i.id)).toContain(theirs.tokenId);
  });

  it("revokes its own user's tokens, audited with the token as actor, and never another user's", async () => {
    const owner = await t.signedInOwner();
    const other = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    const theirs = await tokenOf(other, ["deploy"], null, null, "theirs");
    const mine = await tokenOf(owner, ["deploy"], null, null, "mine");
    const manager = await tokenOf(owner, ["tokens:manage"]);
    const done = await revoke(manager, mine.tokenId);
    expect(done.statusCode).toBe(200);
    expect(tokenSchema.parse(done.json()).revokedAt).not.toBeNull();
    const audits = (await t.db.select().from(auditEvent)).filter((a) => a.action === "token.revoke");
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorType: "token", actorTokenId: manager.tokenId, targetId: mine.tokenId });
    // Even the owner's token reaches only the owner's own tokens; the owner's session can still revoke anyone's.
    expect((await revoke(manager, theirs.tokenId)).statusCode).toBe(404);
    expect((await revoke(owner, theirs.tokenId)).statusCode).toBe(200);
  });

  it("revoking a token revokes the tokens it created, and the ones those created, and no others", async () => {
    const owner = await t.signedInOwner();
    const manager = await tokenOf(owner, ["deploy", "tokens:manage"]);
    const bystander = await tokenOf(owner, ["deploy"], null, null, "bystander");
    const child = tokenCreatedSchema.parse((await create(manager, { scopes: ["deploy", "tokens:manage"] })).json());
    const asChild = { ...owner, headers: { authorization: `Bearer ${child.secret}` } };
    const grandchild = tokenCreatedSchema.parse((await create(asChild, { scopes: ["deploy"] })).json());
    const me = (secret: string) => t.call(routes.authMe, { headers: { authorization: `Bearer ${secret}` } });
    expect((await me(grandchild.secret)).statusCode).toBe(200);
    expect((await revoke(owner, manager.tokenId)).statusCode).toBe(200);
    for (const secret of [child.secret, grandchild.secret]) expect((await me(secret)).statusCode).toBe(401);
    expect((await t.call(routes.authMe, { as: bystander })).statusCode).toBe(200); // a token it did not make is untouched
  });

  it("a project-limited token lists and revokes only its user's tokens that reach no more than it does", async () => {
    const owner = await t.signedInOwner();
    const a = await seedProject(t.db, owner.organisationId);
    const b = await seedProject(t.db, owner.organisationId);
    const manager = await tokenOf(owner, ["tokens:manage"], [a.id]);
    const unlimited = await tokenOf(owner, ["deploy"], null, null, "unlimited");
    const wider = await tokenOf(owner, ["deploy"], [a.id, b.id], null, "wider");
    const within = await tokenOf(owner, ["deploy"], [a.id], null, "within");
    const ids = page.parse((await list(manager)).json()).items.map((i) => i.id);
    expect(ids).toContain(within.tokenId);
    expect(ids).not.toContain(unlimited.tokenId);
    expect(ids).not.toContain(wider.tokenId);
    expect((await revoke(manager, unlimited.tokenId)).statusCode).toBe(404);
    expect((await revoke(manager, wider.tokenId)).statusCode).toBe(404);
    expect((await revoke(manager, within.tokenId)).statusCode).toBe(200);
  });
});
