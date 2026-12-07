import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { deployment } from "../src/db/schema.ts";
import { seedDeployable, seedDeployment } from "./deploy-seed.ts";
import { seedOrganisation, seedUser, withTestDb } from "./db.ts";

// C5: step names became build, start_container, health_check, switch_traffic. Rows written before still hold the old
// names (with spaces) in `steps` and in `failure.step`; migration 0004 rewrites them. This runs that migration's SQL
// on rows written the old way (the test database is already migrated, so this is the same SQL applied to old data).

const t = withTestDb();
const migration = readFileSync(join(import.meta.dirname, "..", "src", "db", "migrations", "0004_step_names_snake_case.sql"), "utf8");
const run = async () => { for (const statement of migration.split("--> statement-breakpoint")) if (statement.trim()) await t.db.execute(sql.raw(statement)); };

const oldSteps = (switchStatus: string) => [
  { name: "build", status: "succeeded", startedAt: null, finishedAt: null },
  { name: "start container", status: "succeeded", startedAt: null, finishedAt: null },
  { name: "health check", status: "succeeded", startedAt: null, finishedAt: null },
  { name: "switch traffic", status: switchStatus, startedAt: "2026-01-01T00:00:00.000Z", finishedAt: null },
];

describe("migration 0004", () => {
  it("renames the steps of a stored deployment and the step of its failure, and leaves everything else alone", async () => {
    const org = await seedOrganisation(t.db);
    await seedUser(t.db, org.id, "hash");
    const s = await seedDeployable(t.db, org.id);
    const user = await seedUser(t.db, org.id, "hash", { email: "b@example.test" });
    const failed = await seedDeployment(t.db, s, user.id, { status: "failed", steps: oldSteps("skipped") as never, index: 1 });
    const live = await seedDeployment(t.db, s, user.id, { status: "superseded", steps: oldSteps("succeeded") as never, index: 2 });
    const queued = await seedDeployment(t.db, s, user.id, { status: "queued", index: 3 }); // already in the new names
    const failure = { step: "health check", kind: "wrong_port", reason: "The health check on port 3000 got no answer.", lastLines: ["health check line"], nextAction: "Fix it.", command: null, servingDeploymentId: null };
    await t.db.update(deployment).set({ failure: failure as never }).where(eq(deployment.id, failed.id));

    await run();

    const row = async (id: string) => (await t.db.select().from(deployment).where(eq(deployment.id, id)))[0]!;
    expect((await row(failed.id)).steps.map((x) => x.name)).toEqual(["build", "start_container", "health_check", "switch_traffic"]);
    expect((await row(failed.id)).steps[3]).toMatchObject({ status: "skipped", startedAt: "2026-01-01T00:00:00.000Z" });
    expect((await row(failed.id)).failure).toEqual({ ...failure, step: "health_check" }); // the sentence and the log line keep their words
    expect((await row(live.id)).steps.map((x) => `${x.name}:${x.status}`)).toEqual(["build:succeeded", "start_container:succeeded", "health_check:succeeded", "switch_traffic:succeeded"]);
    expect((await row(queued.id)).steps.map((x) => x.name)).toEqual(["build", "start_container", "health_check", "switch_traffic"]);
    expect((await row(queued.id)).failure).toBeNull();
  });

  it("can run twice", async () => {
    const org = await seedOrganisation(t.db);
    const s = await seedDeployable(t.db, org.id);
    const user = await seedUser(t.db, org.id, "hash");
    const d = await seedDeployment(t.db, s, user.id, { status: "failed", steps: oldSteps("skipped") as never });
    await run();
    await run();
    expect((await t.db.select().from(deployment).where(eq(deployment.id, d.id)))[0]!.steps.map((x) => x.name)).toEqual(["build", "start_container", "health_check", "switch_traffic"]);
  });
});
