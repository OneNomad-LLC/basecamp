import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { seedOrganisation, seedUser, withTestDb } from "../../test/db.ts";
import { auditEvent, organisation, server, session, setupLink, user } from "../db/schema.ts";
import { verifyPassword } from "./password.ts";
import { getSession } from "./sessions.ts";
import {
  SETUP_LINK_LIFETIME_MS, completeSetup, createSetupLink, ensureOrganisation, getSetupStatus,
} from "./setup.ts";

const t = withTestDb();
beforeEach(() => t.reset());

const PASSWORD = "correct horse battery staple";
const finish = (rawToken: string, over: Partial<{ email: string; password: string; organisationName: string; ip: string }> = {}) =>
  completeSetup(t.db, { rawToken, email: "Owner@Example.test", password: PASSWORD, serverAddress: "203.0.113.5", ...over });
async function newLink() {
  const org = await ensureOrganisation(t.db);
  return { org, ...(await createSetupLink(t.db, { organisationId: org.id, createdFrom: "server" })) };
}
const failsWith = (p: Promise<unknown>, code: string) =>
  expect(p).rejects.toMatchObject({ error: { code } });

describe("setup", () => {
  it("ensureOrganisation is idempotent", async () => {
    const a = await ensureOrganisation(t.db);
    const b = await ensureOrganisation(t.db);
    expect(b.id).toBe(a.id);
    const both = await Promise.all([ensureOrganisation(t.db), ensureOrganisation(t.db)]);
    expect(both[0].id).toBe(a.id);
    expect(await t.db.select().from(organisation)).toHaveLength(1);
  });

  it("ensureOrganisation creates only one row when first called concurrently", async () => {
    await Promise.all([ensureOrganisation(t.db), ensureOrganisation(t.db), ensureOrganisation(t.db)]);
    expect(await t.db.select().from(organisation)).toHaveLength(1);
  });

  it("returns the session's own expiry and records the audit row in the same transaction", async () => {
    const { token } = await newLink();
    const done = await finish(token, { ip: "198.51.100.7" });
    const [row] = await t.db.select().from(session);
    expect(done.expiresAt.getTime()).toBe(row!.expiresAt.getTime());
    const [audit] = await t.db.select().from(auditEvent);
    expect(audit).toMatchObject({ action: "auth.setup", actorUserId: done.user.id, ip: "198.51.100.7" });
  });

  it("happy path: owner, server and a working session", async () => {
    const { org, token } = await newLink();
    expect(await getSetupStatus(t.db)).toEqual({ needed: true, hasLiveLink: true });
    const { user: owner, sessionToken } = await finish(token);
    expect(owner).toMatchObject({ organisationId: org.id, email: "owner@example.test", isOwner: true });
    expect(await verifyPassword(PASSWORD, owner.passwordHash)).toBe(true);
    expect(await t.db.select().from(server)).toMatchObject([{ organisationId: org.id, address: "203.0.113.5" }]);
    expect((await getSession(t.db, sessionToken))?.user.id).toBe(owner.id);
    expect(await getSetupStatus(t.db)).toEqual({ needed: false, hasLiveLink: false });
  });

  it("names the organisation when asked (trimmed), and keeps the placeholder when the name is absent or blank", async () => {
    const named = await newLink();
    await finish(named.token, { organisationName: "  Tidewater Ltd  " });
    expect((await t.db.select().from(organisation))[0]?.name).toBe("Tidewater Ltd");
    await t.reset();
    for (const organisationName of [undefined, "", "   "]) {
      const l = await newLink();
      await finish(l.token, organisationName === undefined ? {} : { organisationName });
      expect((await t.db.select().from(organisation))[0]?.name).toBe("My organisation");
      await t.reset();
    }
  });

  it("stores a hash, not the token, and expires after the lifetime", async () => {
    const { token, expiresAt } = await newLink();
    const [row] = await t.db.select().from(setupLink);
    expect(row!.tokenHash).not.toBe(token);
    expect(JSON.stringify(row)).not.toContain(token);
    expect(Math.abs(expiresAt.getTime() - Date.now() - SETUP_LINK_LIFETIME_MS)).toBeLessThan(60_000);
  });

  it("works once", async () => {
    const { token } = await newLink();
    await finish(token);
    await failsWith(finish(token, { email: "other@example.test" }), "setup_link_invalid");
  });

  it("rejects an expired link and a wrong token with the same error", async () => {
    const { token, id } = await newLink();
    await t.db.update(setupLink).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(setupLink.id, id));
    const expired = await finish(token).catch((e) => e);
    const wrong = await finish("not-the-token").catch((e) => e);
    expect(expired.error.code).toBe("setup_link_invalid");
    expect(wrong.error).toEqual(expired.error);
    expect(await t.db.select().from(user)).toHaveLength(0);
  });

  it("a second link invalidates the first", async () => {
    const first = await newLink();
    const second = await createSetupLink(t.db, { organisationId: first.org.id, createdFrom: "api" });
    await failsWith(finish(first.token), "setup_link_invalid");
    await finish(second.token);
  });

  it("refuses to make a link once an owner exists", async () => {
    const org = await seedOrganisation(t.db);
    await seedUser(t.db, org.id, "hash", { isOwner: true });
    await failsWith(createSetupLink(t.db, { organisationId: org.id, createdFrom: "server" }), "conflict");
    expect(await getSetupStatus(t.db)).toEqual({ needed: false, hasLiveLink: false });
  });

  it("a weak password leaves the link usable", async () => {
    const { token } = await newLink();
    await failsWith(finish(token, { password: "short" }), "validation_failed");
    expect(await t.db.select().from(user)).toHaveLength(0);
    const [row] = await t.db.select().from(setupLink);
    expect(row!.usedAt).toBeNull();
    await finish(token);
  });

  it("rolls back and keeps the link when a later step fails", async () => {
    const { token, org } = await newLink();
    await seedUser(t.db, org.id, "hash", { email: "owner@example.test" }); // clashes on the unique email
    await expect(finish(token)).rejects.toThrow();
    const [row] = await t.db.select().from(setupLink);
    expect(row!.usedAt).toBeNull();
  });

  it("two simultaneous requests: exactly one wins", async () => {
    const { token } = await newLink();
    const results = await Promise.allSettled([
      finish(token, { email: "a@example.test" }), finish(token, { email: "b@example.test" }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(await t.db.select().from(user)).toHaveLength(1);
    expect(await t.db.select().from(server)).toHaveLength(1);
  });
});
