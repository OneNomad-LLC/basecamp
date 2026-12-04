import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { newId } from "@onenomad/schema/ids";
import * as schema from "../src/db/schema.ts";
import { withTestDb } from "./db.ts";

const t = withTestDb();

test("migrations create every table", async () => {
  const { rows } = await t.db.execute<{ table_name: string }>(
    sql`select table_name from information_schema.tables where table_schema = 'public'`,
  );
  const expected = [
    "app", "audit_event", "deployment", "environment", "job", "organisation", "project", "project_member",
    "server", "session", "setup_link", "source_upload", "token", "user",
  ];
  expect(rows.map((r) => r.table_name)).toEqual(expect.arrayContaining(expected));
});

test("audit events cannot be changed at all, and keep their project id when the project is deleted", async () => {
  const org = { id: newId("org"), name: "Org" };
  const proj = { id: newId("prj"), organisationId: org.id, name: "P", slug: "p" };
  const event = {
    id: newId("aud"),
    organisationId: org.id,
    projectId: proj.id,
    actorType: "user" as const,
    actorUserId: newId("usr"),
    origin: "api" as const,
    action: "project.created",
  };
  await t.db.insert(schema.organisation).values(org);
  await t.db.insert(schema.project).values(proj);
  await t.db.insert(schema.auditEvent).values(event);

  const update = t.db.execute(sql`update audit_event set action = 'x' where id = ${event.id}`);
  await expect(update).rejects.toMatchObject({ cause: { message: expect.stringMatching(/append-only/) } });
  await expect(t.db.execute(sql`delete from audit_event`)).rejects.toMatchObject({ cause: { message: expect.stringMatching(/append-only/) } });
  await expect(t.db.execute(sql`truncate audit_event`)).rejects.toMatchObject({ cause: { message: expect.stringMatching(/append-only/) } });
  await expect(t.db.execute(sql`update audit_event set project_id = null where id = ${event.id}`)).rejects.toMatchObject({ cause: { message: expect.stringMatching(/append-only/) } });

  await t.db.execute(sql`delete from project where id = ${proj.id}`);
  const { rows } = await t.db.execute<{ project_id: string | null }>(
    sql`select project_id from audit_event where id = ${event.id}`,
  );
  expect(rows[0]?.project_id).toBe(proj.id);
});
