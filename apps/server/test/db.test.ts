import { beforeEach, expect, test } from "vitest";
import { count } from "drizzle-orm";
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
