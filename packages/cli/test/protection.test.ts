import { afterAll, afterEach, describe, expect, it } from "vitest";
import { brand } from "@onenomad/schema/brand";
import { apiError } from "@onenomad/schema/errors";
import { cleanTempDirs, runCli, sendJson, startFakeServer } from "../src/testing.ts";

// `camp protection`, through the real SDK against a fake server that records every request.

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

const TOKEN = `${brand.tokenPrefix}logintokenforthecli00000001`;
const stamp = "2026-01-01T00:00:00.000Z";
const answer = (over: Record<string, unknown> = {}) => ({ mode: "previews", method: "signin", passwordSet: false, available: true, updatedAt: stamp, ...over });
const plan = { dryRun: true, summary: "Would change the protection of shop.", wouldDo: [{ action: "change deployment protection", target: "shop" }], warnings: [] };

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
  const cli = (argv: string[], opts: { stdinText?: string } = {}) => runCli(["--project", "shop", ...argv], { env: { CAMP_SERVER: s.url, CAMP_TOKEN: TOKEN }, ...opts });
  return { cli, calls };
}

describe("protection show", () => {
  it("says what is covered and how a visitor gets in; --json is the API's answer", async () => {
    const s = await fake(() => [200, answer({ mode: "all", method: "password", passwordSet: true })]);
    const r = await s.cli(["protection", "show"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "GET", path: "/v1/projects/shop/protection" });
    expect(r.stdout).toContain("protection is previews and production (custom domains included), by a shared password");
    expect(r.stdout).toContain("Shared password: saved");
    expect((await s.cli(["protection", "show", "--json"])).json()).toEqual(answer({ mode: "all", method: "password", passwordSet: true }));
  });

  it("says when the server cannot enforce it", async () => {
    const s = await fake(() => [200, answer({ available: false })]);
    expect((await s.cli(["protection", "show"])).stdout).toContain("cannot enforce it yet");
  });
});

describe("protection set", () => {
  it("sends only what was asked", async () => {
    const s = await fake(() => [200, answer({ mode: "all" })]);
    const r = await s.cli(["protection", "set", "--mode", "all"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "PATCH", path: "/v1/projects/shop/protection", body: { mode: "all" } });
    expect(s.calls[0]!.query.get("dryRun")).toBeNull();
  });

  it("reads the password from standard input, never from an argument", async () => {
    const s = await fake(() => [200, answer({ method: "password", passwordSet: true })]);
    const r = await s.cli(["protection", "set", "--mode", "previews", "--method", "password", "--password-stdin"], { stdinText: "correct horse battery\n" });
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]!.body).toEqual({ mode: "previews", method: "password", password: "correct horse battery" });
    expect(r.stdout).not.toContain("correct horse");
  });

  it("plans with --dry-run and changes nothing", async () => {
    const s = await fake(() => [200, plan]);
    const r = await s.cli(["protection", "set", "--mode", "off", "--dry-run"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]!.query.get("dryRun")).toBe("true");
    expect(r.stdout).toContain("Would change the protection of shop.");
  });

  it("refuses a mode that does not exist, and a call that changes nothing, before asking the server", async () => {
    const s = await fake(() => [200, answer()]);
    expect((await s.cli(["protection", "set", "--mode", "everything"])).code).not.toBe(0);
    const none = await s.cli(["protection", "set"]);
    expect(none.code).not.toBe(0);
    expect(none.stderr).toContain("Say what to change");
    expect(s.calls).toHaveLength(0);
  });

  it("shows the server's refusal and its hint", async () => {
    const s = await fake(() => [409, apiError("conflict", { reason: "protection_unavailable" }, { message: "This server cannot enforce deployment protection yet.", hint: "Run the upgrade." })]);
    const r = await s.cli(["protection", "set", "--mode", "previews"]);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("cannot enforce");
  });
});
