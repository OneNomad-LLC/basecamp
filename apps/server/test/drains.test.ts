import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { drainCreatedSchema, drainListSchema, drainSchema, drainTestSchema } from "@onenomad/schema/entities/drain";
import { dryRunPlanSchema } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import type { ProjectRole } from "@onenomad/schema/entities/project-role";
import { auditEvent, deployment, logDrain, notificationSetting, projectMember } from "../src/db/schema.ts";
import { encrypt } from "../src/crypto.ts";
import { sign, SIGNATURE_HEADER } from "../src/drains/format.ts";
import { DrainManager } from "../src/drains/manager.ts";
import { startRuntimeTail } from "../src/drains/runtime-tail.ts";
import { appendLog, setLogSink } from "../src/logs/store.ts";
import { cert } from "./tls-fixture.ts";
import { seedDeployable, seedDeployment } from "./deploy-seed.ts";
import { withTestApp, type Credentials } from "./app.ts";
import { seedProject } from "./db.ts";
import { deadPort, DRAIN_HOST, lookupLocal, startHttpsReceiver, startSyslogTls } from "./drain-receivers.ts";

// Log drains (task 10.8): the routes, and delivery to a local HTTPS receiver and a local TLS syslog receiver from each source (build lines through the log
// store, request lines through the metrics hand-off, runtime lines through the runtime follower). The clock is ours, so a retry's wait is a number we add.
const t = withTestApp();
beforeEach(() => t.reset());

const closers: (() => Promise<void>)[] = [];
afterEach(async () => { setLogSink(null); delete t.deps.drains; await Promise.all(closers.splice(0).map((c) => c())); });
const https = async (...a: Parameters<typeof startHttpsReceiver>) => { const r = await startHttpsReceiver(...a); closers.push(r.close); return r; };
const syslog = async () => { const r = await startSyslogTls(); closers.push(r.close); return r; };

let now = new Date("2026-12-04T10:00:00.000Z");
beforeEach(() => { now = new Date("2026-12-04T10:00:00.000Z"); });
const settle = () => new Promise((r) => setTimeout(r, 60));
/** Moves the clock on and runs the delivery pass. */
const pass = async (ms = 5000) => { now = new Date(now.getTime() + ms); await t.deps.drains!.tick(); };

async function seed(over: Partial<ConstructorParameters<typeof DrainManager>[0]> = {}) {
  const owner = await t.signedInOwner();
  await t.db.insert(notificationSetting).values({ organisationId: owner.organisationId, allowPrivateWebhookTargets: true });
  const s = await seedDeployable(t.db, owner.organisationId, { projectSlug: "shop", appSlug: "web" });
  const dep = await seedDeployment(t.db, s, owner.userId, { status: "live", startedAt: now });
  const manager = new DrainManager({ db: t.db, key: t.deps.key, clock: () => now, lookup: lookupLocal, ca: cert, manual: true, flushMs: 1000, batchMax: 100, bufferCap: 50, timeoutMs: 1500, ...over });
  t.deps.drains = manager;
  setLogSink((id, r) => manager.ingestLog(id, r));
  const member = async (role: ProjectRole) => {
    const u = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId: s.project.id, userId: u.userId, role });
    return u;
  };
  return { owner, s, dep, manager, member };
}
type Seeded = Awaited<ReturnType<typeof seed>>;

const https1 = (url: string, over: Record<string, unknown> = {}) => ({ name: "main", destination: { kind: "https", url, format: "ndjson", headers: { "X-Team": "ops" } }, ...over });
async function addDrain(as: Credentials, body: Record<string, unknown>) {
  const res = await t.call(routes.drainsCreate, { as, body: body as never });
  expect(res.statusCode, res.body).toBe(201);
  return drainCreatedSchema.parse(res.json());
}
const request = (at: Date, over: Record<string, unknown> = {}) => ({ at: at.getTime(), host: "web.example.test", method: "GET", path: "/api/users/42", status: 200, durationMs: 3.2, bytes: 100, ...over });
const logTarget = (x: Seeded) => ({ dataDir: t.deps.config.dataDir, deploymentId: x.dep.id });

describe("delivery", () => {
  it("sends build, runtime and request lines to an HTTPS receiver, signed, and to a syslog server over TLS", async () => {
    const x = await seed();
    const rec = await https();
    const sys = await syslog();
    const d = await addDrain(x.owner, https1(rec.url));
    await addDrain(x.owner, { name: "syslog", destination: { kind: "syslog", host: DRAIN_HOST, port: sys.port } });
    expect(d.signingSecret).toMatch(/^ds_[0-9a-f]{64}$/);

    const at = now.toISOString(); // the clock moves on with each pass
    await appendLog(logTarget(x), { stream: "stdout", step: "build", text: "npm install done", timestamp: now });
    x.manager.ingestLog(x.dep.id, { timestamp: now.toISOString(), stream: "stderr", step: "runtime", text: "boom" });
    x.manager.ingestRequest(x.dep.id, request(now) as never);
    await settle();
    await pass();

    expect(rec.hits).toHaveLength(1);
    const hit = rec.hits[0]!;
    expect(hit.path).toBe("/ingest/secrettokenvalue");
    expect(hit.headers["x-team"]).toBe("ops");
    expect(hit.headers["content-type"]).toBe("application/x-ndjson");
    expect(hit.headers[SIGNATURE_HEADER.toLowerCase()]).toBe(sign(hit.body, d.signingSecret!));
    expect(rec.lines()).toEqual([
      { timestamp: at, source: "build", project: "shop", app: "web", environment: "production", deploymentId: x.dep.id, stream: "stdout", message: "npm install done" },
      { timestamp: at, source: "runtime", project: "shop", app: "web", environment: "production", deploymentId: x.dep.id, stream: "stderr", message: "boom" },
      { timestamp: at, source: "request", project: "shop", app: "web", environment: "production", deploymentId: x.dep.id, host: "web.example.test", method: "GET", path: "/api/users/42", status: 200, durationMs: 3.2, bytes: 100 },
    ]);
    await vi.waitFor(() => expect(sys.messages).toHaveLength(3), { timeout: 3000 }); // the TLS write lands a moment after the batch is acknowledged
    expect(sys.messages[0]).toMatch(new RegExp(`^<14>1 ${at} basecamp web - build \\[basecamp@32473 project="shop" app="web" environment="production" deployment="${x.dep.id}"\\] npm install done$`));
    expect(sys.messages[1]).toMatch(/^<11>1 .* web - runtime \[.*\] boom$/);
    expect(sys.messages[2]).toMatch(/^<14>1 .* web - request \[.*\] GET \/api\/users\/42 200$/);

    const list = drainListSchema.parse((await t.call(routes.drainsList, { as: x.owner })).json());
    expect(list.items.map((i) => [i.name, i.status.sentLines, i.status.droppedLines, i.status.lastError])).toEqual([["main", 3, 0, null], ["syslog", 3, 0, null]]);
    expect(list.items[0]!.status.lastSuccessAt).not.toBeNull();
  });

  it("carries only the projects, sources and environments a drain is set for", async () => {
    const x = await seed();
    const other = await seedDeployable(t.db, x.owner.organisationId, { projectSlug: "blog", appSlug: "site" });
    const otherDep = await seedDeployment(t.db, other, x.owner.userId, { status: "live" });
    const requests = await https();
    const previews = await https();
    await addDrain(x.owner, https1(requests.url, { name: "requests-shop", projects: ["shop"], sources: ["request"] }));
    await addDrain(x.owner, https1(previews.url, { name: "previews", environments: ["preview"] }));
    for (const id of [x.dep.id, otherDep.id]) {
      await appendLog({ dataDir: t.deps.config.dataDir, deploymentId: id }, { stream: "stdout", step: "build", text: `build of ${id}` });
      x.manager.ingestRequest(id, request(now) as never);
    }
    await settle();
    await pass();
    expect(requests.lines().map((l) => [l.source, l.project])).toEqual([["request", "shop"]]);
    expect(previews.hits).toHaveLength(0);
  });

  it("masks a secret variable's value in a running app's output before it leaves", async () => {
    const x = await seed();
    await t.db.update(deployment).set({ envSnapshot: encrypt(JSON.stringify([{ key: "API_KEY", value: "sk_live_supersecret", secret: true }]), t.deps.key) }).where(eq(deployment.id, x.dep.id));
    const rec = await https();
    await addDrain(x.owner, https1(rec.url));
    x.manager.ingestLog(x.dep.id, { timestamp: now.toISOString(), stream: "stdout", step: "runtime", text: "calling with sk_live_supersecret now" });
    await settle();
    await pass();
    expect(rec.lines()[0]!.message).toBe("calling with *** now");
    expect(rec.hits[0]!.body).not.toContain("supersecret");
  });

  it("sends none of a deployment's lines when its variables cannot be read (they could not be masked), and says so once", async () => {
    const warn = vi.fn();
    const x = await seed({ log: { warn, error: vi.fn() } });
    // A snapshot sealed with another key: the install key was replaced.
    await t.db.update(deployment).set({ envSnapshot: encrypt(JSON.stringify([{ key: "API_KEY", value: "sk_live_supersecret", secret: true }]), Buffer.alloc(32, 7)) }).where(eq(deployment.id, x.dep.id));
    const rec = await https();
    await addDrain(x.owner, https1(rec.url));
    for (let i = 0; i < 3; i++) {
      x.manager.ingestLog(x.dep.id, { timestamp: now.toISOString(), stream: "stdout", step: "runtime", text: "calling with sk_live_supersecret now" });
      await settle();
    }
    x.manager.ingestRequest(x.dep.id, request(now) as never);
    await settle();
    await pass();
    expect(rec.hits).toHaveLength(0);
    const said = warn.mock.calls.filter(([, msg]) => String(msg).includes("variables could not be read"));
    expect(said).toHaveLength(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("supersecret");
  });

  it("tries a failed batch again after a wait that grows, keeps its lines, and shows the error", async () => {
    const x = await seed();
    const rec = await https([500, 500, 200]);
    await addDrain(x.owner, https1(rec.url));
    x.manager.ingestLog(x.dep.id, { timestamp: now.toISOString(), stream: "stdout", step: "runtime", text: "keep me" });
    await settle();
    await pass();
    expect(rec.hits).toHaveLength(1);
    expect(x.manager.statusOf((await t.db.select().from(logDrain))[0]!.id)).toMatchObject({ lastError: "The receiver answered 500.", sentLines: 0 });
    await pass(1000); // inside the 2 second wait
    expect(rec.hits).toHaveLength(1);
    await pass(1500); // the second try fails, and waits 4 seconds
    expect(rec.hits).toHaveLength(2);
    await pass(3000);
    expect(rec.hits).toHaveLength(2);
    await pass(1500);
    expect(rec.hits).toHaveLength(3);
    expect(rec.lines().map((l) => l.message)).toEqual(["keep me", "keep me", "keep me"]);
    expect(x.manager.statusOf((await t.db.select().from(logDrain))[0]!.id)).toMatchObject({ lastError: null, sentLines: 1, droppedLines: 0 });
  });

  it("drops a batch the receiver refuses for its content, and counts it", async () => {
    const x = await seed();
    const rec = await https([400]);
    await addDrain(x.owner, https1(rec.url));
    for (const m of ["a", "b"]) x.manager.ingestLog(x.dep.id, { timestamp: now.toISOString(), stream: "stdout", step: "runtime", text: m });
    await settle();
    await pass();
    await pass();
    expect(rec.hits).toHaveLength(1);
    expect(x.manager.statusOf((await t.db.select().from(logDrain))[0]!.id)).toMatchObject({ lastError: "The receiver answered 400.", droppedLines: 2 });
  });

  it("writes the drain's status to its row", async () => {
    const x = await seed({ persistMs: 0 });
    const rec = await https();
    await addDrain(x.owner, https1(rec.url));
    x.manager.ingestLog(x.dep.id, { timestamp: now.toISOString(), stream: "stdout", step: "runtime", text: "one" });
    await settle();
    await pass();
    const [row] = await t.db.select().from(logDrain);
    expect(row).toMatchObject({ sentLines: 1, droppedLines: 0, lastError: null });
    expect(row!.lastSuccessAt).not.toBeNull();
  });
});

describe("a receiver that is dead or slow", () => {
  it("never slows the log store: a flood to a dead address costs a buffer's worth of memory and a dropped count", async () => {
    const x = await seed();
    const port = await deadPort();
    await addDrain(x.owner, https1(`https://${DRAIN_HOST}:${port}/in`));
    const started = Date.now();
    for (let i = 0; i < 300; i++) await appendLog(logTarget(x), { stream: "stdout", step: "build", text: `line ${i}` });
    const took = Date.now() - started;
    await settle();
    await pass();
    const id = (await t.db.select().from(logDrain))[0]!.id;
    // 300 lines in, 50 kept (the oldest 250 dropped); the failed batch went back, so nothing more is lost.
    expect(x.manager.statusOf(id)).toMatchObject({ droppedLines: 250, sentLines: 0 });
    expect(x.manager.statusOf(id)!.lastError).toMatch(/Could not reach the receiver/);
    expect(took).toBeLessThan(5000);
  });

  it("does not hold up appends while a delivery is waiting on a receiver that never answers", async () => {
    const x = await seed();
    const hang = await https([200], { hang: true });
    await addDrain(x.owner, https1(hang.url));
    x.manager.ingestLog(x.dep.id, { timestamp: now.toISOString(), stream: "stdout", step: "runtime", text: "first" });
    await settle();
    now = new Date(now.getTime() + 5000);
    const stuck = x.manager.tick(); // waits for the answer that never comes
    const before = Date.now();
    await appendLog(logTarget(x), { stream: "stdout", step: "build", text: "while stuck" });
    x.manager.ingestRequest(x.dep.id, request(now) as never);
    expect(Date.now() - before).toBeLessThan(500);
    await stuck; // ends at the 1.5 second timeout
    expect(x.manager.statusOf((await t.db.select().from(logDrain))[0]!.id)!.lastError).toBe("The receiver did not answer in time.");
  });

  it("keeps sending after a drain is changed while a batch is on its way", async () => {
    const x = await seed({ timeoutMs: 300 });
    const hang = await https([200], { hang: true });
    await addDrain(x.owner, https1(hang.url));
    x.manager.ingestLog(x.dep.id, { timestamp: now.toISOString(), stream: "stdout", step: "runtime", text: "first" });
    await settle();
    now = new Date(now.getTime() + 5000);
    const stuck = x.manager.tick(); // waits for the answer that never comes
    await settle();
    await x.manager.reload(); // what every change to any drain does
    await stuck;
    await pass(60_000); // the line went back to the buffer: it is sent again
    expect(hang.hits).toHaveLength(2);
  });
});

describe("the runtime follower", () => {
  it("follows the live deployments' containers only while a drain wants runtime lines, and hands each line on", async () => {
    const x = await seed();
    const rec = await https();
    const followed: string[] = [];
    let emit: (e: { timestamp: string; stream: "stdout"; step: "runtime"; text: string }) => void = () => undefined;
    const follow = ((name: string, onEntry: typeof emit) => { followed.push(name); emit = onEntry; return new Promise<void>(() => undefined); }) as never;
    const tail = startRuntimeTail({ db: t.db, drains: x.manager, clock: () => now, follow, manual: true });
    await tail.tick();
    expect(followed).toEqual([]); // no drain, nothing followed
    await addDrain(x.owner, https1(rec.url, { sources: ["runtime"] }));
    await tail.tick();
    expect(followed).toEqual([`nd-${x.dep.id}`]);
    emit({ timestamp: now.toISOString(), stream: "stdout", step: "runtime", text: "listening on 3000" });
    await settle();
    await pass();
    expect(rec.lines().map((l) => [l.source, l.message])).toEqual([["runtime", "listening on 3000"]]);
    await tail.stop();
  });
});

describe("the routes", () => {
  it("shows no address, header value or key after the drain is made, and keeps them encrypted", async () => {
    const x = await seed();
    const created = await addDrain(x.owner, https1("https://logs.example.test/in/abcdef123456", { destination: { kind: "https", url: "https://logs.example.test/in/abcdef123456", headers: { Authorization: "Bearer tok-very-secret" } } }));
    await addDrain(x.owner, { name: "dd", destination: { kind: "datadog", site: "datadoghq.eu", apiKey: "dd-key-very-secret" } });
    const listed = (await t.call(routes.drainsList, { as: x.owner })).body;
    for (const secret of ["abcdef123456", "tok-very-secret", "dd-key-very-secret", created.signingSecret!]) expect(listed).not.toContain(secret);
    const drains = drainListSchema.parse(JSON.parse(listed)).items;
    expect(drains[0]!.destination).toMatchObject({ url: "https://logs.example.test/…3456", headerNames: ["Authorization"], format: "ndjson" });
    expect(drains[1]!.destination).toMatchObject({ site: "datadoghq.eu" });
    for (const row of await t.db.select().from(logDrain)) {
      expect(`${row.config}${row.signingSecret ?? ""}`).not.toMatch(/abcdef123456|tok-very-secret|dd-key-very-secret|ds_[0-9a-f]{8}/);
    }
    const audit = JSON.stringify(await t.db.select().from(auditEvent));
    expect(audit).toContain("drain.create");
    expect(audit).not.toMatch(/abcdef123456|tok-very-secret|dd-key-very-secret/);
  });

  it("refuses a private address unless the owner allowed it, a second drain with a name taken, and a dry run changes nothing", async () => {
    const owner = await t.signedInOwner();
    const priv = await t.call(routes.drainsCreate, { as: owner, body: { name: "lan", destination: { kind: "syslog", host: "127.0.0.1" } } });
    expect(priv.statusCode, priv.body).toBe(400);
    expect(priv.body).toContain("private network");
    await t.db.insert(notificationSetting).values({ organisationId: owner.organisationId, allowPrivateWebhookTargets: true });
    const dry = await t.call(routes.drainsCreate, { as: owner, query: { dryRun: true }, body: { name: "lan", destination: { kind: "syslog", host: "127.0.0.1" } } });
    expect(dry.statusCode).toBe(200);
    expect(dryRunPlanSchema.parse(dry.json()).wouldDo[0]!.action).toBe("add log drain");
    expect(await t.db.select().from(logDrain)).toHaveLength(0);
    await addDrain(owner, { name: "lan", destination: { kind: "syslog", host: "127.0.0.1" } });
    const again = await t.call(routes.drainsCreate, { as: owner, body: { name: "lan", destination: { kind: "syslog", host: "127.0.0.2" } } });
    expect(again.statusCode).toBe(409);
  });

  it("lets the owner and an admin manage drains, an admin only for the projects they administer", async () => {
    const x = await seed();
    const admin = await x.member("admin");
    const dev = await x.member("developer");
    const stranger = await t.signedIn({ organisationId: x.owner.organisationId, isOwner: false });
    const rec = await https();
    // Nobody but the owner and an admin of something.
    for (const who of [dev, stranger]) {
      expect((await t.call(routes.drainsList, { as: who })).statusCode).toBe(403);
      expect((await t.call(routes.drainsCreate, { as: who, body: https1(rec.url, { projects: ["shop"] }) as never })).statusCode).toBe(403);
    }
    // An admin names projects they administer, never every project.
    expect((await t.call(routes.drainsCreate, { as: admin, body: https1(rec.url) as never })).statusCode).toBe(403);
    const blog = await seedProject(t.db, x.owner.organisationId);
    expect((await t.call(routes.drainsCreate, { as: admin, body: https1(rec.url, { projects: [blog.slug] }) as never })).statusCode).toBe(403);
    const mine = await addDrain(admin, https1(rec.url, { name: "mine", projects: ["shop"] }));
    const everything = await addDrain(x.owner, https1(rec.url, { name: "everything" }));
    // The admin sees and changes only their own; the owner sees both.
    expect(drainListSchema.parse((await t.call(routes.drainsList, { as: admin })).json()).items.map((d) => d.name)).toEqual(["mine"]);
    expect(drainListSchema.parse((await t.call(routes.drainsList, { as: x.owner })).json()).items.map((d) => d.name)).toEqual(["mine", "everything"]);
    expect((await t.call(routes.drainsUpdate, { as: admin, params: { drain: everything.id }, body: { enabled: false } })).statusCode).toBe(404);
    expect((await t.call(routes.drainsDelete, { as: admin, params: { drain: everything.id } })).statusCode).toBe(404);
    const changed = await t.call(routes.drainsUpdate, { as: admin, params: { drain: "mine" }, body: { name: "mine2", sources: ["build"], enabled: false } });
    expect(drainSchema.parse(changed.json())).toMatchObject({ id: mine.id, name: "mine2", sources: ["build"], enabled: false, projects: [{ slug: "shop" }] });
    expect((await t.call(routes.drainsUpdate, { as: admin, params: { drain: "mine2" }, body: { projects: [] } })).statusCode).toBe(403);
    expect((await t.call(routes.drainsDelete, { as: admin, params: { drain: "mine2" } })).statusCode).toBe(200);
    expect(await t.db.select().from(logDrain).where(and(eq(logDrain.id, mine.id)))).toHaveLength(0);
  });

  it("sends one sample line on test, and says why it did not arrive", async () => {
    const x = await seed();
    const rec = await https();
    const good = await addDrain(x.owner, https1(rec.url));
    const port = await deadPort();
    const bad = await addDrain(x.owner, https1(`https://${DRAIN_HOST}:${port}/in`, { name: "dead" }));
    const ok = drainTestSchema.parse((await t.call(routes.drainsTest, { as: x.owner, params: { drain: good.id } })).json());
    expect(ok).toEqual({ ok: true, error: null, note: null }); // HTTPS is verified: no note
    expect(rec.lines()).toHaveLength(1);
    expect(rec.lines()[0]).toMatchObject({ source: "runtime", message: expect.stringContaining("test line") });
    const no = drainTestSchema.parse((await t.call(routes.drainsTest, { as: x.owner, params: { drain: bad.id } })).json());
    expect(no.ok).toBe(false);
    expect(no.error).toMatch(/Could not reach the receiver/);
    expect(no.error).not.toContain(String(port));
  });

  it("refuses a drain that turns into an HTTPS one, keeps the signing secret when an HTTPS drain gets a new address", async () => {
    const x = await seed();
    const rec = await https();
    const a = await addDrain(x.owner, https1(rec.url));
    const sys = await addDrain(x.owner, { name: "sys", destination: { kind: "syslog", host: DRAIN_HOST, port: 6514 } });
    const into = await t.call(routes.drainsUpdate, { as: x.owner, params: { drain: sys.id }, body: { destination: { kind: "https", url: rec.url } } });
    expect(into.statusCode).toBe(400);
    const moved = await t.call(routes.drainsUpdate, { as: x.owner, params: { drain: a.id }, body: { destination: { kind: "https", url: `${rec.url}2`, format: "json" } } });
    expect(moved.statusCode, moved.body).toBe(200);
    x.manager.ingestLog(x.dep.id, { timestamp: now.toISOString(), stream: "stdout", step: "runtime", text: "after" });
    await settle();
    await pass();
    const hit = rec.hits.at(-1)!;
    expect(hit.path).toBe("/ingest/secrettokenvalue2");
    expect(hit.headers[SIGNATURE_HEADER.toLowerCase()]).toBe(sign(hit.body, a.signingSecret!));
    expect(JSON.parse(hit.body)).toHaveLength(1);
  });
});
