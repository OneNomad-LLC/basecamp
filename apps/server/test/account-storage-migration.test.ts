import { readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { seedOrganisation, seedProject, withTestDb } from "./db.ts";

// Task 8.3: migration 0022 takes the project off databases and buckets. The test database is already migrated, so this puts the two tables back into their
// old shape (a project column, names unique per project), writes rows where two projects used the same name, and runs the migration's SQL on them.

const t = withTestDb();
const migration = readFileSync(join(import.meta.dirname, "..", "src", "db", "migrations", "0024_account_storage.sql"), "utf8");
const statements = migration.split("--> statement-breakpoint").filter((s) => s.trim());

async function backToProjectOwned() {
  for (const table of ["service_attachment", "bucket_attachment"]) {
    for (const col of ["in_production", "in_preview", "sensitive"]) await t.db.execute(sql.raw(`alter table "${table}" drop column "${col}"`));
  }
  for (const table of ["service", "bucket"]) {
    await t.db.execute(sql.raw(`alter table "${table}" add column "project_id" text`));
    await t.db.execute(sql.raw(`alter table "${table}" add constraint "${table}_project_id_project_id_fk" foreign key ("project_id") references "project"("id") on delete cascade`));
  }
  await t.db.execute(sql.raw(`drop index "service_org_slug_uq"`));
  await t.db.execute(sql.raw(`drop index "bucket_org_name_uq"`));
  await t.db.execute(sql.raw(`create unique index "service_project_slug_uq" on "service" ("project_id","slug")`));
  await t.db.execute(sql.raw(`create unique index "bucket_project_name_uq" on "bucket" ("project_id","name")`));
}

const svc = (id: string, org: string, project: string, slug: string, status: string, at: string) => sql.raw(
  `insert into "service" (id, organisation_id, project_id, kind, name, slug, version, status, memory_mb, credentials, actor_type, created_at) values ('${id}', '${org}', '${project}', 'postgres', '${slug}', '${slug}', '18', '${status}', 256, 'x', 'user', '${at}')`);
const bkt = (id: string, org: string, project: string, name: string, at: string) => sql.raw(
  `insert into "bucket" (id, organisation_id, project_id, name, alias, actor_type, created_at) values ('${id}', '${org}', '${project}', '${name}', 'nd-${id}', 'user', '${at}')`);

describe("migration 0022 (account storage)", () => {
  it("keeps the oldest of a clashing name, renames the later ones with a suffix, reports each, and recreates a renamed running database", async () => {
    const org = await seedOrganisation(t.db);
    const other = await seedOrganisation(t.db, "Other");
    const shop = await seedProject(t.db, org.id);
    const blog = await seedProject(t.db, org.id);
    const third = await seedProject(t.db, org.id);
    const elsewhere = await seedProject(t.db, other.id);
    await backToProjectOwned();
    await t.db.execute(sql.raw(`update "project" set slug = 'shop' where id = '${shop.id}'`));
    await t.db.execute(sql.raw(`update "project" set slug = 'blog' where id = '${blog.id}'`));
    await t.db.execute(sql.raw(`update "project" set slug = 'third' where id = '${third.id}'`));
    // three projects each with a database "main" (and one already called main-2), the same for a bucket "uploads"; another organisation may reuse the names.
    await t.db.execute(svc("svc_shop", org.id, shop.id, "main", "running", "2026-01-01T00:00:00Z"));
    await t.db.execute(svc("svc_blog", org.id, blog.id, "main", "running", "2026-01-02T00:00:00Z"));
    await t.db.execute(svc("svc_third", org.id, third.id, "main", "failed", "2026-01-03T00:00:00Z"));
    await t.db.execute(svc("svc_taken", org.id, third.id, "main-2", "running", "2026-01-04T00:00:00Z"));
    await t.db.execute(svc("svc_other", other.id, elsewhere.id, "main", "running", "2026-01-05T00:00:00Z"));
    await t.db.execute(bkt("bkt_shop", org.id, shop.id, "uploads", "2026-01-01T00:00:00Z"));
    await t.db.execute(bkt("bkt_blog", org.id, blog.id, "uploads", "2026-01-02T00:00:00Z"));
    await t.db.execute(bkt("bkt_other", other.id, elsewhere.id, "uploads", "2026-01-03T00:00:00Z"));

    const notices: string[] = [];
    const client = new pg.Client({ connectionString: t.url });
    client.on("notice", (n) => notices.push(n.message ?? ""));
    await client.connect();
    try { for (const s of statements) await client.query(s); } finally { await client.end(); }

    const rows = async (table: string, col: string) => Object.fromEntries((await t.db.execute<{ id: string; v: string; status: string }>(sql.raw(`select id, ${col} as v, status from "${table}"`))).rows.map((r) => [r.id, r]));
    const services = await rows("service", "slug");
    expect(services.svc_shop!.v).toBe("main");
    expect(services.svc_blog!.v).toBe("main-3"); // main-2 was taken by another database
    expect(services.svc_third!.v).toBe("main-4");
    expect(services.svc_taken!.v).toBe("main-2");
    expect(services.svc_other!.v).toBe("main");
    const buckets = await rows("bucket", "name");
    expect(buckets.bkt_shop!.v).toBe("uploads");
    expect(buckets.bkt_blog!.v).toBe("uploads-2");
    expect(buckets.bkt_other!.v).toBe("uploads");
    // a renamed database that was running is recreated under its new host name; one that had failed is left as it was; the unrenamed are untouched
    expect(services.svc_blog!.status).toBe("creating");
    expect(services.svc_third!.status).toBe("failed");
    expect(services.svc_shop!.status).toBe("running");
    const jobs = (await t.db.execute<{ type: string; payload: { serviceId: string } }>(sql.raw(`select type, payload from "job"`))).rows;
    expect(jobs).toEqual([{ type: "provision_service", payload: { serviceId: "svc_blog" } }]);
    expect(notices).toEqual([
      "Account storage: the database main of project blog is now called main-3 (its name was already used in the account).",
      "Account storage: the database main of project third is now called main-4 (its name was already used in the account).",
      "Account storage: the bucket uploads of project blog is now called uploads-2 (its name was already used in the account).",
    ]);
    // names are unique per organisation from here on
    await expect(t.db.execute(svc("svc_dup", org.id, "x", "main", "running", "2026-02-01T00:00:00Z"))).rejects.toThrow();
  });
});
