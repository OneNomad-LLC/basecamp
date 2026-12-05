import { afterAll, afterEach, describe, expect, it } from "vitest";
import { brand } from "@onenomad/schema/brand";
import { cleanTempDirs, runCli, sendJson, startFakeServer } from "../src/testing.ts";

// `camp analytics`, through the real SDK against a fake server that records every request.

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

const TOKEN = `${brand.tokenPrefix}logintokenforthecli00000001`;
const TAG = '<script defer src="/_basecamp/insights/script.js"></script>';
const row = (value: string | null, visitors: number, pageViews: number, bounceRate: number | null) => ({ value, visitors, pageViews, bounceRate });
const answer = (over: Record<string, unknown> = {}) => ({
  enabled: true, scriptTag: TAG, range: "7d", from: "2026-11-28", to: "2026-12-04", environment: "production", granularity: "day",
  totals: { visitors: 120, pageViews: 300, bounceRate: 0.4567 }, series: [{ at: "2026-12-04", visitors: 120, pageViews: 300, bounceRate: 0.4567 }],
  pages: [row("/pricing", 80, 150, 0.3), row("/", 60, 90, 0.5)], referrers: [row(null, 70, 120, 0.5), row("google.com", 50, 90, 0.4)],
  utmSources: [row("news", 10, 12, 0.2)], utmMediums: [], utmCampaigns: [], countries: [row("DE", 90, 200, 0.4), row(null, 5, 5, 1)],
  devices: [row("desktop", 100, 250, 0.4)], browsers: [row("Chrome", 100, 250, 0.4)], systems: [row("Windows", 100, 250, 0.4)], ...over,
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

describe("analytics", () => {
  it("prints the totals and the top lists, and the DB-IP credit where countries show", async () => {
    const s = await fake(() => [200, answer()]);
    const r = await s.cli(["analytics", "--app", "web"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]!.u.pathname).toBe("/v1/projects/site/apps/web/analytics");
    expect(Object.fromEntries(s.calls[0]!.u.searchParams)).toEqual({ range: "7d", limit: "10" });
    expect(r.stdout).toContain("120 visitors, 300 page views, bounce rate 45.7%");
    expect(r.stdout).toMatch(/PAGE\s+VISITORS\s+VIEWS\s+BOUNCE/);
    expect(r.stdout).toMatch(/\/pricing\s+80\s+150\s+30%/);
    expect(r.stdout).toMatch(/\(direct\)\s+70\s+120\s+50%/);
    expect(r.stdout).toMatch(/\(unknown\)\s+5\s+5\s+100%/);
    expect(r.stdout).toContain("IP geolocation by DB-IP");
  });

  it("passes the range, environment, limit and each filter by its query name", async () => {
    const s = await fake(() => [200, answer({ range: "30d" })]);
    const r = await s.cli(["analytics", "--app", "web", "--range", "30d", "--environment", "preview", "--limit", "3", "--page", "/pricing", "--utm-source", "news", "--country", "DE", "--referrer", ""]);
    expect(r.code, r.stderr).toBe(0);
    expect(Object.fromEntries(s.calls[0]!.u.searchParams)).toEqual({ range: "30d", limit: "3", environment: "preview", page: "/pricing", utmSource: "news", country: "DE", referrer: "" });
    expect(r.stdout).toContain("page = /pricing");
  });

  it("covers every project with --account", async () => {
    const totals = { visitors: 10, pageViews: 20, bounceRate: 0.5 };
    const s = await fake(() => [200, { range: "7d", from: "2026-11-28", to: "2026-12-04", environment: "production", totals, series: [], enabledApps: 1, projects: [{ projectId: "prj_0123456789abcdefghjkmnpqrs", projectSlug: "shop", projectName: "Shop", ...totals, apps: [] }] }]);
    const r = await s.cli(["analytics", "--account"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]!.u.pathname).toBe("/v1/analytics");
    expect(r.stdout).toMatch(/shop\s+10\s+20\s+50%/);
  });

  it("says what to do when it is off, and when it is on but nothing has arrived", async () => {
    const off = await fake(() => [200, answer({ enabled: false })]);
    expect((await off.cli(["analytics", "--app", "web"])).stdout).toContain("analytics on");
    const empty = await fake(() => [200, answer({ totals: { visitors: 0, pageViews: 0, bounceRate: null } })]);
    const b = await empty.cli(["analytics", "--app", "web"]);
    expect(b.stdout).toContain("no page views match");
    expect(b.stdout).toContain(TAG);
  });

  it("prints the whole answer with --json", async () => {
    const s = await fake(() => [200, answer()]);
    expect(JSON.parse((await s.cli(["analytics", "--app", "web", "--json"])).stdout)).toMatchObject({ enabled: true, totals: { visitors: 120 }, pages: [{ value: "/pricing" }, { value: "/" }] });
  });

  it("refuses a range or limit it does not know before sending anything", async () => {
    const s = await fake(() => [200, answer()]);
    for (const argv of [["--range", "2d"], ["--limit", "0"], ["--limit", "x"]]) expect((await s.cli(["analytics", "--app", "web", ...argv])).code).toBe(2);
    expect(s.calls).toHaveLength(0);
  });

  it("turns it on and off with the right body, prints the tag, and sends ?dryRun=true with --dry-run", async () => {
    const s = await fake((_u, _m, body) => [200, body ? { enabled: JSON.parse(body).enabled, scriptTag: TAG } : {}]);
    const on = await s.cli(["analytics", "on", "--app", "web"]);
    expect(on.code, on.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "PATCH" });
    expect(s.calls[0]!.u.pathname).toBe("/v1/projects/site/apps/web/analytics");
    expect(JSON.parse(s.calls[0]!.body)).toEqual({ enabled: true });
    expect(on.stdout).toContain(TAG);
    const off = await s.cli(["analytics", "off", "--app", "web"]);
    expect(JSON.parse(s.calls[1]!.body)).toEqual({ enabled: false });
    expect(off.stdout).toContain("Web Analytics is off");
    const plan = await fake(() => [200, { dryRun: true, summary: "Would turn Web Analytics on for site/web.", wouldDo: [], warnings: [] }]);
    const r = await plan.cli(["analytics", "on", "--app", "web", "--dry-run"]);
    expect(plan.calls[0]!.u.searchParams.get("dryRun")).toBe("true");
    expect(r.stdout).toContain("Would turn Web Analytics on");
  });
});
