import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { serverUpdateSchema } from "@onenomad/schema/entities/update";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { dryRunPlanSchema } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import { appEvent, auditEvent, notificationChannel } from "../src/db/schema.ts";
import { CHECK_EVERY_MS, startUpdateScheduler } from "../src/update/check.ts";
import { withTestApp, type Credentials } from "./app.ts";
import { seedOrganisation, seedProject } from "./db.ts";

// The server's own updates, through the API: the check against a local stand-in for GitHub's releases API, the files shared with the host's
// updater in a data folder of the test's own, and a clock the test moves.
const t = withTestApp();

// ---- GitHub's releases API
let github: Server;
let answer: () => { status: number; body: unknown };
const asked: { url: string; headers: Record<string, string | string[] | undefined> }[] = [];
const gh = (version: string, body = "", over: Record<string, unknown> = {}) => ({
  tag_name: `v${version}`, draft: false, prerelease: false, published_at: "2026-12-01T10:00:00Z", body, html_url: `https://github.com/OneNomad-LLC/basecamp/releases/tag/v${version}`, ...over,
});
const offer = (...list: unknown[]) => { answer = () => ({ status: 200, body: list }); };

beforeAll(async () => {
  github = createServer((req, res) => {
    asked.push({ url: req.url ?? "", headers: req.headers });
    const a = answer();
    res.writeHead(a.status, { "content-type": "application/json" }).end(JSON.stringify(a.body));
  });
  await new Promise<void>((done) => github.listen(0, "127.0.0.1", done));
  t.deps.config.githubApiUrl = `http://127.0.0.1:${(github.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((done) => { github.close(() => done()); }));

let now: Date;
beforeEach(async () => {
  await t.reset();
  asked.length = 0;
  offer();
  now = new Date("2026-12-07T10:00:00.000Z");
  t.deps.clock = () => now;
  t.deps.config.version = "0.2.0";
  t.deps.config.dataDir = mkdtempSync(join(tmpdir(), "nd-update-"));
});

// ---- The folder shared with the host's updater
const folder = () => join(t.deps.config.dataDir, "update");
const put = (name: string, text: string) => { mkdirSync(folder(), { recursive: true }); writeFileSync(join(folder(), name), text); };
const hasUpdater = () => put("updater", "format=1\n");
const request = () => Object.fromEntries(readFileSync(join(folder(), "request"), "utf8").trimEnd().split("\n").map((l) => l.split("=") as [string, string]));

const get = async (as: Credentials) => serverUpdateSchema.parse((await t.call(routes.serverUpdateGet, { as })).json());
const check = async (as: Credentials) => {
  const res = await t.call(routes.serverUpdateCheck, { as });
  expect(res.statusCode, res.body).toBe(200);
  return serverUpdateSchema.parse(res.json());
};
const start = (as: Credentials, body: { version?: string; acceptBreaking?: boolean } = {}) => t.call(routes.serverUpdateStart, { as, body });

describe("checking for a newer release", () => {
  it("asks GitHub's public API with nothing but the product's name and version, and offers the newer releases, newest first", async () => {
    const owner = await t.signedInOwner();
    expect(await get(owner)).toMatchObject({ version: "0.2.0", checkedAt: null, checkError: null, releases: [], breaking: false, command: null, checkAutomatically: true, updateAutomatically: false, update: { state: "none" } });

    offer(gh("0.2.1", "Fixes."), gh("0.10.0", "More."), gh("0.9.0"), gh("0.2.0"), gh("0.1.0"), gh("0.11.0-beta.1"), gh("0.12.0", "", { draft: true }));
    const u = await check(owner);
    expect(u.releases.map((r) => r.version)).toEqual(["0.10.0", "0.9.0", "0.2.1"]);
    expect(u.releases[0]).toEqual({ version: "0.10.0", publishedAt: "2026-12-01T10:00:00.000Z", notes: "More.", url: "https://github.com/OneNomad-LLC/basecamp/releases/tag/v0.10.0", prerelease: false, breaking: false });
    expect(u).toMatchObject({ checkedAt: "2026-12-07T10:00:00.000Z", checkError: null, breaking: false, canUpdate: false, command: "sudo camp-admin upgrade --version 0.10.0" });

    expect(asked).toHaveLength(1);
    expect(asked[0]!.url).toBe("/repos/OneNomad-LLC/basecamp/releases?per_page=100");
    expect(asked[0]!.headers["user-agent"]).toBe("Nomad-Basecamp/0.2.0");
    expect(asked[0]!.headers["authorization"]).toBeUndefined();
    expect(asked[0]!.headers["cookie"]).toBeUndefined();
    expect((await t.db.select().from(auditEvent).where(eq(auditEvent.action, "server.update_check"))).map((a) => a.detail)).toEqual([{ newest: "0.10.0", failed: false }]);
  });

  it("offers a server on a pre-release the pre-releases too", async () => {
    const owner = await t.signedInOwner();
    t.deps.config.version = "0.2.0-beta.9";
    offer(gh("0.2.0-beta.10"), gh("0.2.0-beta.8"), gh("0.2.0"), gh("0.3.0-rc.1"));
    expect((await check(owner)).releases.map((r) => r.version)).toEqual(["0.3.0-rc.1", "0.2.0", "0.2.0-beta.10"]);
  });

  it("reports a check that failed and keeps the releases of the last one that worked", async () => {
    const owner = await t.signedInOwner();
    offer(gh("0.2.1"));
    await check(owner);

    now = new Date("2026-12-07T11:00:00.000Z");
    answer = () => ({ status: 503, body: { message: "down" } });
    const failed = await check(owner);
    expect(failed).toMatchObject({ checkedAt: "2026-12-07T11:00:00.000Z", checkError: "GitHub answered 503." });
    expect(failed.releases.map((r) => r.version)).toEqual(["0.2.1"]);

    answer = () => ({ status: 200, body: { message: "not a list" } });
    expect((await check(owner)).checkError).toBe("GitHub's answer was not a list of releases.");
    t.deps.config.githubApiUrl = "http://127.0.0.1:1";
    try { expect((await check(owner)).checkError).toBe("GitHub could not be reached."); }
    finally { t.deps.config.githubApiUrl = `http://127.0.0.1:${(github.address() as AddressInfo).port}`; }
    expect((await get(owner)).releases.map((r) => r.version)).toEqual(["0.2.1"]);

    offer(gh("0.2.2"));
    expect(await check(owner)).toMatchObject({ checkError: null, releases: [{ version: "0.2.2" }] });
  });

  it("no longer offers the version the server now runs", async () => {
    const owner = await t.signedInOwner();
    offer(gh("0.2.1"), gh("0.3.0"));
    await check(owner);
    t.deps.config.version = "0.2.1"; // the server came back on the new version, before any new check
    expect((await get(owner)).releases.map((r) => r.version)).toEqual(["0.3.0"]);
    t.deps.config.version = "0.3.0";
    expect(await get(owner)).toMatchObject({ releases: [], command: null });
  });

  it("a dry run asks nobody", async () => {
    const owner = await t.signedInOwner();
    const res = await t.call(routes.serverUpdateCheck, { as: owner, query: { dryRun: true } });
    expect(dryRunPlanSchema.parse(res.json()).summary).toContain("GitHub");
    expect(asked).toHaveLength(0);
  });
});

describe("breaking changes", () => {
  it("marks a release with the heading or a higher major version, and the update when any release on the way is one", async () => {
    const owner = await t.signedInOwner();
    hasUpdater();
    offer(gh("0.2.1"), gh("0.3.0", "## Breaking changes\r\n\r\n- The config file moved.\r\n"), gh("0.3.1", "Fixes."), gh("1.0.0", "Stable."));
    const u = await check(owner);
    expect(u.releases.map((r) => [r.version, r.breaking])).toEqual([["1.0.0", true], ["0.3.1", false], ["0.3.0", true], ["0.2.1", false]]);
    expect(u.breaking).toBe(true);

    // The newest, and one above a breaking release, need the explicit yes; the answer names the breaking releases, whose notes are in `releases`.
    for (const [version, versions] of [[undefined, ["1.0.0", "0.3.0"]], ["0.3.1", ["0.3.0"]]] as const) {
      const refused = await start(owner, { ...(version && { version }) });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ code: "conflict", detail: { reason: "update_breaking", versions } });
      expect(refused.json().message).toContain(versions.join(", "));
    }
    expect(readdirSync(folder())).toEqual(["updater"]);

    // Below the breaking release nothing is asked.
    expect((await start(owner, { version: "0.2.1" })).statusCode).toBe(202);
    expect(request()["version"]).toBe("0.2.1");
  });

  it("starts a breaking update once it is accepted, and the audit trail says which releases were", async () => {
    const owner = await t.signedInOwner();
    hasUpdater();
    offer(gh("0.3.0", "# Breaking Changes\n- x"), gh("0.3.1"));
    await check(owner);
    const plan = dryRunPlanSchema.parse((await t.call(routes.serverUpdateStart, { as: owner, body: { acceptBreaking: true }, query: { dryRun: true } })).json());
    expect(plan.summary).toContain("from 0.2.0 to 0.3.1");
    expect(plan.warnings).toEqual(["Release 0.3.0 has breaking changes: read its notes first."]);
    expect(readdirSync(folder())).toEqual(["updater"]);

    const res = await start(owner, { acceptBreaking: true });
    expect(res.statusCode, res.body).toBe(202);
    expect(serverUpdateSchema.parse(res.json()).update).toMatchObject({ state: "requested", version: "0.3.1", requestedAt: "2026-12-07T10:00:00.000Z", notPickedUp: false });
    const [audit] = await t.db.select().from(auditEvent).where(eq(auditEvent.action, "server.update_start"));
    expect(audit).toMatchObject({ actorUserId: owner.userId, detail: { from: "0.2.0", version: "0.3.1", breaking: ["0.3.0"] } });
  });
});

describe("starting an update", () => {
  it("writes the request for the host's updater: exactly an id, the version and the time", async () => {
    const owner = await t.signedInOwner();
    hasUpdater();
    offer(gh("0.2.1"), gh("0.2.2"));
    expect((await check(owner)).canUpdate).toBe(true);
    expect((await start(owner)).statusCode).toBe(202);
    const text = readFileSync(join(folder(), "request"), "utf8");
    expect(text).toMatch(/^id=[A-Za-z0-9_-]{1,64}\nversion=0\.2\.2\nrequested_at=2026-12-07T10:00:00\.000Z\n$/);
    expect(readdirSync(folder()).sort()).toEqual(["request", "updater"]); // the temporary file was renamed, not left
  });

  it("refuses a version that is not on offer, whatever the text", async () => {
    const owner = await t.signedInOwner();
    hasUpdater();
    const none = await start(owner);
    expect(none.json()).toMatchObject({ code: "conflict", detail: { reason: "update_not_offered" }, message: "No newer release is known." });

    offer(gh("0.2.1"));
    await check(owner);
    for (const version of ["0.2.0", "0.1.0", "9.9.9", "v0.2.1", "0.2.1\nversion=9.9.9", "0.2.1 --build-from /tmp", "$(reboot)", "latest"]) {
      const res = await start(owner, { version });
      expect(res.statusCode, version).toBe(409);
      expect(res.json().detail.reason).toBe("update_not_offered");
    }
    expect((await start(owner, { version: "x".repeat(65) })).statusCode).toBe(400);
    expect(readdirSync(folder())).toEqual(["updater"]);
  });

  it("refuses a second one while the first is requested or running, and lets a request nobody picked up be made again", async () => {
    const owner = await t.signedInOwner();
    hasUpdater();
    offer(gh("0.2.1"));
    await check(owner);
    expect((await start(owner)).statusCode).toBe(202);
    const first = request();

    const again = await start(owner);
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ detail: { reason: "update_in_progress" } });

    put("status", `id=${first["id"]}\nversion=0.2.1\nstate=running\nstarted_at=2026-12-07T10:00:05Z\n`);
    expect((await start(owner)).json()).toMatchObject({ detail: { reason: "update_in_progress" }, message: "An update to 0.2.1 is already running." });
    expect(request()).toEqual(first);

    // A new request, and the updater is gone: after 10 minutes it is said so, and asking again is allowed.
    put("status", `id=${first["id"]}\nversion=0.2.1\nstate=failed\nstarted_at=2026-12-07T10:00:05Z\nfinished_at=2026-12-07T10:01:00Z\nexit_code=30\ncode=pull_failed\nmessage=The image could not be pulled.\n`);
    expect((await start(owner)).statusCode).toBe(202);
    now = new Date("2026-12-07T10:10:00.000Z");
    expect((await get(owner)).update).toMatchObject({ state: "requested", notPickedUp: false, message: null });
    expect((await start(owner)).statusCode).toBe(409);
    now = new Date("2026-12-07T10:10:00.001Z");
    const waiting = (await get(owner)).update;
    expect(waiting).toMatchObject({ state: "requested", notPickedUp: true });
    expect(waiting.message).toContain("Check that the updater is running on the server");
    const second = request();
    expect((await start(owner)).statusCode).toBe(202);
    expect(request()["id"]).not.toBe(second["id"]);
  });

  it("says to run the update on the server when the host has no updater", async () => {
    const owner = await t.signedInOwner();
    offer(gh("0.2.1"));
    expect(await check(owner)).toMatchObject({ canUpdate: false, command: "sudo camp-admin upgrade --version 0.2.1" });
    const res = await start(owner);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ detail: { reason: "update_no_updater" }, hint: "Run it on the server: `sudo camp-admin upgrade --version 0.2.1`." });
    put("updater", "format=2\n"); // an updater this server does not know how to talk to
    expect((await get(owner)).canUpdate).toBe(false);
    expect(readdirSync(folder())).toEqual(["updater"]);
  });
});

describe("how the update is going", () => {
  it("is read from the updater's status: running, succeeded, and failed with its code, message and the end of the log", async () => {
    const owner = await t.signedInOwner();
    hasUpdater();
    offer(gh("0.2.1"));
    await check(owner);
    await start(owner);
    const id = request()["id"];
    expect((await get(owner)).update).toMatchObject({ state: "requested", version: "0.2.1", startedAt: null, log: [] });

    put("log", "Pulling the image\nStopping the server\n");
    put("status", `id=${id}\nversion=0.2.1\nstate=running\nstarted_at=2026-12-07T10:00:05Z\n`);
    expect((await get(owner)).update).toEqual({
      state: "running", version: "0.2.1", requestedAt: "2026-12-07T10:00:00.000Z", startedAt: "2026-12-07T10:00:05.000Z", finishedAt: null, exitCode: null, code: null, message: null, notPickedUp: false,
      log: ["Pulling the image", "Stopping the server"],
    });

    put("status", `id=${id}\nversion=0.2.1\nstate=succeeded\nstarted_at=2026-12-07T10:00:05Z\nfinished_at=2026-12-07T10:02:00Z\nexit_code=0\nmessage=Updated to 0.2.1.\n`);
    expect((await get(owner)).update).toMatchObject({ state: "succeeded", finishedAt: "2026-12-07T10:02:00.000Z", exitCode: 0, code: null, message: "Updated to 0.2.1." });

    put("log", `${Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join("\n")}\nerror: a=b = c\n`);
    put("status", `id=${id}\nversion=0.2.1\nstate=failed\nstarted_at=2026-12-07T10:00:05Z\nfinished_at=2026-12-07T10:02:00Z\nexit_code=31\ncode=health_check_failed\nmessage=The new version did not answer (status=502); the old one is back.\n`);
    const failed = (await get(owner)).update;
    expect(failed).toMatchObject({ state: "failed", exitCode: 31, code: "health_check_failed", message: "The new version did not answer (status=502); the old one is back." });
    expect(failed.log).toHaveLength(100);
    expect(failed.log.slice(-2)).toEqual(["line 300", "error: a=b = c"]);

    // After a failure the owner may try again.
    expect((await start(owner)).statusCode).toBe(202);
  });

  it("is still requested once the updater has taken the request and not yet written its status, whatever the last update's status says", async () => {
    const owner = await t.signedInOwner();
    hasUpdater();
    offer(gh("0.2.1"));
    await check(owner);
    put("status", "id=earlier\nversion=0.2.0\nstate=succeeded\nstarted_at=2026-12-01T10:00:05Z\nfinished_at=2026-12-01T10:02:00Z\nexit_code=0\n");
    await start(owner);
    const id = request()["id"];
    renameSync(join(folder(), "request"), join(folder(), "request.taken"));
    expect((await get(owner)).update).toMatchObject({ state: "requested", version: "0.2.1" });
    expect((await start(owner)).statusCode).toBe(409);

    put("status", `id=${id}\nversion=0.2.1\nstate=running\nstarted_at=2026-12-07T10:00:05Z\n`);
    expect((await get(owner)).update).toMatchObject({ state: "running", requestedAt: "2026-12-07T10:00:00.000Z" });
    rmSync(join(folder(), "request.taken"));
    put("status", `id=${id}\nversion=0.2.1\nstate=succeeded\nstarted_at=2026-12-07T10:00:05Z\nfinished_at=2026-12-07T10:02:00Z\nexit_code=0\nmessage=The server is now version 0.2.1.\n`);
    expect((await get(owner)).update).toMatchObject({ state: "succeeded", version: "0.2.1", message: "The server is now version 0.2.1." });
  });
});

describe("the two switches", () => {
  it("are the owner's to change, one or both, and each change is in the audit trail", async () => {
    const owner = await t.signedInOwner();
    const set = (body: { checkAutomatically?: boolean; updateAutomatically?: boolean }, dryRun = false) => t.call(routes.serverUpdateSettings, { as: owner, body, ...(dryRun && { query: { dryRun: true } }) });

    const plan = dryRunPlanSchema.parse((await set({ updateAutomatically: true }, true)).json());
    expect(plan.summary).toBe("Would turn automatic updates on.");
    expect(plan.warnings).toHaveLength(1);
    expect(await get(owner)).toMatchObject({ checkAutomatically: true, updateAutomatically: false });

    expect(serverUpdateSchema.parse((await set({ updateAutomatically: true })).json())).toMatchObject({ checkAutomatically: true, updateAutomatically: true });
    expect(serverUpdateSchema.parse((await set({ checkAutomatically: false })).json())).toMatchObject({ checkAutomatically: false, updateAutomatically: true });
    expect((await set({})).statusCode).toBe(400);
    const audits = await t.db.select().from(auditEvent).where(eq(auditEvent.action, "server.update_settings"));
    expect(audits.map((a) => a.detail)).toEqual([{ updateAutomatically: true }, { checkAutomatically: false }]);
  });
});

describe("the automatic check and the automatic update", () => {
  const scheduler = () => startUpdateScheduler({ db: t.db, config: t.deps.config, clock: () => now, holder: "one", manual: true });
  const set = (as: Credentials, body: { checkAutomatically?: boolean; updateAutomatically?: boolean }) => t.call(routes.serverUpdateSettings, { as, body });

  it("checks every 6 hours, and not at all once the owner has turned the check off", async () => {
    const owner = await t.signedInOwner();
    offer(gh("0.2.1"));
    const s = scheduler();
    await s.tick();
    expect(asked).toHaveLength(1);
    expect(await get(owner)).toMatchObject({ checkedAt: "2026-12-07T10:00:00.000Z", releases: [{ version: "0.2.1" }] });

    now = new Date(now.getTime() + CHECK_EVERY_MS - 1);
    await s.tick();
    expect(asked).toHaveLength(1);
    now = new Date(now.getTime() + 1);
    await s.tick();
    expect(asked).toHaveLength(2);

    await set(owner, { checkAutomatically: false });
    now = new Date(now.getTime() + 2 * CHECK_EVERY_MS);
    await s.tick();
    expect(asked).toHaveLength(2);
    await check(owner); // Check Now still works
    expect(asked).toHaveLength(3);
  });

  it("starts the update by itself only with the switch on", async () => {
    const owner = await t.signedInOwner();
    hasUpdater();
    offer(gh("0.2.1"), gh("0.2.2"));
    const s = scheduler();
    await s.tick();
    expect(readdirSync(folder())).toEqual(["updater"]);

    await set(owner, { updateAutomatically: true });
    now = new Date(now.getTime() + CHECK_EVERY_MS);
    await s.tick();
    expect(request()).toMatchObject({ version: "0.2.2", requested_at: now.toISOString() });
    const first = request();

    // Not again while that one is waiting or running, and not after it failed: that waits for a person.
    now = new Date(now.getTime() + CHECK_EVERY_MS);
    await s.tick();
    put("status", `id=${first["id"]}\nversion=0.2.2\nstate=failed\nstarted_at=2026-12-07T16:00:05Z\nfinished_at=2026-12-07T16:01:00Z\nexit_code=31\n`);
    now = new Date(now.getTime() + CHECK_EVERY_MS);
    await s.tick();
    expect(request()).toEqual(first);

    // A newer release than the one that failed is tried.
    offer(gh("0.2.2"), gh("0.2.3"));
    now = new Date(now.getTime() + CHECK_EVERY_MS);
    await s.tick();
    expect(request()["version"]).toBe("0.2.3");
  });

  it("never installs a release with breaking changes by itself, nor one behind it", async () => {
    const owner = await t.signedInOwner();
    hasUpdater();
    await set(owner, { updateAutomatically: true });
    offer(gh("0.2.1"), gh("0.3.0", "## Breaking changes\n- x"), gh("0.3.1"));
    const s = scheduler();
    await s.tick();
    expect(await check(owner)).toMatchObject({ breaking: true, update: { state: "none" } });
    expect(readdirSync(folder())).toEqual(["updater"]);
    // The owner is told once for that release, through the server's notification channels.
    const waiting = async () => (await t.db.select().from(appEvent).where(eq(appEvent.type, "update.waiting")).orderBy(asc(appEvent.createdAt))).map((e) => ({ projectId: e.projectId, ...e.detail }));
    expect(await waiting()).toEqual([{ projectId: null, version: "0.3.1", running: "0.2.0", breaking: ["0.3.0"] }]);

    now = new Date(now.getTime() + 1000);
    offer(gh("1.0.0"));
    await check(owner);
    expect(readdirSync(folder())).toEqual(["updater"]);
    expect((await waiting())[1]).toEqual({ projectId: null, version: "1.0.0", running: "0.2.0", breaking: ["1.0.0"] });
    expect(await waiting()).toHaveLength(2);
  });

  it("says nothing about a waiting release while Update Automatically is off", async () => {
    const owner = await t.signedInOwner();
    hasUpdater();
    offer(gh("0.3.0", "## Breaking changes\n- x"));
    await check(owner);
    expect(await t.db.select().from(appEvent)).toEqual([]);
  });

  it("migration 0042 gives the event to the server channels that hear about failed backups, and to no other", async () => {
    const org = await seedOrganisation(t.db);
    const proj = await seedProject(t.db, org.id);
    const channel = async (name: string, events: string[], projectId: string | null = null) => {
      const id = newId(idPrefixes.notificationTarget);
      await t.db.insert(notificationChannel).values({ id, organisationId: org.id, projectId, name, kind: "webhook", config: "x", events });
      return id;
    };
    const hears = await channel("hears", ["backup.failed"]);
    const not = await channel("not", ["deploy.failed"]);
    const projects = await channel("projects", ["backup.failed"], proj.id);
    const migration = readFileSync(join(import.meta.dirname, "..", "src", "db", "migrations", "0042_server_update.sql"), "utf8");
    for (let i = 0; i < 2; i++) for (const statement of migration.split("--> statement-breakpoint")) if (statement.includes("UPDATE \"notification_channel\"")) await t.db.execute(sql.raw(statement));
    const events = async (id: string) => (await t.db.select().from(notificationChannel).where(eq(notificationChannel.id, id)))[0]!.events;
    expect(await events(hears)).toEqual(["backup.failed", "update.waiting"]);
    expect(await events(not)).toEqual(["deploy.failed"]);
    expect(await events(projects)).toEqual(["backup.failed"]);
  });

  it("does not ask a host without an updater, and a check that failed starts nothing", async () => {
    const owner = await t.signedInOwner();
    await set(owner, { updateAutomatically: true });
    offer(gh("0.2.1"));
    await check(owner);
    expect(readdirSync(t.deps.config.dataDir)).toEqual([]);

    hasUpdater();
    answer = () => ({ status: 500, body: {} });
    await check(owner);
    expect(readdirSync(folder())).toEqual(["updater"]);
    offer(gh("0.2.1"));
    await check(owner);
    expect(request()["version"]).toBe("0.2.1");
  });
});

describe("who may", () => {
  it("only the owner: another member, a token without the scope and nobody at all are refused on every route", async () => {
    const owner = await t.signedInOwner();
    hasUpdater();
    offer(gh("0.2.1"));
    const member = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    const calls = (as: Credentials | undefined) => [
      t.call(routes.serverUpdateGet, { as: as as Credentials }),
      t.call(routes.serverUpdateCheck, { as: as as Credentials }),
      t.call(routes.serverUpdateSettings, { as: as as Credentials, body: { updateAutomatically: true } }),
      t.call(routes.serverUpdateStart, { as: as as Credentials, body: {} }),
    ];
    for (const [as, status] of [[member, 403], [await t.tokenFor(member, { scopes: ["deploy"] }), 403], [await t.tokenFor(owner, { scopes: ["logs:read"] }), 403], [undefined, 401]] as const) {
      expect((await Promise.all(calls(as))).map((r) => r.statusCode)).toEqual([status, status, status, status]);
    }
    expect(asked).toHaveLength(0);
    expect(await get(owner)).toMatchObject({ updateAutomatically: false, update: { state: "none" } });

    const token = await t.tokenFor(owner, { scopes: ["deploy"] });
    expect((await t.call(routes.serverUpdateCheck, { as: token })).statusCode).toBe(200);
    expect((await start(token)).statusCode).toBe(202);
  });
});
