import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { seedOrganisation, seedUser, withTestDb } from "../../test/db.ts";
import { session } from "../db/schema.ts";
import {
  SESSION_ABSOLUTE_LIFETIME_MS, SESSION_IDLE_LIFETIME_MS,
  createSession, getSession, revokeAllSessionsForUser, revokeSession,
} from "./sessions.ts";

const t = withTestDb();
beforeEach(() => t.reset());

async function setup() {
  const org = await seedOrganisation(t.db);
  const u = await seedUser(t.db, org.id, "hash");
  return { org, u, input: { userId: u.id, organisationId: org.id } };
}
const ago = (ms: number) => new Date(Date.now() - ms);
const rowFor = async (id: string) => (await t.db.select().from(session).where(eq(session.id, id)))[0]!;

describe("sessions", () => {
  it("round trips and returns the user without secrets", async () => {
    const { u, input } = await setup();
    const { token, id } = await createSession(t.db, input);
    const s = await getSession(t.db, token);
    expect(s?.id).toBe(id);
    expect(s?.user).toEqual({ id: u.id, email: u.email, isOwner: false, twoFactorEnabled: false });
    expect(JSON.stringify(s)).not.toContain("hash");
  });

  it("stores the SHA-256 of the token, not the token", async () => {
    const { input } = await setup();
    const { token, id } = await createSession(t.db, input);
    const row = await rowFor(id);
    expect(row.tokenHash).toBe(createHash("sha256").update(token).digest("hex"));
    expect(JSON.stringify(row)).not.toContain(token);
    expect(Buffer.from(token, "base64url").length).toBe(32);
  });

  it("returns null for an unknown token", async () => {
    await setup();
    expect(await getSession(t.db, "nope")).toBeNull();
  });

  it("refreshes last-used", async () => {
    const { input } = await setup();
    const { token, id } = await createSession(t.db, input);
    await t.db.update(session).set({ lastUsedAt: ago(120_000) }).where(eq(session.id, id));
    await getSession(t.db, token);
    expect(Date.now() - (await rowFor(id)).lastUsedAt!.getTime()).toBeLessThan(10_000);
  });

  // A4: like a token's last-used, a request inside the last minute does not write.
  it("does not rewrite last-used when it is under a minute old", async () => {
    const { input } = await setup();
    const { token, id } = await createSession(t.db, input);
    const recent = ago(10_000);
    await t.db.update(session).set({ lastUsedAt: recent }).where(eq(session.id, id));
    const s = await getSession(t.db, token);
    expect(s).not.toBeNull();
    expect((await rowFor(id)).lastUsedAt!.getTime()).toBe(recent.getTime());
  });

  it("rejects past the absolute expiry even if recently used", async () => {
    const { input } = await setup();
    const { token, id } = await createSession(t.db, input);
    await t.db.update(session).set({ expiresAt: ago(1000) }).where(eq(session.id, id));
    expect(await getSession(t.db, token)).toBeNull();
    // and a session inside its lifetime still works
    await t.db.update(session).set({ expiresAt: new Date(Date.now() + SESSION_ABSOLUTE_LIFETIME_MS) }).where(eq(session.id, id));
    expect(await getSession(t.db, token)).not.toBeNull();
  });

  it("rejects after the idle expiry, and use keeps it alive", async () => {
    const { input } = await setup();
    const { token, id } = await createSession(t.db, input);
    await t.db.update(session).set({ lastUsedAt: ago(SESSION_IDLE_LIFETIME_MS - 60_000) }).where(eq(session.id, id));
    expect(await getSession(t.db, token)).not.toBeNull();
    await t.db.update(session).set({ lastUsedAt: ago(SESSION_IDLE_LIFETIME_MS + 60_000) }).where(eq(session.id, id));
    expect(await getSession(t.db, token)).toBeNull();
  });

  it("rejects a revoked session", async () => {
    const { input } = await setup();
    const { token } = await createSession(t.db, input);
    await revokeSession(t.db, token);
    expect(await getSession(t.db, token)).toBeNull();
  });

  it("revokes all sessions for one user only", async () => {
    const { org, input } = await setup();
    const other = await seedUser(t.db, org.id, "hash");
    const a = await createSession(t.db, input);
    const b = await createSession(t.db, input);
    const c = await createSession(t.db, { userId: other.id, organisationId: org.id });
    await revokeAllSessionsForUser(t.db, input.userId);
    expect(await getSession(t.db, a.token)).toBeNull();
    expect(await getSession(t.db, b.token)).toBeNull();
    expect(await getSession(t.db, c.token)).not.toBeNull();
  });

  it("works inside a transaction", async () => {
    const { input } = await setup();
    const token = await t.db.transaction(async (tx) => (await createSession(tx, input)).token);
    expect(await getSession(t.db, token)).not.toBeNull();
  });
});
