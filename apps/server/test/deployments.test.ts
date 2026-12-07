import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deploymentSchema, type DeploymentStatus } from "@onenomad/schema/entities/deployment";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { dryRunPlanSchema } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import { uploadPath } from "../src/build/upload.ts";
import { diagnose } from "../src/deploy/diagnose.ts";
import { auditEvent, deployment, environment, job, projectMember, server as serverTable, token, user as userTable } from "../src/db/schema.ts";
import { appendLog } from "../src/logs/store.ts";
import { withTestApp, type Credentials } from "./app.ts";
import { seedDeployable, seedDeployment, seedUploadRow, type Deployable } from "./deploy-seed.ts";

const queue = vi.hoisted(() => ({ down: false }));
vi.mock("../src/build/build.job.ts", async (original) => {
  const m = await original<typeof import("../src/build/build.job.ts")>();
  return { ...m, enqueueBuild: (...a: Parameters<typeof m.enqueueBuild>) => { if (queue.down) throw new Error("the queue is down"); return m.enqueueBuild(...a); } };
});

const t = withTestApp();
beforeEach(async () => { queue.down = false; await t.reset(); });

const create = (as: Credentials, s: Deployable, body: { uploadId?: `upl_${string}`; fromDeploymentId?: string; environment?: string }, query: { dryRun?: true } = {}) =>
  t.call(routes.deploymentsCreate, { as, params: { project: s.project.slug, app: s.app.slug }, body: body as never, query });
const get = (as: Credentials, id: string) => t.call(routes.deploymentsGet, { as, params: { deployment: id as never } });
const cancel = (as: Credentials, id: string, query: { dryRun?: true } = {}) => t.call(routes.deploymentsCancel, { as, params: { deployment: id as never }, query });
const list = (as: Credentials, s: Deployable, query: Record<string, string | number> = {}) =>
  t.call(routes.deploymentsList, { as, params: { project: s.project.slug, app: s.app.slug }, query: query as never });
const emailOf = async (userId: string) => (await t.db.select({ email: userTable.email }).from(userTable).where(eq(userTable.id, userId)))[0]!.email;
const valid = (body: unknown) => { const r = deploymentSchema.safeParse(body); expect(r.error?.issues).toBeUndefined(); };

async function setup() {
  const owner = await t.signedInOwner();
  const s = await seedDeployable(t.db, owner.organisationId);
  return { owner, s };
}

describe("create", () => {
  it("answers 202 with a queued deployment, and enqueues the build and audits in the same go", async () => {
    const { owner, s } = await setup();
    const up = await seedUploadRow(t.db, s);
    const res = await create(owner, s, { uploadId: up.id });
    expect(res.statusCode).toBe(202);
    const body = res.json();
    valid(body);
    expect(body).toMatchObject({
      status: "queued", image: null, failure: null, startedAt: null, finishedAt: null, ref: up.id, appId: s.app.id, environmentId: s.env.id, environmentKind: "production",
      createdBy: { type: "user", userId: owner.userId, label: await emailOf(owner.userId) },
    });
    expect(body.steps.map((x: { name: string; status: string }) => [x.name, x.status])).toEqual([
      ["build", "pending"], ["start_container", "pending"], ["health_check", "pending"], ["switch_traffic", "pending"],
    ]);
    const jobs = await t.db.select().from(job);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ type: "build", status: "queued", concurrencyGroup: "build", payload: { deploymentId: body.id } });
    const [row] = await t.db.select().from(deployment);
    expect(row).toMatchObject({ id: body.id, sourceUploadId: up.id, actorType: "user", actorTokenId: null });
    const [audit] = await t.db.select().from(auditEvent);
    expect(audit).toMatchObject({ action: "deployment.create", targetType: "deployment", targetId: body.id, projectId: s.project.id });
  });

  describe("redeploy from an earlier deployment's source", () => {
    const keepFile = async (uploadId: string) => {
      await mkdir(join(t.deps.config.dataDir, "uploads"), { recursive: true });
      await writeFile(uploadPath(t.deps.config.dataDir, uploadId), "archive");
    };

    it("builds the kept source again as a new deployment, and audits where it came from", async () => {
      const { owner, s } = await setup();
      const up = await seedUploadRow(t.db, s);
      await keepFile(up.id);
      const earlier = await seedDeployment(t.db, s, owner.userId, { status: "live", index: 0, sourceUploadId: up.id, ref: up.id });
      const res = await create(owner, s, { fromDeploymentId: earlier.id });
      expect(res.statusCode).toBe(202);
      valid(res.json());
      expect(res.json()).toMatchObject({ status: "queued", ref: up.id });
      const [row] = await t.db.select().from(deployment).where(eq(deployment.id, res.json().id));
      expect(row).toMatchObject({ sourceUploadId: up.id });
      expect(await t.db.select().from(job)).toHaveLength(1);
      const [audit] = await t.db.select().from(auditEvent).where(eq(auditEvent.targetId, res.json().id));
      expect(audit!.detail).toMatchObject({ uploadId: up.id, fromDeploymentId: earlier.id });
      const plan = await create(owner, s, { fromDeploymentId: earlier.id }, { dryRun: true });
      expect(plan.statusCode).toBe(200);
      expect(dryRunPlanSchema.parse(plan.json()).summary).toContain(earlier.id);
      expect(await t.db.select().from(deployment)).toHaveLength(2); // the dry run added nothing
    });

    it("refuses with source_removed when retention took the source (the row, or the file)", async () => {
      const { owner, s } = await setup();
      const noRow = await seedDeployment(t.db, s, owner.userId, { status: "superseded", index: 0, sourceUploadId: null });
      const up = await seedUploadRow(t.db, s); // a row, but no archive on disk
      const noFile = await seedDeployment(t.db, s, owner.userId, { status: "superseded", index: 1, sourceUploadId: up.id });
      for (const gone of [noRow, noFile]) {
        const res = await create(owner, s, { fromDeploymentId: gone.id });
        expect(res.statusCode).toBe(409);
        expect(res.json()).toMatchObject({ code: "conflict", detail: { reason: "source_removed", deploymentId: gone.id } });
        expect(res.json().hint).toContain("deploy --prod");
      }
      expect(await t.db.select().from(job)).toHaveLength(0);
      expect(await t.db.select().from(deployment)).toHaveLength(2);
    });

    it("refuses another app's deployment as not found, and a body with both or neither id as invalid", async () => {
      const { owner, s } = await setup();
      const other = await seedDeployable(t.db, owner.organisationId, { projectSlug: "other", appSlug: "other" });
      const up = await seedUploadRow(t.db, other);
      await keepFile(up.id);
      const theirs = await seedDeployment(t.db, other, owner.userId, { status: "live", index: 0, sourceUploadId: up.id });
      expect((await create(owner, s, { fromDeploymentId: theirs.id })).statusCode).toBe(404);
      const mine = await seedUploadRow(t.db, s);
      for (const body of [{}, { uploadId: mine.id, fromDeploymentId: theirs.id }]) {
        const res = await create(owner, s, body);
        expect(res.statusCode).toBe(400);
        expect(res.json().detail.reason).toBe("invalid_request");
      }
    });
  });

  it("records a token as the creator", async () => {
    const { owner, s } = await setup();
    const up = await seedUploadRow(t.db, s);
    const tok = await t.tokenFor(owner, { scopes: ["deploy"], name: "ci-deployer" });
    const res = await create(tok, s, { uploadId: up.id });
    expect(res.statusCode).toBe(202);
    expect(res.json().createdBy).toEqual({ type: "token", tokenId: tok.tokenId, userId: owner.userId, label: "ci-deployer" });
    // The list and the single read name the actor the same way.
    expect((await list(owner, s)).json().items[0].createdBy.label).toBe("ci-deployer");
    expect((await get(owner, res.json().id)).json().createdBy.label).toBe("ci-deployer");
    valid(res.json());
  });

  it("leaves no deployment, no audit row and no job when the enqueue fails", async () => {
    const { owner, s } = await setup();
    const up = await seedUploadRow(t.db, s);
    queue.down = true;
    const res = await create(owner, s, { uploadId: up.id });
    expect(res.statusCode).toBe(500);
    expect(await t.db.select().from(deployment)).toEqual([]);
    expect(await t.db.select().from(job)).toEqual([]);
    expect(await t.db.select().from(auditEvent)).toEqual([]);
  });

  it("refuses an upload of another app, and one that does not exist, as not found", async () => {
    const { owner, s } = await setup();
    const other = await seedDeployable(t.db, owner.organisationId, { projectSlug: "other", appSlug: "other" });
    const foreign = await seedUploadRow(t.db, other);
    const res = await create(owner, s, { uploadId: foreign.id });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: "not_found", message: "That upload does not exist for this app." });
    const gone = await create(owner, s, { uploadId: newId(idPrefixes.sourceUpload) });
    expect(gone.statusCode).toBe(404);
    expect(await t.db.select().from(deployment)).toEqual([]);
  });

  it("refuses an `environment` (only production exists, so a deploy does not name one) instead of deploying to production", async () => {
    const { owner, s } = await setup();
    const up = await seedUploadRow(t.db, s);
    const res = await create(owner, s, { uploadId: up.id, environment: "preview" });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("validation_failed");
    expect(JSON.stringify(res.json().detail)).toContain("environment");
    expect(await t.db.select().from(deployment)).toEqual([]);
  });

  it("allows a second create while another is building: both are queued, builds run one after the other", async () => {
    const { owner, s } = await setup();
    const up = await seedUploadRow(t.db, s);
    await seedDeployment(t.db, s, owner.userId, { status: "building" });
    const a = await create(owner, s, { uploadId: up.id });
    const b = await create(owner, s, { uploadId: up.id });
    expect([a.statusCode, b.statusCode]).toEqual([202, 202]);
    expect([a.json().status, b.json().status]).toEqual(["queued", "queued"]);
    expect(await t.db.select().from(job)).toHaveLength(2);
    const plan = await create(owner, s, { uploadId: up.id }, { dryRun: true });
    expect(plan.json().warnings[0]).toMatch(/waits for it/);
  });

  it("a dry run says what would be built and where it would go live, and writes nothing", async () => {
    const { owner, s } = await setup();
    const up = await seedUploadRow(t.db, s);
    const res = await create(owner, s, { uploadId: up.id }, { dryRun: true });
    expect(res.statusCode).toBe(200);
    expect(dryRunPlanSchema.safeParse(res.json()).success).toBe(true);
    expect(res.json().summary).toContain(up.id);
    expect(res.json().summary).toContain("web-proj.203-0-113-10.sslip.io");
    expect(await t.db.select().from(deployment)).toEqual([]);
    expect(await t.db.select().from(job)).toEqual([]);
    expect(await t.db.select().from(auditEvent)).toEqual([]);
  });

  it("checks permissions after the lookup", async () => {
    const { owner, s } = await setup();
    const up = await seedUploadRow(t.db, s);
    const viewer = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    expect((await create(viewer, s, { uploadId: up.id })).statusCode).toBe(404); // not a member
    await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId: s.project.id, userId: viewer.userId, role: "viewer" });
    const forbidden = await create(viewer, s, { uploadId: up.id });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json().code).toBe("forbidden");
    const noScope = await t.tokenFor(owner, { scopes: ["logs:read"] });
    const missing = await create(noScope, s, { uploadId: up.id });
    expect(missing.statusCode).toBe(403);
    expect(missing.json().code).toBe("missing_scope");
    const elsewhere = await seedDeployable(t.db, owner.organisationId, { projectSlug: "elsewhere", appSlug: "x" });
    const limited = await t.tokenFor(owner, { projectIds: [elsewhere.project.id] });
    const refused = await create(limited, s, { uploadId: up.id });
    expect(refused.statusCode).toBe(403);
    const stranger = await t.signedInOwner();
    expect((await create(stranger, s, { uploadId: up.id })).statusCode).toBe(404);
    expect(await t.db.select().from(deployment)).toEqual([]);
  });
});

describe("get", () => {
  const facts = (id: string) => ({
    step: "health_check", deploymentId: id, appSlug: "web", port: 3000, memoryLimitMb: 512, liveDeploymentId: null,
    lastLines: ["Server listening on port 4000"], check: { port: 3000, path: "/", saw: "refused", waitedSeconds: 60 },
    container: { exited: false, exitCode: null, oomKilled: false },
  } as const);
  const sameDiagnosis = (id: string) => diagnose(facts(id));

  it("returns a valid deployment in every state it walks through", async () => {
    const { owner, s } = await setup();
    const row = await seedDeployment(t.db, s, owner.userId, { status: "queued" });
    const at = new Date().toISOString();
    const seen: [DeploymentStatus, unknown][] = [];
    const step = async (status: DeploymentStatus, set: Partial<typeof deployment.$inferInsert>) => {
      await t.db.update(deployment).set({ status, ...set }).where(eq(deployment.id, row.id));
      const res = await get(owner, row.id);
      expect(res.statusCode).toBe(200);
      valid(res.json());
      expect(res.json().status).toBe(status);
      seen.push([status, res.json().failure]);
    };
    await step("queued", {});
    await step("building", { startedAt: new Date(), steps: [{ name: "build", status: "running", startedAt: at, finishedAt: null }, ...row.steps.slice(1)] });
    await step("starting", { image: `nomad/${s.app.id}:${row.id}` });
    await step("checking", {});
    await step("live", { finishedAt: new Date() });
    await step("superseded", {});
    await step("failed", { failure: sameDiagnosis(row.id), finishedAt: new Date() });
    await step("cancelled", { failure: diagnose({ ...facts(row.id), cancelled: true }) });
    expect(seen.map(([st]) => st)).toEqual(["queued", "building", "starting", "checking", "live", "superseded", "failed", "cancelled"]);
  });

  it("returns the failure of a failed deployment: step, reason, last lines, next action (and the extra diagnosis fields)", async () => {
    const { owner, s } = await setup();
    const row = await seedDeployment(t.db, s, owner.userId, { status: "failed", finishedAt: new Date(), image: "nomad/x:y" });
    await t.db.update(deployment).set({ failure: sameDiagnosis(row.id) }).where(eq(deployment.id, row.id));
    const res = await get(owner, row.id);
    valid(res.json());
    const { failure } = res.json();
    expect(failure).toMatchObject({ step: "health_check", lastLines: ["Server listening on port 4000"] });
    expect(failure.reason).toBeTruthy();
    expect(failure.nextAction).toBeTruthy();
    expect(failure).toMatchObject({ kind: "wrong_port", servingDeploymentId: null });
    expect(failure.command).toContain("web");
  });

  it("still returns a failure stored before kind, command and servingDeploymentId existed, with their defaults", async () => {
    const { owner, s } = await setup();
    const row = await seedDeployment(t.db, s, owner.userId, { status: "failed", finishedAt: new Date() });
    const old: Record<string, unknown> = { ...sameDiagnosis(row.id) };
    for (const key of ["kind", "command", "servingDeploymentId"]) delete old[key];
    await t.db.update(deployment).set({ failure: old as never }).where(eq(deployment.id, row.id));
    const res = await get(owner, row.id);
    expect(res.statusCode).toBe(200);
    valid(res.json());
    expect(res.json().failure).toMatchObject({ step: "health_check", kind: "unrecognised", command: null, servingDeploymentId: null });
  });

  it("is not found for another organisation, and for a non-member; forbidden shapes follow the role", async () => {
    const { owner, s } = await setup();
    const row = await seedDeployment(t.db, s, owner.userId, { status: "live" });
    const stranger = await t.signedInOwner();
    expect((await get(stranger, row.id)).statusCode).toBe(404);
    const member = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    expect((await get(member, row.id)).statusCode).toBe(404);
    await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId: s.project.id, userId: member.userId, role: "viewer" });
    expect((await get(member, row.id)).statusCode).toBe(200);
    const elsewhere = await seedDeployable(t.db, owner.organisationId, { projectSlug: "elsewhere", appSlug: "x" });
    const limited = await t.tokenFor(owner, { projectIds: [elsewhere.project.id] });
    expect((await get(limited, row.id)).statusCode).toBe(403);
    expect((await t.call(routes.deploymentsGet, { as: owner, params: { deployment: newId(idPrefixes.deployment) as never } })).statusCode).toBe(404);
  });
});

describe("list", () => {
  it("filters by kind of environment: production only, or previews only", async () => {
    const { owner, s } = await setup();
    const [preview] = await t.db.insert(environment).values({ id: newId(idPrefixes.environment), organisationId: s.app.organisationId, appId: s.app.id, kind: "preview", branch: "feature" }).returning();
    const prod = await seedDeployment(t.db, s, owner.userId, { status: "live", index: 0 });
    const prev = await seedDeployment(t.db, s, owner.userId, { status: "failed", index: 1, environmentId: preview!.id });
    const ids = async (q: Record<string, string>) => (await list(owner, s, q)).json<{ items: { id: string }[] }>().items.map((d) => d.id);
    expect(await ids({})).toEqual([prev.id, prod.id]);
    expect(await ids({ environment: "production" })).toEqual([prod.id]);
    expect(await ids({ environment: "preview" })).toEqual([prev.id]);
    expect(await ids({ environment: "preview", status: "live" })).toEqual([]);
  });

  it("pages newest first, filters by status and stays inside the app and the organisation", async () => {
    const { owner, s } = await setup();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await seedDeployment(t.db, s, owner.userId, { status: i % 2 ? "failed" : "superseded", index: i })).id);
    const other = await seedDeployable(t.db, owner.organisationId, { projectSlug: "p2", appSlug: "w2" });
    await seedDeployment(t.db, other, owner.userId, { status: "live" });

    const first = (await list(owner, s, { limit: 2 })).json();
    expect(first.items.map((d: { id: string }) => d.id)).toEqual([ids[4], ids[3]]);
    expect(first.nextCursor).toBeTruthy();
    const second = (await list(owner, s, { limit: 2, cursor: first.nextCursor })).json();
    expect(second.items.map((d: { id: string }) => d.id)).toEqual([ids[2], ids[1]]);
    const third = (await list(owner, s, { limit: 2, cursor: second.nextCursor })).json();
    expect(third.items.map((d: { id: string }) => d.id)).toEqual([ids[0]]);
    expect(third.nextCursor).toBeNull();
    for (const d of first.items) valid(d);

    const failed = (await list(owner, s, { status: "failed" })).json();
    expect(failed.items.map((d: { id: string }) => d.id)).toEqual([ids[3], ids[1]]);

    const stranger = await t.signedInOwner();
    expect((await list(stranger, s)).statusCode).toBe(404);
    const viewer = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId: s.project.id, userId: viewer.userId, role: "viewer" });
    expect((await list(viewer, s)).statusCode).toBe(200);
    expect((await list(owner, s, { cursor: "garbage" })).statusCode).toBe(400);
  });
});

describe("cancel", () => {
  it.each(["queued", "building", "starting", "checking"] as const)("cancels a %s deployment: status, steps, diagnosis, audit, log closed, job stopped", async (status) => {
    const { owner, s } = await setup();
    const up = await seedUploadRow(t.db, s);
    // A real one for queued (so the job is really queued); a seeded row plus a running-looking job for the others.
    const row = status === "queued"
      ? (await t.db.select().from(deployment).where(eq(deployment.id, (await create(owner, s, { uploadId: up.id })).json().id)))[0]!
      : await seedDeployment(t.db, s, owner.userId, {
        status, startedAt: new Date(), image: status === "building" ? null : "nomad/x:y",
        steps: [
          { name: "build", status: status === "building" ? "running" : "succeeded", startedAt: new Date().toISOString(), finishedAt: null },
          { name: "start_container", status: status === "checking" ? "succeeded" : status === "starting" ? "running" : "pending", startedAt: null, finishedAt: null },
          { name: "health_check", status: status === "checking" ? "running" : "pending", startedAt: null, finishedAt: null },
          { name: "switch_traffic", status: "pending", startedAt: null, finishedAt: null },
        ],
      });
    if (status !== "queued") {
      await t.db.insert(job).values({ id: `job_${status}`.padEnd(30, "0"), organisationId: owner.organisationId, type: status === "building" ? "build" : "deploy", payload: { deploymentId: row.id }, status: "queued" });
    }
    const res = await cancel(owner, row.id);
    expect(res.statusCode).toBe(200);
    valid(res.json());
    expect(res.json()).toMatchObject({ status: "cancelled", finishedAt: expect.any(String) });
    expect(res.json().failure.kind).toBe("cancelled");
    expect(res.json().failure.reason).toContain("cancelled");
    expect(res.json().steps.every((x: { status: string }) => x.status !== "pending" && x.status !== "running")).toBe(true);
    const jobs = await t.db.select().from(job);
    expect(jobs.every((j) => j.status === "failed" && j.lastError === "cancelled")).toBe(true);
    const audits = (await t.db.select().from(auditEvent)).filter((a) => a.action === "deployment.cancel");
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ targetId: row.id, detail: expect.objectContaining({ from: status }) });
    expect(existsSync(join(t.deps.config.dataDir, "logs", `${row.id}.closed`))).toBe(true);
  });

  it.each(["live", "failed", "cancelled", "superseded"] as const)("answers conflict for a %s deployment and says what state it is in", async (status) => {
    const { owner, s } = await setup();
    const row = await seedDeployment(t.db, s, owner.userId, { status });
    const res = await cancel(owner, row.id);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: "conflict", detail: { status } });
    expect(res.json().message).toContain(status);
    expect((await cancel(owner, row.id, { dryRun: true })).statusCode).toBe(409);
    expect((await t.db.select().from(deployment).where(eq(deployment.id, row.id)))[0]!.status).toBe(status);
  });

  it("a dry run changes nothing, and a second cancel is a conflict", async () => {
    const { owner, s } = await setup();
    const row = await seedDeployment(t.db, s, owner.userId, { status: "building" });
    const plan = await cancel(owner, row.id, { dryRun: true });
    expect(plan.statusCode).toBe(200);
    expect(dryRunPlanSchema.safeParse(plan.json()).success).toBe(true);
    expect((await t.db.select().from(deployment))[0]!.status).toBe("building");
    expect(await t.db.select().from(auditEvent)).toEqual([]);
    expect((await cancel(owner, row.id)).statusCode).toBe(200);
    expect((await cancel(owner, row.id)).statusCode).toBe(409);
  });

  it("does not let the log keep a reader waiting after a cancel", async () => {
    const { owner, s } = await setup();
    const row = await seedDeployment(t.db, s, owner.userId, { status: "building" });
    await appendLog({ dataDir: t.deps.config.dataDir, deploymentId: row.id }, { stream: "stdout", step: "build", text: "Step 1/3" });
    await cancel(owner, row.id);
    const lines = (await t.call(routes.deploymentsLogs, { as: owner, params: { deployment: row.id as never }, query: {} })).json().lines;
    expect(lines.map((l: { line: string }) => l.line)).toEqual(["Step 1/3", "Deployment cancelled. The version that was serving, if any, still is."]);
  });

  it("checks permissions after the lookup", async () => {
    const { owner, s } = await setup();
    const row = await seedDeployment(t.db, s, owner.userId, { status: "building" });
    const stranger = await t.signedInOwner();
    expect((await cancel(stranger, row.id)).statusCode).toBe(404);
    const viewer = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId: s.project.id, userId: viewer.userId, role: "viewer" });
    expect((await cancel(viewer, row.id)).json().code).toBe("forbidden");
    const noScope = await t.tokenFor(owner, { scopes: ["logs:read"] });
    expect((await cancel(noScope, row.id)).json().code).toBe("missing_scope");
    const elsewhere = await seedDeployable(t.db, owner.organisationId, { projectSlug: "elsewhere", appSlug: "x" });
    const limited = await t.tokenFor(owner, { projectIds: [elsewhere.project.id] });
    expect((await cancel(limited, row.id)).statusCode).toBe(403);
    expect((await t.db.select().from(deployment))[0]!.status).toBe("building");
  });
});

describe("a creator who no longer exists", () => {
  it("still returns the deployment, with null ids on createdBy", async () => {
    const { owner, s } = await setup();
    const gone = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    const byUser = await seedDeployment(t.db, s, gone.userId, { status: "live", index: 0 });
    const byToken = await t.tokenFor(gone);
    const [tok] = await t.db.select().from(token).where(eq(token.userId, gone.userId));
    const viaToken = await seedDeployment(t.db, s, gone.userId, { status: "superseded", index: 1, actorType: "token", actorTokenId: tok!.id });
    expect(byToken).toBeTruthy();
    expect((await get(owner, byUser.id)).json().createdBy).toEqual({ type: "user", userId: gone.userId, label: await emailOf(gone.userId) });

    await t.db.delete(userTable).where(eq(userTable.id, gone.userId));
    for (const [row, createdBy] of [[byUser, { type: "user", userId: null, label: null }], [viaToken, { type: "token", tokenId: null, userId: null, label: null }]] as const) {
      const res = await get(owner, row.id);
      expect(res.statusCode).toBe(200);
      valid(res.json());
      expect(res.json().createdBy).toEqual(createdBy);
    }
    expect((await list(owner, s)).statusCode).toBe(200);
  });
});

describe("rolledBackFrom", () => {
  it("names the deployment whose image a rollback reuses (from its snapshot), and is null for a built one, in get and list", async () => {
    const { owner, s } = await setup();
    const built = await seedDeployment(t.db, s, owner.userId, { status: "superseded", index: 0 });
    const rolled = await seedDeployment(t.db, s, owner.userId, { status: "live", index: 1 });
    await t.db.update(deployment).set({ configSnapshot: { port: 3000, rollback: { toDeploymentId: built.id, fromDeploymentId: null } } }).where(eq(deployment.id, rolled.id));
    expect((await get(owner, rolled.id)).json().rolledBackFrom).toBe(built.id);
    expect((await get(owner, built.id)).json().rolledBackFrom).toBeNull();
    const page = (await list(owner, s)).json().items as { id: string; rolledBackFrom: string | null }[];
    expect(page.map((d) => [d.id, d.rolledBackFrom])).toEqual([[rolled.id, built.id], [built.id, null]]);
    valid((await get(owner, rolled.id)).json());
  });
});

describe("live address", () => {
  // Server 203.0.113.10, project "proj", app "web", and the test server is served over plain http.
  const address = "http://web-proj.203-0-113-10.sslip.io";

  it("is set on a live deployment, with the scheme the server is served on, and null on every other state", async () => {
    const { owner, s } = await setup();
    const old = await seedDeployment(t.db, s, owner.userId, { status: "superseded", index: 0 });
    const live = await seedDeployment(t.db, s, owner.userId, { status: "live", index: 1 });
    const failed = await seedDeployment(t.db, s, owner.userId, { status: "failed", index: 2 });
    expect((await get(owner, live.id)).json().url).toBe(address);
    expect((await get(owner, old.id)).json().url).toBeNull();
    expect((await get(owner, failed.id)).json().url).toBeNull();
    const page = (await list(owner, s)).json().items as { id: string; url: string | null }[];
    expect(page.map((d) => [d.id, d.url])).toEqual([[failed.id, null], [live.id, address], [old.id, null]]);
  });

  it("is on the app while a deployment is live, and null when nothing is", async () => {
    const { owner, s } = await setup();
    const params = { project: s.project.slug, app: s.app.slug };
    expect((await t.call(routes.appsGet, { as: owner, params })).json().url).toBeNull();
    await seedDeployment(t.db, s, owner.userId, { status: "live" });
    expect((await t.call(routes.appsGet, { as: owner, params })).json().url).toBe(address);
    const apps = (await t.call(routes.appsList, { as: owner, params: { project: s.project.slug } })).json().items as { url: string | null }[];
    expect(apps.map((a) => a.url)).toEqual([address]);
  });

  it("is null, not an error, when the server's address cannot make one (a domain name)", async () => {
    const { owner, s } = await setup();
    await t.db.update(serverTable).set({ address: "deploy.example.com" }).where(eq(serverTable.organisationId, owner.organisationId));
    const live = await seedDeployment(t.db, s, owner.userId, { status: "live" });
    expect((await get(owner, live.id)).json().url).toBeNull();
    const params = { project: s.project.slug, app: s.app.slug };
    expect((await t.call(routes.appsGet, { as: owner, params })).json().url).toBeNull();
    expect((await list(owner, s)).statusCode).toBe(200);
  });

  it("a dry-run deploy names the same address", async () => {
    const { owner, s } = await setup();
    const up = await seedUploadRow(t.db, s);
    const plan = (await create(owner, s, { uploadId: up.id }, { dryRun: true })).json();
    expect(plan.summary).toContain(`serve it at ${address}.`);
  });
});
