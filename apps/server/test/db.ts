import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, inject } from "vitest";
import { idPrefixes, newId } from "@nomad-deploy/schema/ids";
import type { ProjectRole } from "@nomad-deploy/schema/entities/project-role";
import { closeDb, createDb, type Db, type DbOrTx } from "../src/db/client.ts";
import * as schema from "../src/db/schema.ts";
import { TEMPLATE_DB } from "./pg-template.ts";

export interface TestDb {
  /** Read these inside tests and hooks, not at module load: they are set in beforeAll. */
  readonly db: Db;
  readonly url: string;
  /** Empties every table. Call it in beforeEach if tests must not see each other's rows. */
  reset(): Promise<void>;
}

/**
 * One throwaway migrated database per test file, on the one Postgres the whole run shares (started by the global
 * setup, see pg-global.ts): a copy of the migrated template, dropped in afterAll. Files never see each other's data.
 * Call at the top level of a test file.
 */
export function withTestDb(): TestDb {
  let admin: Db | undefined;
  let name: string | undefined;
  let url: string | undefined;
  let db: Db | undefined;
  const ready = () => {
    if (!db || !url) throw new Error("withTestDb: the database is only available inside tests and hooks");
    return { db, url };
  };

  beforeAll(async () => {
    const adminUrl = inject("pgAdminUrl");
    name = `nd_${randomBytes(6).toString("hex")}`;
    admin = createDb(adminUrl);
    await admin.$client.query(`create database ${name} template ${TEMPLATE_DB}`);
    const u = new URL(adminUrl);
    u.pathname = `/${name}`;
    url = u.toString();
    db = createDb(url);
  });

  afterAll(async () => {
    if (db) await closeDb(db);
    if (admin && name) await admin.$client.query(`drop database if exists ${name} with (force)`);
    if (admin) await closeDb(admin);
  });

  return {
    get db() { return ready().db; },
    get url() { return ready().url; },
    async reset() {
      // Replica mode skips the append-only trigger on audit_event; the test user is a superuser.
      await ready().db.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        const { rows } = await tx.execute<{ t: string }>(
          sql`select quote_ident(tablename) as t from pg_tables where schemaname = 'public'`,
        );
        await tx.execute(sql.raw(`truncate ${rows.map((r) => r.t).join(", ")}`));
      });
    },
  };
}

export async function seedOrganisation(db: DbOrTx, name = "Org") {
  const [row] = await db.insert(schema.organisation).values({ id: newId(idPrefixes.organisation), name }).returning();
  return row!;
}

export async function seedServer(db: DbOrTx, organisationId: string, address = "203.0.113.10") {
  const [row] = await db.insert(schema.server)
    .values({ id: newId(idPrefixes.server), organisationId, address }).returning();
  return row!;
}

/** `passwordHash` is stored as given; hash it yourself if the test needs a real one. */
export async function seedUser(
  db: DbOrTx,
  organisationId: string,
  passwordHash: string,
  opts: { email?: string; isOwner?: boolean } = {},
) {
  const id = newId(idPrefixes.user);
  const [row] = await db.insert(schema.user).values({
    id, organisationId, passwordHash, email: opts.email ?? `${id}@example.test`, isOwner: opts.isOwner ?? false,
  }).returning();
  return row!;
}

/** Creates the project and, when `member` is given, a membership row for that user. */
export async function seedProject(
  db: DbOrTx,
  organisationId: string,
  opts: { name?: string; member?: { userId: string; role?: ProjectRole } } = {},
) {
  const id = newId(idPrefixes.project);
  const [row] = await db.insert(schema.project)
    .values({ id, organisationId, name: opts.name ?? "Project", slug: id }).returning();
  if (opts.member) {
    await db.insert(schema.projectMember)
      .values({ organisationId, projectId: id, userId: opts.member.userId, role: opts.member.role ?? "admin" });
  }
  return row!;
}
