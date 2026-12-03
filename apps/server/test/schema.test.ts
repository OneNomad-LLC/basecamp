import { fileURLToPath } from "node:url";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, expect, test } from "vitest";
import { newId } from "@nomad-deploy/schema/ids";
import * as schema from "../src/db/schema.ts";

// Pinned to the major version the install script will run.
const POSTGRES_IMAGE = "postgres:17.6-alpine";

let container: StartedPostgreSqlContainer;
let db: ReturnType<typeof drizzle<typeof schema>>;

beforeAll(async () => {
  container = await new PostgreSqlContainer(POSTGRES_IMAGE).start();
  db = drizzle(container.getConnectionUri(), { schema });
  await migrate(db, { migrationsFolder: fileURLToPath(new URL("../src/db/migrations", import.meta.url)) });
});

afterAll(async () => {
  await db?.$client.end();
  await container?.stop();
});

test("migrations create every table", async () => {
  const { rows } = await db.execute<{ table_name: string }>(
    sql`select table_name from information_schema.tables where table_schema = 'public'`,
  );
  const expected = [
    "app", "audit_event", "deployment", "environment", "job", "organisation", "project", "project_member",
    "server", "session", "setup_link", "source_upload", "token", "user",
  ];
  expect(rows.map((r) => r.table_name)).toEqual(expect.arrayContaining(expected));
});

test("audit events cannot be changed, only detached from a deleted project", async () => {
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
  await db.insert(schema.organisation).values(org);
  await db.insert(schema.project).values(proj);
  await db.insert(schema.auditEvent).values(event);

  const update = db.execute(sql`update audit_event set action = 'x' where id = ${event.id}`);
  await expect(update).rejects.toMatchObject({ cause: { message: expect.stringMatching(/append-only/) } });
  await expect(db.execute(sql`delete from audit_event`)).rejects.toMatchObject({ cause: { message: expect.stringMatching(/append-only/) } });
  await expect(db.execute(sql`truncate audit_event`)).rejects.toMatchObject({ cause: { message: expect.stringMatching(/append-only/) } });

  await db.execute(sql`delete from project where id = ${proj.id}`);
  const { rows } = await db.execute<{ project_id: string | null }>(
    sql`select project_id from audit_event where id = ${event.id}`,
  );
  expect(rows[0]?.project_id).toBeNull();
});
