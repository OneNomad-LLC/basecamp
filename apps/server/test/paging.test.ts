import { sql } from "drizzle-orm";
import { beforeEach, expect, it } from "vitest";
import { routes } from "@nomad-deploy/schema/routes/registry";
import { project } from "../src/db/schema.ts";
import { withTestApp } from "./app.ts";

// A5: a list cursor carries milliseconds, and the database default used to store microseconds.
const t = withTestApp();
beforeEach(() => t.reset());

it("pages through rows created inside one millisecond with the database's own timestamp, skipping none", async () => {
  const owner = await t.signedInOwner();
  const ids = ["prj_aaaaaaaaaaaaaaaaaaaaaaaaaa", "prj_bbbbbbbbbbbbbbbbbbbbbbbbbb", "prj_cccccccccccccccccccccccccc"];
  // One statement, so all three get the same now(). Retried until now() has a sub-millisecond part, which is what a
  // millisecond cursor cannot express (it is so for nearly every call; the retry only removes a one-in-a-thousand fluke).
  for (let attempt = 0; ; attempt++) {
    await t.db.delete(project);
    await t.db.execute(sql`insert into project (id, organisation_id, name, slug) values
      (${ids[0]}, ${owner.organisationId}, 'a', 'a'), (${ids[1]}, ${owner.organisationId}, 'b', 'b'), (${ids[2]}, ${owner.organisationId}, 'c', 'c')`);
    const { rows } = await t.db.execute<{ sub: number }>(sql`select (extract(microseconds from created_at)::bigint % 1000)::int as sub from project limit 1`);
    if (attempt >= 3 || rows[0]!.sub !== 0) break;
  }
  const seen: string[] = [];
  let cursor: string | undefined;
  for (let pageNo = 0; pageNo < 5; pageNo++) {
    const res = await t.call(routes.projectsList, { as: owner, query: { limit: 1, ...(cursor ? { cursor } : {}) } });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { items: Array<{ id: string }>; nextCursor: string | null };
    seen.push(...body.items.map((i) => i.id));
    if (!body.nextCursor) break;
    cursor = body.nextCursor;
  }
  expect([...seen].sort()).toEqual([...ids].sort());
});
