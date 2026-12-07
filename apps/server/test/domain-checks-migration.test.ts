import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { notificationChannel } from "../src/db/schema.ts";
import { seedOrganisation, seedProject, withTestDb } from "./db.ts";

// 11.3: migration 0034 gives the new domain event to the project channels that heard about all four of the old ones. The test database is already migrated, so this runs the
// migration's data statement on rows as they were before it.

const t = withTestDb();
const migration = readFileSync(join(import.meta.dirname, "..", "src", "db", "migrations", "0034_domain_checks.sql"), "utf8");
const run = async () => { for (const statement of migration.split("--> statement-breakpoint")) if (statement.includes("UPDATE")) await t.db.execute(sql.raw(statement)); };
const four = ["deploy.failed", "app.down", "cron.failed", "backup.failed"];

describe("migration 0034", () => {
  it("adds the domain event to a project channel with all four defaults, and to nothing else", async () => {
    const org = await seedOrganisation(t.db);
    const proj = await seedProject(t.db, org.id);
    const channel = async (name: string, events: string[], projectId: string | null) => {
      const id = newId(idPrefixes.notificationTarget);
      await t.db.insert(notificationChannel).values({ id, organisationId: org.id, projectId, name, kind: "webhook", config: "x", events });
      return id;
    };
    const all = await channel("all", four, proj.id);
    const subset = await channel("subset", ["deploy.failed", "app.down"], proj.id);
    const server = await channel("server", four, null);
    const has = await channel("has", [...four, "domain.misconfigured"], proj.id);

    await run();
    await run(); // twice: the same

    const events = async (id: string) => (await t.db.select().from(notificationChannel).where(eq(notificationChannel.id, id)))[0]!.events;
    expect(await events(all)).toEqual([...four, "domain.misconfigured"]);
    expect(await events(subset)).toEqual(["deploy.failed", "app.down"]);
    expect(await events(server)).toEqual(four);
    expect(await events(has)).toEqual([...four, "domain.misconfigured"]);
  });
});
