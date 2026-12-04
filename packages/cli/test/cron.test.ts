import { afterAll, afterEach, describe, expect, it } from "vitest";
import { apiError } from "@onenomad/schema/errors";
import { brand } from "@onenomad/schema/brand";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { cleanTempDirs, runCli, sendJson, startFakeServer } from "../src/testing.ts";

// `camp cron`, through the real SDK against a fake server that records every request.

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

const nd = brand.cliCommand;
const TOKEN = `${brand.tokenPrefix}logintokenforthecli00000001`;
const stamp = "2026-01-01T00:00:00.000Z";
const appId = newId(idPrefixes.app);
const jobId = newId(idPrefixes.cronJob);
const runId = newId(idPrefixes.cronRun);
const actor = { type: "user", userId: newId(idPrefixes.user), label: "a@example.com" };

const runOf = (over: Record<string, unknown> = {}) => ({
  id: runId, jobId, scheduledFor: stamp, startedAt: stamp, finishedAt: stamp, durationMs: 42, statusCode: 200, outcome: "succeeded", error: null, trigger: "schedule", ...over,
});
const jobOf = (over: Record<string, unknown> = {}) => ({
  id: jobId, appId, schedule: "*/15 * * * *", timeZone: "UTC", path: "/api/cron/cleanup", enabled: true, source: "api", timeoutSeconds: 60,
  nextRunAt: "2026-01-01T00:15:00.000Z", lastRun: runOf(), createdAt: stamp, updatedAt: stamp, updatedBy: actor, ...over,
});
const plan = { dryRun: true, summary: "Would do it.", wouldDo: [{ action: "x", target: "site/web" }], warnings: [] };
const SECRET = "cron_do-not-print-me-0000000000000000000000";

interface Call { method: string; path: string; query: URLSearchParams; body: unknown }

async function fake(handler: (c: Call) => [number, unknown]) {
  const calls: Call[] = [];
  const s = await startFakeServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += String(c);
    const u = new URL(req.url ?? "/", "http://x");
    const call: Call = { method: req.method ?? "", path: u.pathname, query: u.searchParams, body: raw ? JSON.parse(raw) : undefined };
    calls.push(call);
    const [status, body] = handler(call);
    sendJson(res, status, body);
  });
  closers.push(s.close);
  const cli = (argv: string[]) => runCli(["--project", "site", ...argv], { env: { CAMP_SERVER: s.url, CAMP_TOKEN: TOKEN } });
  return { cli, calls };
}

const base = "/v1/projects/site/apps/web/cron";

describe("cron list", () => {
  it("shows schedule, next run and the latest outcome, and --json is the API's list", async () => {
    const body = { items: [jobOf(), jobOf({ id: newId(idPrefixes.cronJob), enabled: false, nextRunAt: null, lastRun: null, source: "vercel.json" })], limit: 20 };
    const s = await fake(() => [200, body]);
    const r = await s.cli(["cron", "list", "--app", "web"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "GET", path: base });
    expect(r.stdout).toMatch(/SCHEDULE\s+ZONE\s+PATH\s+NEXT RUN\s+LAST RUN\s+SOURCE/);
    expect(r.stdout).toContain("succeeded 200");
    expect(r.stdout).toContain("(off)");
    expect(r.stdout).toContain("never run");
    expect(r.stdout).toContain("vercel.json");
    expect((await s.cli(["cron", "list", "--app", "web", "--json"])).json()).toEqual(body);
  });

  it("says how to add the first one", async () => {
    const s = await fake(() => [200, { items: [], limit: 20 }]);
    expect((await s.cli(["cron", "list", "--app", "web"])).stdout).toContain(`${nd} cron add`);
  });
});

describe("cron add", () => {
  it("sends the schedule and path, with the zone, timeout and disabled when given, and prints the note", async () => {
    const s = await fake(() => [201, { ...jobOf({ enabled: false, nextRunAt: null }), note: "The running version has no CRON_SECRET yet." }]);
    const r = await s.cli(["cron", "add", "0 9 * * 1-5", "/api/report", "--tz", "Europe/London", "--timeout", "120", "--disabled", "--app", "web"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "POST", path: base, body: { schedule: "0 9 * * 1-5", path: "/api/report", timeZone: "Europe/London", timeoutSeconds: 120, enabled: false } });
    expect(r.stdout).toContain("It is turned off.");
    expect(r.stdout).toContain("no CRON_SECRET yet");
  });

  it("sends only what was given, and refuses a bad timeout before sending", async () => {
    const s = await fake(() => [201, { ...jobOf(), note: null }]);
    await s.cli(["cron", "add", "@daily", "/x", "--app", "web"]);
    expect(s.calls[0]!.body).toEqual({ schedule: "@daily", path: "/x" });
    const bad = await s.cli(["cron", "add", "@daily", "/x", "--timeout", "999", "--app", "web"]);
    expect(bad.code).toBe(2);
    expect(s.calls).toHaveLength(1);
  });

  it("--dry-run shows the plan; a schedule that cannot work is exit 6, and too many jobs exit 11", async () => {
    const s = await fake((c) => (c.query.get("dryRun") ? [200, plan] : [422, apiError("validation_failed", { reason: "invalid_request" })]));
    expect((await s.cli(["cron", "add", "@daily", "/x", "--app", "web", "--dry-run"])).code).toBe(0);
    expect(s.calls[0]!.query.get("dryRun")).toBe("true");
    expect((await s.cli(["cron", "add", "61 * * * *", "/x", "--app", "web"])).code).toBe(6);
    const f = await fake(() => [409, apiError("conflict", { reason: "too_many_cron_jobs" })]);
    expect((await f.cli(["cron", "add", "@daily", "/x", "--app", "web"])).code).toBe(11);
  });
});

describe("cron update", () => {
  it("sends only the changed fields and turns a job on or off", async () => {
    const s = await fake(() => [200, { ...jobOf(), note: null }]);
    const r = await s.cli(["cron", "update", jobId, "--schedule", "0 * * * *", "--disable", "--app", "web"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "PATCH", path: `${base}/${jobId}`, body: { schedule: "0 * * * *", enabled: false } });
    expect(r.stdout).toContain(`Updated ${jobId}`);
  });

  it("refuses an empty change, both switches and a bad id without sending", async () => {
    const s = await fake(() => [200, {}]);
    expect((await s.cli(["cron", "update", jobId, "--app", "web"])).code).toBe(2);
    expect((await s.cli(["cron", "update", jobId, "--enable", "--disable", "--app", "web"])).code).toBe(2);
    expect((await s.cli(["cron", "update", "nope", "--enable", "--app", "web"])).code).toBe(2);
    expect(s.calls).toHaveLength(0);
  });
});

describe("cron rm", () => {
  const handler = (c: Call): [number, unknown] => [200, c.query.get("dryRun") ? plan : { id: jobId, deleted: true }];

  it("needs --yes without a terminal and calls nothing without it", async () => {
    const s = await fake(handler);
    const r = await s.cli(["cron", "rm", jobId, "--app", "web"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--yes");
    expect(s.calls).toHaveLength(0);
  });

  it("deletes with --yes; --dry-run shows the plan; an unknown id is exit 5", async () => {
    const s = await fake(handler);
    const r = await s.cli(["cron", "rm", jobId, "--yes", "--app", "web"]);
    expect(r.code).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "DELETE", path: `${base}/${jobId}` });
    expect(r.stdout).toContain(`Deleted ${jobId}`);
    expect((await s.cli(["cron", "rm", jobId, "--app", "web", "--dry-run"])).code).toBe(0);
    expect(s.calls[1]!.query.get("dryRun")).toBe("true");
    const f = await fake(() => [404, apiError("not_found")]);
    expect((await f.cli(["cron", "rm", jobId, "--yes", "--app", "web"])).code).toBe(5);
  });
});

describe("cron run and runs", () => {
  it("run posts and says how it started; a skipped run says why", async () => {
    const s = await fake(() => [202, runOf({ outcome: "skipped", error: "The app has no live version.", statusCode: null, trigger: "manual" })]);
    const r = await s.cli(["cron", "run", jobId, "--app", "web"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "POST", path: `${base}/${jobId}/run` });
    expect(r.stdout).toContain("skipped");
    expect(r.stdout).toContain("no live version");
  });

  it("runs shows time, outcome, status and duration, and pages", async () => {
    const body = { items: [runOf(), runOf({ outcome: "timed_out", statusCode: null, durationMs: 60000, error: "No answer in 60 s." })], nextCursor: "next1" };
    const s = await fake(() => [200, body]);
    const r = await s.cli(["cron", "runs", jobId, "--limit", "2", "--app", "web"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "GET", path: `${base}/${jobId}/runs` });
    expect(s.calls[0]!.query.get("limit")).toBe("2");
    expect(r.stdout).toMatch(/STARTED\s+OUTCOME\s+STATUS\s+DURATION/);
    expect(r.stdout).toContain("42 ms");
    expect(r.stdout).toContain("timed_out");
    expect(r.stderr).toContain("--cursor next1");
    expect((await s.cli(["cron", "runs", jobId, "--limit", "2", "--app", "web", "--json"])).json()).toEqual(body);
  });
});

describe("cron secret", () => {
  const view = { secret: SECRET, overriddenByVariable: false, note: "Reaches the app with its next deploy." };

  it("does not print the value, and calls nothing, without --reveal", async () => {
    const s = await fake(() => [200, view]);
    const r = await s.cli(["cron", "secret", "--app", "web"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("--reveal");
    expect(r.stdout + r.stderr).not.toContain(SECRET);
    expect(s.calls).toHaveLength(0);
  });

  it("--reveal prints the value and the note", async () => {
    const s = await fake(() => [200, view]);
    const r = await s.cli(["cron", "secret", "--reveal", "--app", "web"]);
    expect(s.calls[0]).toMatchObject({ method: "GET", path: `${base}/secret` });
    expect(r.stdout).toContain(SECRET);
    expect(r.stdout).toContain("next deploy");
  });

  it("--rotate hides the new value unless --reveal is also given, and --dry-run shows the plan", async () => {
    const s = await fake((c) => [200, c.query.get("dryRun") ? plan : view]);
    const r = await s.cli(["cron", "secret", "--rotate", "--app", "web"]);
    expect(s.calls[0]).toMatchObject({ method: "POST", path: `${base}/secret/rotate` });
    expect(r.stdout).toContain("next deploy");
    expect(r.stdout + r.stderr).not.toContain(SECRET);
    expect((await s.cli(["cron", "secret", "--rotate", "--app", "web", "--json"])).stdout).not.toContain(SECRET);
    expect((await s.cli(["cron", "secret", "--rotate", "--reveal", "--app", "web"])).stdout).toContain(SECRET);
    expect((await s.cli(["cron", "secret", "--rotate", "--app", "web", "--dry-run"])).code).toBe(0);
  });
});
