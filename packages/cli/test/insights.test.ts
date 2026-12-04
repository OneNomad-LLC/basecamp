import { afterAll, afterEach, describe, expect, it } from "vitest";
import { brand } from "@onenomad/schema/brand";
import { cleanTempDirs, runCli, sendJson, startFakeServer } from "../src/testing.ts";

// `camp insights`, through the real SDK against a fake server that records every request.

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

const TOKEN = `${brand.tokenPrefix}logintokenforthecli00000001`;
const TAG = '<script defer src="/_basecamp/insights/script.js"></script>';
const figs = { samples: 120, score: 87, rating: "needs-improvement", lcp: 2100, inp: 180, cls: 0.08, fcp: 1400, ttfb: 420 };
const mobile = { ...figs, samples: 50, score: 61, lcp: 3400, cls: 0.2 };
const answer = (over: Record<string, unknown> = {}) => ({
  enabled: true, scriptTag: TAG, range: "7d", from: "2026-11-28", to: "2026-12-04", environment: "production", device: "all", totals: figs,
  devices: { mobile, desktop: { ...figs, samples: 70, score: 95, rating: "good" } },
  days: [{ day: "2026-12-04", ...figs }], routes: [{ route: "/pricing", ...figs }, { route: "/", ...figs, samples: 20, score: 99 }],
  deployments: [{ deploymentId: "dep_0123456789abcdefghjkmnpqrs", ...figs }, { deploymentId: null, ...figs, samples: 3 }], ...over,
});

async function fake(reply: (u: URL, method: string, body: string) => [number, unknown]) {
  const calls: { u: URL; method: string; body: string }[] = [];
  const s = await startFakeServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    let body = "";
    for await (const c of req) body += String(c);
    calls.push({ u, method: req.method ?? "", body });
    const [status, json] = reply(u, req.method ?? "", body);
    sendJson(res, status, json);
  });
  closers.push(s.close);
  const cli = (argv: string[]) => runCli(["--project", "site", ...argv], { env: { CAMP_SERVER: s.url, CAMP_TOKEN: TOKEN } });
  return { cli, calls };
}

describe("insights", () => {
  it("prints the score and the vitals with their ratings, the devices and the busiest routes", async () => {
    const s = await fake(() => [200, answer()]);
    const r = await s.cli(["insights", "--app", "web"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]!.u.pathname).toBe("/v1/projects/site/apps/web/insights");
    expect(Object.fromEntries(s.calls[0]!.u.searchParams)).toEqual({ range: "7d", device: "all" });
    expect(r.stdout).toContain("120 page views, score 87 (needs work): LCP 2.1 s (good), INP 180 ms (good), CLS 0.08 (good), FCP 1.4 s (good), TTFB 420 ms (good)");
    expect(r.stdout).toContain("Mobile: 50 page views, score 61 (needs work): LCP 3.4 s (needs work)");
    expect(r.stdout).toMatch(/ROUTE\s+VIEWS\s+SCORE\s+LCP\s+INP\s+CLS\s+FCP\s+TTFB/);
    expect(r.stdout).toMatch(/\/pricing\s+120\s+87\s+2\.1 s\s+180 ms\s+0\.08\s+1\.4 s\s+420 ms/);
    expect(r.stdout).toMatch(/DEPLOYMENT\s+VIEWS/);
  });

  it("passes the range, environment and device", async () => {
    const s = await fake(() => [200, answer({ range: "30d" })]);
    const r = await s.cli(["insights", "--app", "web", "--range", "30d", "--environment", "preview", "--device", "mobile", "--routes", "1"]);
    expect(r.code, r.stderr).toBe(0);
    expect(Object.fromEntries(s.calls[0]!.u.searchParams)).toEqual({ range: "30d", environment: "preview", device: "mobile" });
    expect(r.stdout).toContain("/pricing");
    expect(r.stdout).not.toMatch(/^\/ /m);
  });

  it("says what to do when it is off, and when it is on but nothing has arrived", async () => {
    const off = await fake(() => [200, answer({ enabled: false })]);
    const a = await off.cli(["insights", "--app", "web"]);
    expect(a.stdout).toContain("Speed Insights is off");
    expect(a.stdout).toContain("insights on");
    const empty = await fake(() => [200, answer({ totals: { ...figs, samples: 0, score: null, rating: null, lcp: null, inp: null, cls: null, fcp: null, ttfb: null } })]);
    const b = await empty.cli(["insights", "--app", "web"]);
    expect(b.stdout).toContain("no page views were reported");
    expect(b.stdout).toContain(TAG);
  });

  it("prints the whole answer with --json", async () => {
    const s = await fake(() => [200, answer()]);
    const r = await s.cli(["insights", "--app", "web", "--json"]);
    expect(JSON.parse(r.stdout)).toMatchObject({ enabled: true, totals: { score: 87 }, routes: expect.arrayContaining([expect.objectContaining({ route: "/pricing" })]) });
  });

  it("refuses a range, device or route count it does not know before sending anything", async () => {
    const s = await fake(() => [200, answer()]);
    for (const argv of [["--range", "2d"], ["--device", "tablet"], ["--routes", "x"]]) {
      const r = await s.cli(["insights", "--app", "web", ...argv]);
      expect(r.code).toBe(2);
    }
    expect(s.calls).toHaveLength(0);
  });

  it("turns it on and off with the right body, and prints the tag", async () => {
    const s = await fake((_u, _m, body) => [200, { enabled: JSON.parse(body).enabled, scriptTag: TAG }]);
    const on = await s.cli(["insights", "on", "--app", "web"]);
    expect(on.code, on.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "PATCH" });
    expect(s.calls[0]!.u.pathname).toBe("/v1/projects/site/apps/web/insights");
    expect(JSON.parse(s.calls[0]!.body)).toEqual({ enabled: true });
    expect(on.stdout).toContain(TAG);
    const off = await s.cli(["insights", "off", "--app", "web"]);
    expect(JSON.parse(s.calls[1]!.body)).toEqual({ enabled: false });
    expect(off.stdout).toContain("Speed Insights is off");
  });

  it("sends ?dryRun=true with --dry-run", async () => {
    const s = await fake(() => [200, { dryRun: true, summary: "Would turn Speed Insights on for site/web.", wouldDo: [], warnings: [] }]);
    const r = await s.cli(["insights", "on", "--app", "web", "--dry-run"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]!.u.searchParams.get("dryRun")).toBe("true");
    expect(r.stdout).toContain("Would turn Speed Insights on");
  });
});
