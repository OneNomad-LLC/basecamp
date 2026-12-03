import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { DeploymentStatus } from "@nomad-deploy/schema/entities/deployment";
import { logLineSchema } from "@nomad-deploy/schema/routes/logs";
import { routes } from "@nomad-deploy/schema/routes/registry";
import { openLogFollowers } from "../src/api/logs.ts";
import { deployment, projectMember } from "../src/db/schema.ts";
import { appendLog, closeLog, expireLog, type LogTarget } from "../src/logs/store.ts";
import { withTestApp, type Credentials } from "./app.ts";
import { seedDeployable, seedDeployment } from "./deploy-seed.ts";
import { readEvents } from "./sse.ts";

const t = withTestApp({ config: { sseHeartbeatMs: 200 } });
beforeEach(() => t.reset());
let listening: string | undefined;
const baseUrl = async () => (listening ??= await t.listen()); // Fastify can only listen once

const targetOf = (id: string): LogTarget => ({ dataDir: t.deps.config.dataDir, deploymentId: id });
const add = (id: string, text: string, stream: "stdout" | "stderr" | "system" = "stdout") => appendLog(targetOf(id), { stream, step: "build", text });
const read = (as: Credentials, id: string, query: { tail?: number; since?: string } = {}) =>
  t.call(routes.deploymentsLogs, { as, params: { deployment: id as never }, query: query as never });
const until = async (fn: () => boolean, what: string, ms = 5000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

async function setup(status: DeploymentStatus = "building") {
  const owner = await t.signedInOwner();
  const s = await seedDeployable(t.db, owner.organisationId);
  const row = await seedDeployment(t.db, s, owner.userId, { status });
  const tok = await t.tokenFor(owner, { scopes: ["logs:read"] });
  return { owner, s, row, tok };
}
const setStatus = (id: string, status: DeploymentStatus) => t.db.update(deployment).set({ status }).where(eq(deployment.id, id));

describe("read logs", () => {
  it("returns the stored lines in the API shape, with tail and since", async () => {
    const { owner, row } = await setup();
    await add(row.id, "one");
    await new Promise((r) => setTimeout(r, 15));
    const mid = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 15));
    await add(row.id, "two", "stderr");
    await add(row.id, "three", "system");
    const all = (await read(owner, row.id)).json().lines;
    expect(all.map((l: { line: string; stream: string }) => [l.stream, l.line])).toEqual([["stdout", "one"], ["stderr", "two"], ["system", "three"]]);
    for (const l of all) expect(logLineSchema.safeParse(l).success).toBe(true);
    expect(all.map((l: { step: string }) => l.step)).toEqual(["build", "build", "build"]); // each line says which step wrote it
    expect((await read(owner, row.id, { tail: 1 })).json().lines.map((l: { line: string }) => l.line)).toEqual(["three"]);
    expect((await read(owner, row.id, { since: mid })).json().lines.map((l: { line: string }) => l.line)).toEqual(["two", "three"]);
  });

  it("B13: says plainly that retention removed the log, on both the read and the stream, and keeps answering for the deployment itself", async () => {
    const { owner, row } = await setup("failed");
    await add(row.id, "one");
    await expireLog(targetOf(row.id));
    for (const route of [routes.deploymentsLogs, routes.deploymentsLogsStream]) {
      const res = await t.call(route, { as: owner, params: { deployment: row.id as never } });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ code: "not_found", detail: { reason: "log_removed" }, message: expect.stringMatching(/removed/) });
      expect(res.json().hint).toContain("nd deployments get");
    }
    const dep = await t.call(routes.deploymentsGet, { as: owner, params: { deployment: row.id as never } });
    expect(dep.statusCode).toBe(200);
  });

  it("returns no lines for a deployment that has not logged yet", async () => {
    const { owner, row } = await setup("queued");
    expect((await read(owner, row.id)).json()).toEqual({ lines: [] });
  });

  it("returns lines already masked by the store", async () => {
    const { owner, row } = await setup();
    await appendLog(targetOf(row.id), { stream: "stdout", step: "build", text: "token is hunter2hunter2 ok" }, { secrets: ["hunter2hunter2"] });
    expect((await read(owner, row.id)).json().lines[0].line).toBe("token is *** ok");
  });

  it("lets a viewer and a logs:read token read, and refuses the rest", async () => {
    const { owner, s, row, tok } = await setup();
    await add(row.id, "x");
    expect((await read(tok, row.id)).statusCode).toBe(200);
    const deployOnly = await t.tokenFor(owner, { scopes: ["deploy"] });
    const noScope = await read(deployOnly, row.id);
    expect(noScope.statusCode).toBe(403);
    expect(noScope.json().code).toBe("missing_scope");
    const viewer = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    expect((await read(viewer, row.id)).statusCode).toBe(404); // not a member
    await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId: s.project.id, userId: viewer.userId, role: "viewer" });
    expect((await read(viewer, row.id)).statusCode).toBe(200);
    const elsewhere = await seedDeployable(t.db, owner.organisationId, { projectSlug: "elsewhere", appSlug: "x" });
    const limited = await t.tokenFor(owner, { scopes: ["logs:read"], projectIds: [elsewhere.project.id] });
    expect((await read(limited, row.id)).statusCode).toBe(403);
    const stranger = await t.signedInOwner();
    expect((await read(stranger, row.id)).statusCode).toBe(404);
  });
});

describe("stream deployment logs", () => {
  const open = async (tok: Credentials, id: string, query = "") => {
    const base = await baseUrl();
    const ctl = new AbortController();
    const res = await fetch(`${base}/v1/deployments/${id}/logs/stream${query}`, { headers: tok.headers, signal: ctl.signal });
    return { res, ctl };
  };
  const isLogOrEnd = (e: string) => e === "log" || e === "end";
  const reasonOf = (events: { event: string; data: unknown }[]) => events.filter((e) => e.event === "end").map((e) => e.data);

  it.each([
    ["live", "finished"], ["superseded", "finished"], ["failed", "failed"], ["cancelled", "cancelled"],
  ] as const)("a client that connects after a %s deployment gets the stored lines, then end (%s) at once", async (status, reason) => {
    const { row, tok } = await setup(status);
    await add(row.id, "first");
    await add(row.id, "second", "system");
    // The log was never closed (a failed build does not close it): the stream must still end.
    const { res } = await open(tok, row.id);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const started = Date.now();
    const events = await readEvents(res);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(events.map((e) => e.event).filter(isLogOrEnd)).toEqual(["log", "log", "end"]);
    const lines = events.filter((e) => e.event === "log");
    expect(lines.map((e) => (e.data as { line: string }).line)).toEqual(["first", "second"]);
    for (const e of lines) expect(logLineSchema.safeParse(e.data).success).toBe(true);
    expect(reasonOf(events)).toEqual([{ reason }]);
    expect(openLogFollowers()).toBe(0);
  });

  it("follows a running deployment live and ends with the reason when it finishes", async () => {
    const { row, tok } = await setup("building");
    await add(row.id, "stored");
    const { res } = await open(tok, row.id);
    const pending = readEvents(res);
    await add(row.id, "live one");
    await new Promise((r) => setTimeout(r, 100));
    await add(row.id, "live two", "stderr");
    await setStatus(row.id, "failed");
    await add(row.id, "reason line", "system");
    await closeLog(targetOf(row.id));
    const events = await pending;
    expect(events.filter((e) => e.event === "log").map((e) => (e.data as { line: string }).line)).toEqual(["stored", "live one", "live two", "reason line"]);
    expect(events.at(-1)).toEqual({ event: "end", data: { reason: "failed" } });
  });

  it("sends step and status changes on the stream, a snapshot on connect and each change after", async () => {
    const { row, tok } = await setup("building");
    const { res } = await open(tok, row.id);
    const pending = readEvents(res);
    await new Promise((r) => setTimeout(r, 150));
    const at = "2026-01-01T00:00:05.000Z";
    const steps = row.steps.map((s, i) => (i === 0 ? { ...s, status: "succeeded" as const, startedAt: at, finishedAt: at } : s));
    await t.db.update(deployment).set({ steps }).where(eq(deployment.id, row.id));
    await new Promise((r) => setTimeout(r, 600));
    await t.db.update(deployment).set({ status: "failed", finishedAt: new Date(at) }).where(eq(deployment.id, row.id));
    const events = await pending;
    const changes = events.filter((e) => e.event === "step" || e.event === "status").map((e) => [e.event, (e.data as { name?: string; status: string }).name ?? null, (e.data as { status: string }).status]);
    expect(changes).toEqual([
      ["status", null, "building"],
      ["step", "build", "pending"], ["step", "start_container", "pending"], ["step", "health_check", "pending"], ["step", "switch_traffic", "pending"],
      ["step", "build", "succeeded"],
      ["status", null, "failed"],
    ]);
    expect(events.find((e) => e.event === "status" && (e.data as { status: string }).status === "failed")?.data).toEqual({ status: "failed", finishedAt: at });
    expect(events.at(-1)).toEqual({ event: "end", data: { reason: "failed" } });
  });

  it("ends a finished deployment whose job never closed the log (a failed build)", async () => {
    const { row, tok } = await setup("building");
    const { res } = await open(tok, row.id);
    const pending = readEvents(res);
    await add(row.id, "building");
    await setStatus(row.id, "failed");
    const events = await pending;
    expect(events.map((e) => e.event).filter(isLogOrEnd)).toEqual(["log", "end"]);
    expect(events.at(-1)?.data).toEqual({ reason: "failed" });
    expect(openLogFollowers()).toBe(0);
  });

  it("honours `since`", async () => {
    const { row, tok } = await setup("live");
    await add(row.id, "old");
    await new Promise((r) => setTimeout(r, 20));
    const since = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 20));
    await add(row.id, "new");
    const { res } = await open(tok, row.id, `?since=${encodeURIComponent(since)}`);
    const events = await readEvents(res);
    expect(events.filter((e) => e.event === "log").map((e) => (e.data as { line: string }).line)).toEqual(["new"]);
  });

  it("stops following when the client disconnects, and leaves no follower behind", async () => {
    const { row, tok } = await setup("building");
    await add(row.id, "hello");
    const before = openLogFollowers();
    const { res, ctl } = await open(tok, row.id);
    const first = await readEvents(res, (e) => e.event === "log");
    expect(first.filter((e) => e.event === "log")).toHaveLength(1);
    expect(openLogFollowers()).toBe(before + 1);
    ctl.abort();
    await until(() => openLogFollowers() === before, "the follower to stop");
    // Writing more, and finishing, afterwards must not throw or revive anything.
    await add(row.id, "after");
    await setStatus(row.id, "failed");
    await closeLog(targetOf(row.id));
    await new Promise((r) => setTimeout(r, 100));
    expect(openLogFollowers()).toBe(before);
  });

  it("refuses before streaming: not found, missing scope, wrong project", async () => {
    const { owner, row, tok } = await setup("building");
    const stranger = await t.signedInOwner();
    const base = await baseUrl();
    const status = async (c: Credentials, id = row.id) => (await fetch(`${base}/v1/deployments/${id}/logs/stream`, { headers: c.headers })).status;
    expect(await status(stranger)).toBe(404);
    expect(await status(await t.tokenFor(owner, { scopes: ["deploy"] }))).toBe(403);
    const elsewhere = await seedDeployable(t.db, owner.organisationId, { projectSlug: "elsewhere", appSlug: "x" });
    expect(await status(await t.tokenFor(owner, { scopes: ["logs:read"], projectIds: [elsewhere.project.id] }))).toBe(403);
    expect(await status(tok)).toBe(200);
  });
});

describe("runtime logs", () => {
  it("answers conflict, with a hint, when nothing is running", async () => {
    const { owner, s } = await setup("failed");
    const res = await t.call(routes.appsLogs, { as: owner, params: { project: s.project.slug, app: s.app.slug }, query: {} });
    expect(res.statusCode).toBe(409);
    expect(res.json().hint).toContain("--deployment");
    const base = await baseUrl();
    const stream = await fetch(`${base}/v1/projects/${s.project.slug}/apps/${s.app.slug}/logs/stream`, { headers: owner.headers });
    expect(stream.status).toBe(409);
  });

  it("checks permissions", async () => {
    const { owner, s } = await setup("live");
    const stranger = await t.signedInOwner();
    const call = (as: Credentials) => t.call(routes.appsLogs, { as, params: { project: s.project.slug, app: s.app.slug }, query: {} });
    expect((await call(stranger)).statusCode).toBe(404);
    expect((await call(await t.tokenFor(owner, { scopes: ["deploy"] }))).json().code).toBe("missing_scope");
  });
});
