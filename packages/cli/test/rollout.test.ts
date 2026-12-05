import { afterAll, afterEach, describe, expect, it } from "vitest";
import { apiError } from "@onenomad/schema/errors";
import { brand } from "@onenomad/schema/brand";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { cleanTempDirs, runCli, sendJson, startFakeServer } from "../src/testing.ts";

// `camp rollout`, through the real SDK against a fake server that records every request.

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

const nd = brand.cliCommand;
const TOKEN = `${brand.tokenPrefix}logintokenforthecli00000001`;
const stamp = "2026-01-01T00:00:00.000Z";
const rolId = newId(idPrefixes.rollout);
const newDep = newId(idPrefixes.deployment);
const oldDep = newId(idPrefixes.deployment);
const plan = { dryRun: true, summary: "Would do it.", wouldDo: [{ action: "x", target: "site/web" }], warnings: [] };
const settings = { enabled: true, autoAdvance: true, stages: [{ percent: 10, waitMinutes: 5 }, { percent: 50, waitMinutes: 5 }] };
const rolloutOf = (over: Record<string, unknown> = {}) => ({
  id: rolId, status: "progressing", deploymentId: newDep, previousDeploymentId: oldDep, stages: settings.stages, autoAdvance: true, stageIndex: 0, percent: 10, stageStartedAt: stamp,
  nextAdvanceAt: "2026-01-01T00:05:00.000Z", requests: 4, errors: 0, errorRate: null, reason: null, createdAt: stamp, finishedAt: null, ...over,
});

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

const base = "/v1/projects/site/apps/web/rollouts";

describe("rollout list", () => {
  it("lists releases with their share, stage and 5xx, and says how to start when there are none", async () => {
    const body = { items: [rolloutOf(), rolloutOf({ id: newId(idPrefixes.rollout), status: "rolled_back", percent: 0, errors: 3, requests: 30, errorRate: 0.1 })] };
    const s = await fake(() => [200, body]);
    const r = await s.cli(["rollout", "list", "--app", "web"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "GET", path: base });
    expect(r.stdout).toMatch(/STATUS\s+NEW VERSION\s+SHARE\s+STAGE\s+5XX/);
    expect(r.stdout).toContain("rolled back");
    expect(r.stdout).toContain("10.0%");
    expect((await s.cli(["rollout", "list", "--app", "web", "--json"])).json()).toEqual(body);
    const none = await fake(() => [200, { items: [] }]);
    expect((await none.cli(["rollout", "list", "--app", "web"])).stdout).toContain(`${nd} rollout settings --enable`);
  });
});

describe("rollout settings", () => {
  it("shows the settings when no flag is given", async () => {
    const s = await fake(() => [200, settings]);
    const r = await s.cli(["rollout", "settings", "--app", "web"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "GET", path: `${base}/settings` });
    expect(r.stdout).toContain("10% for 5 min, 50% for 5 min");
  });

  it("sends only what was given and parses the stages; --dry-run shows the plan", async () => {
    const s = await fake((c) => (c.query.get("dryRun") ? [200, plan] : [200, { ...settings, autoAdvance: false }]));
    const r = await s.cli(["rollout", "settings", "--app", "web", "--manual", "--stages", "20:3,60:10"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "PATCH", path: `${base}/settings`, body: { autoAdvance: false, stages: [{ percent: 20, waitMinutes: 3 }, { percent: 60, waitMinutes: 10 }] } });
    expect(r.stdout).toContain("waits at its first stage");
    expect((await s.cli(["rollout", "settings", "--app", "web", "--enable", "--dry-run"])).code).toBe(0);
    expect(s.calls[1]!.query.get("dryRun")).toBe("true");
  });

  it("refuses contradictory flags and a bad stage before sending; the API's refusal of falling stages is exit 6", async () => {
    const s = await fake(() => [422, apiError("validation_failed", { reason: "invalid_request" })]);
    expect((await s.cli(["rollout", "settings", "--app", "web", "--enable", "--disable"])).code).toBe(2);
    expect((await s.cli(["rollout", "settings", "--app", "web", "--stages", "ten:5"])).code).toBe(2);
    expect(s.calls).toHaveLength(0);
    expect((await s.cli(["rollout", "settings", "--app", "web", "--stages", "50:5,10:5"])).code).toBe(6);
  });
});

describe("rollout hold, resume, promote, abort", () => {
  it("act on the named release", async () => {
    const s = await fake(() => [200, rolloutOf({ status: "held", nextAdvanceAt: null })]);
    const r = await s.cli(["rollout", "hold", rolId, "--app", "web"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "POST", path: `${base}/${rolId}/hold` });
    expect(r.stdout).toContain("held");
    await s.cli(["rollout", "resume", rolId, "--app", "web"]);
    await s.cli(["rollout", "abort", rolId, "--app", "web"]);
    expect(s.calls.map((c) => c.path)).toEqual([`${base}/${rolId}/hold`, `${base}/${rolId}/resume`, `${base}/${rolId}/abort`]);
  });

  it("without an id, act on the app's running release; promote --complete says so in the body", async () => {
    const s = await fake((c) => (c.method === "GET" ? [200, { items: [rolloutOf({ id: newId(idPrefixes.rollout), status: "completed" }), rolloutOf()] }] : [200, rolloutOf({ percent: 100, status: "completed" })]));
    const r = await s.cli(["rollout", "promote", "--complete", "--app", "web"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[1]).toMatchObject({ method: "POST", path: `${base}/${rolId}/promote`, body: { complete: true } });
    await s.cli(["rollout", "promote", "--app", "web"]);
    expect(s.calls[3]!.body).toEqual({});
  });

  it("exit 5 when nothing is running, 2 for a bad id, and the API's conflict for a finished release is exit 11; --dry-run shows the plan", async () => {
    const none = await fake(() => [200, { items: [rolloutOf({ status: "completed" })] }]);
    const r = await none.cli(["rollout", "abort", "--app", "web"]);
    expect(r.code).toBe(5);
    expect(r.stderr).toContain("no running release");
    expect((await none.cli(["rollout", "abort", "dep_nope", "--app", "web"])).code).toBe(2);
    const over = await fake(() => [409, apiError("conflict", { reason: "rollout_over" })]);
    expect((await over.cli(["rollout", "abort", rolId, "--app", "web"])).code).toBe(11);
    const dry = await fake(() => [200, plan]);
    expect((await dry.cli(["rollout", "abort", rolId, "--app", "web", "--dry-run"])).code).toBe(0);
    expect(dry.calls[0]!.query.get("dryRun")).toBe("true");
  });
});
