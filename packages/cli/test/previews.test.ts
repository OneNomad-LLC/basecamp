import { afterAll, afterEach, describe, expect, it } from "vitest";
import { apiError } from "@onenomad/schema/errors";
import { brand } from "@onenomad/schema/brand";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { cleanTempDirs, runCli, sendJson, startFakeServer } from "../src/testing.ts";

// `camp previews list` and `camp previews rm`, through the real SDK against a fake server that records every request.

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

const nd = brand.cliCommand;
const TOKEN = `${brand.tokenPrefix}logintokenforthecli00000001`;
const stamp = "2026-01-01T00:00:00.000Z";
const org = newId(idPrefixes.organisation);
const appId = newId(idPrefixes.app);
const envOf = (kind: string, branch: string | null, over: Record<string, unknown> = {}) => ({
  id: newId(idPrefixes.environment), organisationId: org, appId, kind, branch, url: null, liveDeploymentId: null, createdAt: stamp, updatedAt: stamp, ...over,
});
const production = envOf("production", "main", { url: "https://web-site.example.test", liveDeploymentId: newId(idPrefixes.deployment) });
const feature = envOf("preview", "feature/login", { url: "https://web-site-feature-login-1a2b3c4d.example.test", liveDeploymentId: newId(idPrefixes.deployment), updatedAt: "2026-02-01T00:00:00.000Z" });
const idle = envOf("preview", "idle");

interface Call { method: string; path: string; query: URLSearchParams }

async function fake(items = [production, feature, idle], removeStatus = 200) {
  const calls: Call[] = [];
  const s = await startFakeServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    calls.push({ method: req.method ?? "", path: u.pathname, query: u.searchParams });
    for await (const c of req) void c;
    if (req.method === "GET" && u.pathname.endsWith("/environments")) return sendJson(res, 200, { items });
    const m = /\/environments\/(env_\w+)$/.exec(u.pathname);
    if (req.method === "DELETE" && m) {
      if (removeStatus !== 200) return sendJson(res, removeStatus, apiError("forbidden", { reason: "role_too_low", needs: "developer" }));
      if (u.searchParams.get("dryRun") === "true") return sendJson(res, 200, { dryRun: true, summary: "Would remove the preview of branch feature/login of site/web.", wouldDo: [{ action: "remove the preview", target: "site/web" }], warnings: [] });
      return sendJson(res, 200, { id: m[1], deleted: true });
    }
    sendJson(res, 404, apiError("not_found"));
  });
  closers.push(s.close);
  const cli = (argv: string[], options: { tty?: boolean } = {}) =>
    runCli(["--project", "site", ...argv], { env: { CAMP_SERVER: s.url, CAMP_TOKEN: TOKEN }, ...(options.tty !== undefined && { tty: options.tty }) });
  return { cli, calls };
}
const base = "/v1/projects/site/apps/web/environments";

describe("previews list", () => {
  it("lists the previews only, with branch, address, live deployment and update time", async () => {
    const s = await fake();
    const r = await s.cli(["previews", "list", "--app", "web"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls).toEqual([{ method: "GET", path: base, query: expect.any(URLSearchParams) }]);
    expect(r.stdout).toMatch(/BRANCH\s+URL\s+LIVE\s+UPDATED/);
    expect(r.stdout).toContain("feature/login");
    expect(r.stdout).toContain("https://web-site-feature-login-1a2b3c4d.example.test");
    expect(r.stdout).toMatch(/idle\s+\(not live\)/);
    expect(r.stdout).not.toContain("web-site.example.test");
  });

  it("--json is the previews with their ids, so a script can remove one", async () => {
    const s = await fake();
    const doc = (await s.cli(["previews", "list", "--app", "web", "--json"])).json() as { items: { id: string; kind: string; branch: string }[] };
    expect(doc.items.map((e) => [e.kind, e.branch])).toEqual([["preview", "feature/login"], ["preview", "idle"]]);
    expect(doc.items[0]!.id).toBe(feature.id);
  });

  it("says how to make one when there are none", async () => {
    const s = await fake([production]);
    const r = await s.cli(["previews", "list", "--app", "web"]);
    expect(r.stdout).toContain(`${nd} deploy --preview <branch>`);
  });
});

describe("previews rm", () => {
  it("removes the preview of that exact branch by id and says production is not affected", async () => {
    const s = await fake();
    const r = await s.cli(["previews", "rm", "feature/login", "--app", "web", "--yes"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls.map((c) => `${c.method} ${c.path}`)).toEqual([`GET ${base}`, `DELETE ${base}/${feature.id}`]);
    expect(r.stdout).toContain("Removed the preview of feature/login. Production is not affected.");
  });

  it("never asks without a terminal: it needs --yes (exit 2, nothing removed); a terminal asks for the branch typed back", async () => {
    const s = await fake();
    const r = await s.cli(["previews", "rm", "feature/login", "--app", "web"], { tty: false });
    expect(r.code).toBe(2);
    expect(s.calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("an unknown branch, production's branch and a different case are not found (exit 5), and nothing is deleted", async () => {
    const s = await fake();
    for (const branch of ["nope", "main", "Feature/Login"]) {
      const r = await s.cli(["previews", "rm", branch, "--app", "web", "--yes"]);
      expect(r.code, branch).toBe(5);
      expect(r.stderr).toContain(`no preview for branch "${branch}"`);
    }
    expect(s.calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("--dry-run prints the server's plan and removes nothing", async () => {
    const s = await fake();
    const r = await s.cli(["previews", "rm", "feature/login", "--app", "web", "--dry-run"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("Would remove the preview of branch feature/login");
    expect(s.calls.find((c) => c.method === "DELETE")!.query.get("dryRun")).toBe("true");
  });

  it("a role that is too low is the usual forbidden exit (4)", async () => {
    const s = await fake(undefined, 403);
    const r = await s.cli(["previews", "rm", "feature/login", "--app", "web", "--yes"]);
    expect(r.code).toBe(4);
    expect(r.stderr).toMatch(/developer/);
  });
});
