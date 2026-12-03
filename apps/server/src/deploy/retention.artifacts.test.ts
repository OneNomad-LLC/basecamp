import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { StoredStep } from "@nomad-deploy/schema/entities/deployment";
import { seedOrganisation, seedUser, withTestDb } from "../../test/db.ts";
import { seedDeployable, seedDeployment, seedUploadRow } from "../../test/deploy-seed.ts";
import { uploadPath } from "../build/upload.ts";
import { deployment, sourceUpload } from "../db/schema.ts";
import { appendLog, closeLog, logExpired, readLogs } from "../logs/store.ts";
import { applyRetention, planArtifacts } from "./retention.ts";

const t = withTestDb();
const dirs: string[] = [];
afterAll(async () => { for (const d of dirs) await rm(d, { recursive: true, force: true }); });
beforeEach(() => t.reset());

const wentLive = (): StoredStep[] => [
  { name: "build", status: "succeeded", startedAt: null, finishedAt: null },
  { name: "start_container", status: "succeeded", startedAt: null, finishedAt: null },
  { name: "health_check", status: "succeeded", startedAt: null, finishedAt: null },
  { name: "switch_traffic", status: "succeeded", startedAt: null, finishedAt: null },
];

describe("planArtifacts (B13)", () => {
  const row = (id: string, status: string, n: number, wasLive = false) => ({
    id, status, steps: wasLive ? wentLive() : [], createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, n)), finishedAt: new Date(Date.UTC(2026, 0, 1, 0, 1, n)), sourceUploadId: null,
  });

  it("keeps the live one, the ten that can be rolled back to, and the ten newest that never went live; drops the rest; never touches work in progress", () => {
    const rows = [
      row("live", "live", 100),
      row("building", "building", 101),
      ...Array.from({ length: 12 }, (_, i) => row(`old${i}`, "superseded", i, true)),
      ...Array.from({ length: 13 }, (_, i) => row(`bad${i}`, "failed", 20 + i)),
    ];
    const gone = planArtifacts(rows).map((r) => r.id).sort();
    expect(gone).toEqual(["bad0", "bad1", "bad2", "old0", "old1"].sort());
  });
});

describe("retention removes the log and source of deployments it lets go (B13)", () => {
  async function setup() {
    const org = await seedOrganisation(t.db);
    const user = await seedUser(t.db, org.id, "x", { isOwner: true });
    const s = await seedDeployable(t.db, org.id);
    const dataDir = await mkdtemp(join(tmpdir(), "nd-retart-"));
    dirs.push(dataDir);
    await mkdir(join(dataDir, "uploads"), { recursive: true });
    return { s, user, dataDir };
  }
  /** A deployment with a log and an uploaded archive on disk. */
  async function withFiles(x: Awaited<ReturnType<typeof setup>>, over: Parameters<typeof seedDeployment>[3]) {
    const up = await seedUploadRow(t.db, x.s);
    await writeFile(uploadPath(x.dataDir, up.id), "archive");
    const d = await seedDeployment(t.db, x.s, x.user.id, { sourceUploadId: up.id, ...over });
    await appendLog({ dataDir: x.dataDir, deploymentId: d.id }, { stream: "system", step: "build", text: "hello" });
    await closeLog({ dataDir: x.dataDir, deploymentId: d.id });
    return { d, upload: up.id };
  }

  it("removes the oldest failures' logs and archives, keeps the recent ones, the live one and what is queued; the rows stay", async () => {
    const x = await setup();
    const failed = [];
    for (let i = 0; i < 12; i++) failed.push(await withFiles(x, { status: "failed", index: i, failure: null }));
    const live = await withFiles(x, { status: "live", index: 50, steps: wentLive() });
    // Still queued, and it will unpack the archive of the oldest failed deployment again.
    await seedDeployment(t.db, x.s, x.user.id, { status: "queued", index: 51, sourceUploadId: failed[0]!.upload });

    await applyRetention(t.db, { environmentId: x.s.env.id }, { dataDir: x.dataDir });

    const log = (id: string) => ({ dataDir: x.dataDir, deploymentId: id });
    // failed[0] and failed[1] are the two beyond the newest ten. The queued deployment keeps failed[0]'s archive.
    expect(await logExpired(log(failed[0]!.d.id))).toBe(true);
    expect(await readLogs(log(failed[0]!.d.id))).toEqual([]);
    expect(existsSync(uploadPath(x.dataDir, failed[0]!.upload))).toBe(true);
    expect(await logExpired(log(failed[1]!.d.id))).toBe(true);
    expect(existsSync(uploadPath(x.dataDir, failed[1]!.upload))).toBe(false);
    expect(await t.db.select().from(sourceUpload).where(eq(sourceUpload.id, failed[1]!.upload))).toHaveLength(0);
    for (const f of failed.slice(2)) {
      expect(await logExpired(log(f.d.id))).toBe(false);
      expect((await readLogs(log(f.d.id))).length).toBe(1);
      expect(existsSync(uploadPath(x.dataDir, f.upload))).toBe(true);
    }
    expect(await logExpired(log(live.d.id))).toBe(false);
    expect(existsSync(uploadPath(x.dataDir, live.upload))).toBe(true);
    expect((await t.db.select().from(deployment).where(eq(deployment.id, failed[1]!.d.id)))[0]).toMatchObject({ status: "failed", sourceUploadId: null });
  });

  it("keeps an archive that a deployment it keeps shares (a redeploy of an old source)", async () => {
    const x = await setup();
    const failed = [];
    for (let i = 0; i < 12; i++) failed.push(await withFiles(x, { status: "failed", index: i, failure: null }));
    // The oldest failure is beyond the kept ten, but the live deployment was built from its archive.
    await seedDeployment(t.db, x.s, x.user.id, { status: "live", index: 50, steps: wentLive(), sourceUploadId: failed[0]!.upload });
    await applyRetention(t.db, { environmentId: x.s.env.id }, { dataDir: x.dataDir });
    expect(await logExpired({ dataDir: x.dataDir, deploymentId: failed[0]!.d.id })).toBe(true);
    expect(existsSync(uploadPath(x.dataDir, failed[0]!.upload))).toBe(true);
    expect(existsSync(uploadPath(x.dataDir, failed[1]!.upload))).toBe(false);
  });

  it("running it again changes nothing", async () => {
    const x = await setup();
    for (let i = 0; i < 12; i++) await withFiles(x, { status: "failed", index: i });
    await applyRetention(t.db, { environmentId: x.s.env.id }, { dataDir: x.dataDir });
    const once = (await t.db.select({ id: sourceUpload.id }).from(sourceUpload)).length;
    await applyRetention(t.db, { environmentId: x.s.env.id }, { dataDir: x.dataDir });
    expect((await t.db.select({ id: sourceUpload.id }).from(sourceUpload)).length).toBe(once);
  });
});
