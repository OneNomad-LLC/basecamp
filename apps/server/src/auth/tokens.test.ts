import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { ApiException } from "@onenomad/schema/errors";
import { tokenSchema } from "@onenomad/schema/entities/token";
import { seedOrganisation, seedProject, seedUser, withTestDb } from "../../test/db.ts";
import { token } from "../db/schema.ts";
import { createToken, listTokens, revokeToken, revokeTokensForUser, verifyToken } from "./tokens.ts";

const t = withTestDb();
beforeEach(() => t.reset());

async function setup() {
  const org = await seedOrganisation(t.db);
  const u = await seedUser(t.db, org.id, "hash", { isOwner: true });
  const base = {
    organisationId: org.id, userId: u.id, name: "ci", scopes: ["deploy", "logs:read"],
    projectIds: null, expiresAt: null, createdFrom: "api" as const,
  };
  return { org, u, base };
}
const rowFor = async (id: string) => (await t.db.select().from(token).where(eq(token.id, id)))[0]!;
const refusal = async (p: Promise<unknown>) => {
  const e = await p.then(() => null, (x: unknown) => x);
  expect(e).toBeInstanceOf(ApiException);
  return (e as ApiException).error;
};

describe("tokens", () => {
  it("creates then verifies, returning a valid entity and principal", async () => {
    const { org, u, base } = await setup();
    const { secret, ...entity } = await createToken(t.db, base);
    expect(secret.startsWith("camp_")).toBe(true);
    expect(() => tokenSchema.parse(entity)).not.toThrow();
    expect(await verifyToken(t.db, secret)).toEqual({
      tokenId: entity.id, userId: u.id, organisationId: org.id,
      scopes: ["deploy", "logs:read"], projectIds: null, isOwner: true,
    });
  });

  it("still accepts a token made before the rename, which starts with the old prefix", async () => {
    const { base } = await setup();
    const { id } = await createToken(t.db, base);
    const old = ["ndt", "old-secret"].join("_");
    await t.db.update(token).set({ tokenHash: createHash("sha256").update(old).digest("hex") }).where(eq(token.id, id));
    expect((await verifyToken(t.db, old))?.tokenId).toBe(id);
  });

  it("stores a hash, not the secret", async () => {
    const { base } = await setup();
    const { secret, id } = await createToken(t.db, base);
    const row = await rowFor(id);
    expect(row.tokenHash).toBe(createHash("sha256").update(secret).digest("hex"));
    expect(JSON.stringify(row)).not.toContain(secret);
  });

  it("rejects a wrong secret", async () => {
    const { base } = await setup();
    const { secret } = await createToken(t.db, base);
    expect(await verifyToken(t.db, secret + "x")).toBeNull();
    expect(await verifyToken(t.db, "camp_nope")).toBeNull();
  });

  it("rejects revoked and expired tokens", async () => {
    const { org, u, base } = await setup();
    const a = await createToken(t.db, base);
    await revokeToken(t.db, { tokenId: a.id, userId: u.id, organisationId: org.id });
    expect(await verifyToken(t.db, a.secret)).toBeNull();
    const b = await createToken(t.db, { ...base, expiresAt: new Date(Date.now() + 60_000) });
    expect(await verifyToken(t.db, b.secret)).not.toBeNull();
    await t.db.update(token).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(token.id, b.id));
    expect(await verifyToken(t.db, b.secret)).toBeNull();
  });

  it("throttles last-used writes to once a minute", async () => {
    const { base } = await setup();
    const { secret, id } = await createToken(t.db, base);
    expect((await rowFor(id)).lastUsedAt).toBeNull();
    await verifyToken(t.db, secret);
    const first = (await rowFor(id)).lastUsedAt!;
    expect(first).toBeInstanceOf(Date);
    await verifyToken(t.db, secret);
    expect((await rowFor(id)).lastUsedAt).toEqual(first);
    const old = new Date(Date.now() - 120_000);
    await t.db.update(token).set({ lastUsedAt: old }).where(eq(token.id, id));
    await verifyToken(t.db, secret);
    expect((await rowFor(id)).lastUsedAt!.getTime()).toBeGreaterThan(old.getTime() + 100_000);
  });

  it("keeps project ids null or a list", async () => {
    const { org, u, base } = await setup();
    const p = await seedProject(t.db, org.id, { member: { userId: u.id } });
    const all = await createToken(t.db, base);
    const some = await createToken(t.db, { ...base, projectIds: [p.id] });
    expect((await verifyToken(t.db, all.secret))?.projectIds).toBeNull();
    expect((await verifyToken(t.db, some.secret))?.projectIds).toEqual([p.id]);
  });

  it("lists newest first, scoped to the user, never with a hash", async () => {
    const { org, u, base } = await setup();
    const other = await seedUser(t.db, org.id, "hash");
    const a = await createToken(t.db, base);
    const b = await createToken(t.db, { ...base, name: "second" });
    await createToken(t.db, { ...base, userId: other.id });
    const list = await listTokens(t.db, { organisationId: org.id, userId: u.id });
    expect(list.map((x) => x.id)).toEqual([b.id, a.id]);
    list.forEach((x) => tokenSchema.parse(x));
    expect(JSON.stringify(list)).not.toMatch(/hash|camp_/i);
  });

  it("refuses unknown scopes, naming the scope", async () => {
    const { base } = await setup();
    const e = await refusal(createToken(t.db, { ...base, scopes: ["deploy", "root"] }));
    expect(e.code).toBe("validation_failed");
    expect(e.message).toContain('"root"');
  });

  it("refuses elevated scopes for createdFrom server but allows defaults", async () => {
    const { base } = await setup();
    const e = await refusal(createToken(t.db, { ...base, createdFrom: "server", scopes: ["deploy", "delete"] }));
    expect(e.code).toBe("validation_failed");
    expect(e.message).toContain('"delete"');
    await expect(createToken(t.db, { ...base, createdFrom: "server", scopes: ["deploy", "rollback"] })).resolves.toBeTruthy();
    await expect(createToken(t.db, { ...base, scopes: ["secrets:read"] })).resolves.toBeTruthy();
  });

  it("stamps a revoke with the time it is given (the app's clock), not the database's", async () => {
    const { org, u, base } = await setup();
    const a = await createToken(t.db, base);
    const when = new Date("2031-05-06T07:08:09.123Z");
    const revoked = await revokeToken(t.db, { tokenId: a.id, userId: u.id, organisationId: org.id, now: when });
    expect(revoked.revokedAt).toBe(when.toISOString());
  });

  it("revokes twice safely, keeping the first time; wrong owner is not found", async () => {
    const { org, u, base } = await setup();
    const a = await createToken(t.db, base);
    const input = { tokenId: a.id, userId: u.id, organisationId: org.id };
    const first = await revokeToken(t.db, input);
    const second = await revokeToken(t.db, input);
    expect(first.revokedAt).not.toBeNull();
    expect(second.revokedAt).toBe(first.revokedAt);
    const other = await seedUser(t.db, org.id, "hash");
    expect((await refusal(revokeToken(t.db, { ...input, userId: other.id }))).code).toBe("not_found");
  });

  it("revokes every token for a user", async () => {
    const { u, base } = await setup();
    const a = await createToken(t.db, base);
    const b = await createToken(t.db, base);
    await revokeTokensForUser(t.db, u.id);
    expect(await verifyToken(t.db, a.secret)).toBeNull();
    expect(await verifyToken(t.db, b.secret)).toBeNull();
  });
});
