import { beforeEach, expect, test, vi } from "vitest";
import { count } from "drizzle-orm";
import { closeDb, createDb } from "../src/db/client.ts";
import * as schema from "../src/db/schema.ts";
import { seedOrganisation, seedProject, seedUser, withTestDb } from "./db.ts";

const t = withTestDb();
beforeEach(() => t.reset());

test("writes and reads through the handle, and in a transaction", async () => {
  const org = await seedOrganisation(t.db);
  await t.db.transaction(async (tx) => {
    const user = await seedUser(tx, org.id, "hash");
    await seedProject(tx, org.id, { member: { userId: user.id } });
  });
  const [row] = await t.db.select({ n: count() }).from(schema.projectMember);
  expect(row!.n).toBe(1);
});

// A2: Postgres restarting emits `error` on the idle clients of the pool. With no listener that is an uncaught exception.
test("an error on an idle pooled client is handed to the handler, not thrown", async () => {
  const seen: unknown[] = [];
  const db = createDb(t.url, (e) => seen.push(e));
  try {
    expect(() => db.$client.emit("error", new Error("terminating connection due to administrator command"))).not.toThrow();
    expect(seen).toHaveLength(1);
  } finally { await closeDb(db); }
});

test("without a handler of its own, the pool's error is written to stderr as one line", async () => {
  const lines: string[] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { lines.push(a.join(" ")); });
  const db = createDb(t.url);
  try {
    expect(() => db.$client.emit("error", new Error("boom"))).not.toThrow();
    expect(lines.join("")).toContain("idle database connection");
  } finally { spy.mockRestore(); await closeDb(db); }
});

test("reset clears data, including append-only audit events", async () => {
  const org = await seedOrganisation(t.db);
  const project = await seedProject(t.db, org.id);
  await t.db.insert(schema.auditEvent).values({
    id: "aud_x", organisationId: org.id, projectId: project.id, actorType: "user", actorUserId: "usr_x", origin: "api", action: "x",
  });
  await t.reset();
  for (const table of [schema.organisation, schema.project, schema.auditEvent]) {
    const [row] = await t.db.select({ n: count() }).from(table);
    expect(row!.n).toBe(0);
  }
});
