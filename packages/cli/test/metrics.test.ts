import { afterAll, afterEach, describe, expect, it } from "vitest";
import { brand } from "@onenomad/schema/brand";
import { cleanTempDirs, runCli, sendJson, startFakeServer } from "../src/testing.ts";

// `camp metrics`, through the real SDK against a fake server that records every request.

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

const TOKEN = `${brand.tokenPrefix}logintokenforthecli00000001`;
const T = "2026-12-03T10:00:00.000Z";
const figs = { requests: 120, status2xx: 100, status3xx: 5, status4xx: 10, status5xx: 5, bytesOut: 2_500_000, p50Ms: 4.2, p95Ms: 31.5, p99Ms: 90 };
const totals = { ...figs, errorRate: 5 / 120 };
const series = (over: Record<string, unknown> = {}) => ({
  range: "1h", stepSeconds: 60, from: T, to: T, environment: "production", points: [{ time: T, ...figs }], totals,
  routes: [{ route: "/api/users/:id", ...figs }, { route: "/", ...figs, requests: 20, status5xx: 0 }], ...over,
});
const overview = { range: "7d", stepSeconds: 3600, from: T, to: T, environment: "production", points: [], totals, projects: [{ projectId: "prj_0123456789abcdefghjkmnpqrs", projectSlug: "shop", projectName: "Shop", totals, points: [] }] };

async function fake(answer: (u: URL) => [number, unknown]) {
  const calls: URL[] = [];
  const s = await startFakeServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    calls.push(u);
    for await (const c of req) void c;
    const [status, body] = answer(u);
    sendJson(res, status, body);
  });
  closers.push(s.close);
  const cli = (argv: string[]) => runCli(["--project", "site", ...argv], { env: { CAMP_SERVER: s.url, CAMP_TOKEN: TOKEN } });
  return { cli, calls };
}

describe("metrics", () => {
  it("prints the totals and the busiest routes", async () => {
    const s = await fake(() => [200, series()]);
    const r = await s.cli(["metrics", "--app", "web"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]!.pathname).toBe("/v1/projects/site/apps/web/metrics");
    expect(Object.fromEntries(s.calls[0]!.searchParams)).toEqual({ range: "1h" });
    expect(r.stdout).toContain("120 requests (100 2xx, 5 3xx, 10 4xx, 5 5xx, 4.2% errors)");
    expect(r.stdout).toContain("31.5 ms (95th)");
    expect(r.stdout).toMatch(/ROUTE\s+REQUESTS\s+4XX\s+5XX\s+P50\s+P95/);
    expect(r.stdout).toMatch(/\/api\/users\/:id\s+120\s+10\s+5\s+4\.2 ms\s+31\.5 ms/);
  });

  it("passes the range and environment, and --routes limits the table", async () => {
    const s = await fake(() => [200, series({ range: "24h", stepSeconds: 3600 })]);
    const r = await s.cli(["metrics", "--app", "web", "--range", "24h", "--environment", "preview", "--routes", "1"]);
    expect(r.code, r.stderr).toBe(0);
    expect(Object.fromEntries(s.calls[0]!.searchParams)).toEqual({ range: "24h", environment: "preview" });
    expect(r.stdout).toContain("/api/users/:id");
    expect(r.stdout).not.toMatch(/^\/\s/m);
    expect(r.stdout).toContain("an hour over 24h");
  });

  it("--account lists the projects, busiest first", async () => {
    const s = await fake(() => [200, overview]);
    const r = await s.cli(["metrics", "--account", "--range", "7d"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]!.pathname).toBe("/v1/metrics");
    expect(r.stdout).toMatch(/shop\s+120\s+5\s+4\.2%\s+31\.5 ms/);
  });

  it("says so when there were no requests, and gives the whole series with --json", async () => {
    const empty = series({ points: [], routes: [], totals: { ...totals, requests: 0, errorRate: 0 } });
    expect((await (await fake(() => [200, empty])).cli(["metrics", "--app", "web"])).stdout).toContain("No requests in the last 1h");
    const r = await (await fake(() => [200, series()])).cli(["metrics", "--app", "web", "--json"]);
    const j = JSON.parse(r.stdout) as { totals: { requests: number }; routes: { route: string }[] };
    expect(j.totals.requests).toBe(120);
    expect(j.routes[0]!.route).toBe("/api/users/:id");
  });

  it("refuses a range it does not know, before asking the server", async () => {
    const s = await fake(() => [200, series()]);
    const r = await s.cli(["metrics", "--app", "web", "--range", "90d"]);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("--range is 1h, 6h, 24h, 7d, 30d");
    expect(s.calls).toHaveLength(0);
  });
});
