import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { StoredStep } from "@onenomad/schema/entities/deployment";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { seedOrganisation, seedUser, withTestDb } from "../../test/db.ts";
import { seedDeployable, seedDeployment } from "../../test/deploy-seed.ts";
import { deployment, environment } from "../db/schema.ts";
import { applyRetention } from "./retention.ts";

// Retention per environment (task 2.9): a preview keeps its own last images, production's count does not touch it, and an image that
// goes takes the deployment's encrypted variables with it (they are only there to roll back to).
const t = withTestDb();
beforeEach(() => t.reset());

const wentLive = (): StoredStep[] => (["build", "start_container", "health_check", "switch_traffic"] as const).map((name) => ({ name, status: "succeeded" as const, startedAt: null, finishedAt: null }));

async function setup() {
  const org = await seedOrganisation(t.db);
  const user = await seedUser(t.db, org.id, "x", { isOwner: true });
  const s = await seedDeployable(t.db, org.id);
  const [preview] = await t.db.insert(environment).values({ id: newId(idPrefixes.environment), organisationId: org.id, appId: s.app.id, kind: "preview", branch: "feature/a" }).returning();
  const removed: string[] = [];
  const run = (environmentId: string, keep = 2) => applyRetention(t.db, { environmentId }, { keep, removeImage: async (i) => void removed.push(i) });
  const row = (over: Parameters<typeof seedDeployment>[3]) => seedDeployment(t.db, s, user.id, { steps: wentLive(), envSnapshot: "v1:secret", envHash: "h", ...over });
  const snapshotOf = async (id: string) => (await t.db.select({ s: deployment.envSnapshot, image: deployment.image }).from(deployment).where(eq(deployment.id, id)))[0]!;
  return { s, preview: preview!, removed, run, row, snapshotOf };
}

describe("retention counts each environment on its own", () => {
  it("a preview keeps its last N images and production's older ones go without touching it", async () => {
    const x = await setup();
    const prod = [];
    for (let i = 0; i < 4; i++) prod.push(await x.row({ status: i === 3 ? "live" : "superseded", image: `img-prod-${i}`, index: i }));
    const prev = [];
    for (let i = 0; i < 3; i++) prev.push(await x.row({ status: i === 2 ? "live" : "superseded", image: `img-prev-${i}`, environmentId: x.preview.id, index: 10 + i }));

    const r = await x.run(x.s.env.id);
    expect(r.removedImages).toEqual(["img-prod-0"]); // live + two earlier are kept
    expect(x.removed).toEqual(["img-prod-0"]);
    expect((await x.snapshotOf(prev[0]!.id)).image).toBe("img-prev-0"); // production's sweep did not look at the preview

    expect((await x.run(x.preview.id)).removedImages).toEqual([]); // the preview has live + two earlier: all kept
    await t.db.update(deployment).set({ status: "superseded" }).where(eq(deployment.id, prev[2]!.id));
    prev.push(await x.row({ status: "live", image: "img-prev-3", environmentId: x.preview.id, index: 20 }));
    expect((await x.run(x.preview.id)).removedImages).toEqual(["img-prev-0"]);
    expect((await x.snapshotOf(prod[3]!.id)).image).toBe("img-prod-3");
  });

  it("clears the deployment's variables snapshot when its image goes, and only then", async () => {
    const x = await setup();
    const oldest = await x.row({ status: "superseded", image: "img-0", environmentId: x.preview.id, index: 1 });
    const mid = await x.row({ status: "superseded", image: "img-1", environmentId: x.preview.id, index: 2 });
    const newer = await x.row({ status: "superseded", image: "img-2", environmentId: x.preview.id, index: 3 });
    const live = await x.row({ status: "live", image: "img-3", environmentId: x.preview.id, index: 4 });
    await x.run(x.preview.id);
    expect(await x.snapshotOf(oldest.id)).toEqual({ s: null, image: null });
    for (const kept of [mid, newer, live]) expect((await x.snapshotOf(kept.id)).s).toBe("v1:secret");
    // the hash stays: it says whether the variables changed since, and holds nothing secret
    expect((await t.db.select({ h: deployment.envHash }).from(deployment).where(eq(deployment.id, oldest.id)))[0]!.h).toBe("h");
  });

  it("a failed deployment's image goes at once, with its snapshot", async () => {
    const x = await setup();
    const failed = await x.row({ status: "failed", image: "img-bad", environmentId: x.preview.id, steps: [], index: 1 });
    await x.run(x.preview.id);
    expect(await x.snapshotOf(failed.id)).toEqual({ s: null, image: null });
  });
});
