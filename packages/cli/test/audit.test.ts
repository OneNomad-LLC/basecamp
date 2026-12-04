import { afterAll, afterEach, describe, expect, it } from "vitest";
import { apiError } from "@onenomad/schema/errors";
import { brand } from "@onenomad/schema/brand";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { cleanTempDirs, runCli, sendJson, startFakeServer, type Result } from "../src/testing.ts";

// `camp audit`, through the real SDK against a fake server that records every request.

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

const TOKEN = `${brand.tokenPrefix}logintokenforthecli00000001`;
const org = newId(idPrefixes.organisation);
const userId = newId(idPrefixes.user);
const tokenId = newId(idPrefixes.token);
const prj = newId(idPrefixes.project);

const ev = (over: Record<string, unknown> = {}) => ({
  id: newId(idPrefixes.auditEvent), organisationId: org, createdAt: "2026-12-01T10:00:00.000Z",
  actor: { type: "user", userId, label: "owner@example.com" }, origin: "api", action: "app.update",
  project: { id: prj, slug: "my-site" }, target: { type: "app", id: newId(idPrefixes.app), label: "web" }, detail: {}, ip: null, ...over,
});

interface Call { path: string; query: URLSearchParams }
async function fake(answer: (c: Call) => [number, unknown]) {
  const calls: Call[] = [];
  const s = await startFakeServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const call = { path: u.pathname, query: u.searchParams };
    calls.push(call);
    const [status, body] = u.pathname === "/v1/audit" ? answer(call) : [404, apiError("not_found")];
    sendJson(res, status, body);
  });
  closers.push(s.close);
  const cli = (argv: string[], env: Record<string, string | undefined> = {}): Promise<Result> => runCli(argv, { env: { CAMP_SERVER: s.url, CAMP_TOKEN: TOKEN, ...env } });
  return { cli, calls };
}

describe("audit", () => {
  it("lists as a table of time, actor, action, target and project, and as the API's page in JSON", async () => {
    const items = [
      ev(),
      ev({ actor: { type: "token", tokenId, userId, label: "ci" }, action: "deployment.create", project: null, target: null }),
      ev({ origin: "server", action: "token.create", project: null }),
    ];
    const s = await fake(() => [200, { items, nextCursor: "next-1" }]);
    const text = await s.cli(["audit"]);
    expect(text.code).toBe(0);
    expect(text.stdout.split("\n")[0]).toMatch(/^TIME\s+ACTOR\s+ACTION\s+TARGET\s+PROJECT$/);
    expect(text.stdout).toMatch(/2026-12-01T10:00:00.000Z\s+owner@example.com\s+app.update\s+app web\s+my-site/);
    expect(text.stdout).toMatch(/token ci\s+deployment.create\s+-\s+-/);
    expect(text.stdout).toContain("server command (owner@example.com)");
    expect(text.stderr).toContain("--cursor next-1");
    expect((await s.cli(["audit", "--json"])).json()).toEqual({ items, nextCursor: "next-1" });
  });

  it("says so when nothing matches", async () => {
    const s = await fake(() => [200, { items: [], nextCursor: null }]);
    expect((await s.cli(["audit"])).stdout).toContain("No audit events match.");
  });

  it("passes every filter on, with durations turned into times", async () => {
    const s = await fake(() => [200, { items: [], nextCursor: null }]);
    const r = await s.cli([
      "--project", "my-site", "audit", "--action", "deployment.", "--actor-type", "token", "--actor-user", userId, "--actor-token", tokenId,
      "--target-type", "app", "--target-id", "app_x", "--since", "2d", "--until", "2026-12-01", "--limit", "5",
    ]);
    expect(r.code).toBe(0);
    const q = s.calls[0]!.query;
    expect(Object.fromEntries(q)).toMatchObject({
      project: "my-site", action: "deployment.", actorType: "token", actorUser: userId, actorToken: tokenId, targetType: "app", targetId: "app_x", until: "2026-12-01T00:00:00.000Z", limit: "5",
    });
    expect(Date.now() - Date.parse(q.get("since")!)).toBeGreaterThan(2 * 86_400_000 - 60_000);
  });

  it("--all follows the pages", async () => {
    const s = await fake(({ query }) => (query.get("cursor") === "p1" ? [200, { items: [ev({ action: "env.set" })], nextCursor: null }] : [200, { items: [ev()], nextCursor: "p1" }]));
    const r = await s.cli(["audit", "--all", "--limit", "1", "--json"]);
    expect(r.json<{ items: unknown[] }>().items).toHaveLength(2);
    expect(s.calls.map((c) => c.query.get("cursor"))).toEqual([null, "p1"]);
  });

  it("refuses bad flags before calling the server", async () => {
    const s = await fake(() => [200, { items: [], nextCursor: null }]);
    for (const argv of [["--actor-type", "robot"], ["--actor-user", "tok_x"], ["--actor-token", "nope"], ["--since", "soon"], ["--limit", "500"]]) {
      expect((await s.cli(["audit", ...argv])).code, argv.join(" ")).toBe(2);
    }
    expect(s.calls).toHaveLength(0);
  });

  it("shows a refusal as the API's error", async () => {
    const s = await fake(() => [403, apiError("forbidden", { reason: "role_too_low", needs: "admin" })]);
    const r = await s.cli(["audit"]);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("forbidden");
  });
});
