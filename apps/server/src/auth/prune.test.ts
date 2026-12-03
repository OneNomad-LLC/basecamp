import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { seedOrganisation, seedUser, withTestDb } from "../../test/db.ts";
import { session, setupLink } from "../db/schema.ts";
import { PRUNE_GRACE_MS, pruneAuthRows } from "./prune.ts";
import { SESSION_IDLE_LIFETIME_MS, createSession, revokeSession } from "./sessions.ts";
import { createSetupLink } from "./setup.ts";

// A4: sessions and setup links that can never be used again are deleted, measured on the injected clock.
const t = withTestDb();
beforeEach(() => t.reset());

const DAY = 24 * 60 * 60 * 1000;
const ids = async (table: typeof session | typeof setupLink) => (await t.db.select({ id: table.id }).from(table)).map((r) => r.id).sort();

async function world() {
  const org = await seedOrganisation(t.db);
  const u = await seedUser(t.db, org.id, "hash");
  return { org, input: { userId: u.id, organisationId: org.id } };
}

describe("pruneAuthRows", () => {
  it("keeps live sessions and deletes expired, revoked and idle ones once the grace has passed", async () => {
    const { input } = await world();
    const live = await createSession(t.db, input);
    const expired = await createSession(t.db, input);
    const revoked = await createSession(t.db, input);
    const idle = await createSession(t.db, input);
    const now = new Date();
    await t.db.update(session).set({ expiresAt: new Date(now.getTime() - 2 * DAY) }).where(eq(session.id, expired.id));
    await revokeSession(t.db, revoked.token);
    await t.db.update(session).set({ revokedAt: new Date(now.getTime() - 2 * DAY) }).where(eq(session.id, revoked.id));
    await t.db.update(session).set({ lastUsedAt: new Date(now.getTime() - SESSION_IDLE_LIFETIME_MS - 2 * DAY) }).where(eq(session.id, idle.id));

    const removed = await pruneAuthRows(t.db, now);
    expect(removed.sessions).toBe(3);
    expect(await ids(session)).toEqual([live.id]);
  });

  it("leaves a session that ended a moment ago, then deletes it when the clock has moved past the grace", async () => {
    const { input } = await world();
    const s = await createSession(t.db, input);
    await revokeSession(t.db, s.token);
    expect((await pruneAuthRows(t.db, new Date())).sessions).toBe(0);
    expect((await pruneAuthRows(t.db, new Date(Date.now() + PRUNE_GRACE_MS + 60_000))).sessions).toBe(1);
  });

  it("deletes used and expired setup links, keeps a usable one", async () => {
    const { org } = await world();
    const now = new Date();
    const mk = async () => (await createSetupLink(t.db, { organisationId: org.id, createdFrom: "server" })).id;
    const usable = await mk();
    const used = await mk();
    const expired = await mk();
    await t.db.update(setupLink).set({ usedAt: new Date(now.getTime() - 2 * DAY), expiresAt: new Date(now.getTime() + DAY) }).where(eq(setupLink.id, used));
    await t.db.update(setupLink).set({ expiresAt: new Date(now.getTime() - 2 * DAY) }).where(eq(setupLink.id, expired));
    await t.db.update(setupLink).set({ expiresAt: new Date(now.getTime() + DAY) }).where(eq(setupLink.id, usable));
    const removed = await pruneAuthRows(t.db, now);
    expect(removed.setupLinks).toBe(2);
    expect(await ids(setupLink)).toEqual([usable]);
  });
});
