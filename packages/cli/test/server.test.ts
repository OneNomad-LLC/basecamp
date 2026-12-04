import { afterAll, afterEach, describe, expect, it } from "vitest";
import { apiError } from "@onenomad/schema/errors";
import { brand } from "@onenomad/schema/brand";
import { exitCodes } from "../src/errors.ts";
import { cleanTempDirs, runCli, sendJson, startFakeServer } from "../src/testing.ts";

// `camp server doctor`, through the real SDK against a fake server.

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

const TOKEN = `${brand.tokenPrefix}logintokenforthecli00000001`;
const report = (checks: { name: string; status: string; message: string; fix: string | null }[]) => ({
  ok: !checks.some((c) => c.status === "fail"), version: "0.1.0", checkedAt: "2026-12-04T12:00:00.000Z", checks,
});
const good = { name: "disk", status: "ok", message: "40.0 GB of 100.0 GB on the data folder's disk free (40%).", fix: null };
const warn = { name: "backup", status: "warn", message: "The platform's database has never been backed up.", fix: "Run `camp backups run platform`." };
const bad = { name: "docker", status: "fail", message: "Could not check this: connect ENOENT", fix: "Start Docker." };

async function fake(status: number, body: unknown) {
  const calls: { method: string; path: string }[] = [];
  const s = await startFakeServer(async (req, res) => { calls.push({ method: req.method ?? "", path: new URL(req.url ?? "/", "http://x").pathname }); sendJson(res, status, body); });
  closers.push(s.close);
  return { calls, cli: (argv: string[]) => runCli(argv, { env: { CAMP_SERVER: s.url, CAMP_TOKEN: TOKEN } }) };
}

describe("server doctor", () => {
  it("prints each check with its fix, says everything is fine, and exits 0 with only warnings", async () => {
    const s = await fake(200, report([good, warn]));
    const r = await s.cli(["server", "doctor"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls).toEqual([{ method: "GET", path: "/v1/server/doctor" }]);
    expect(r.stdout).toContain("ok    disk: 40.0 GB of 100.0 GB");
    expect(r.stdout).toContain("WARN  backup: The platform's database has never been backed up.");
    expect(r.stdout).toContain("fix: Run `camp backups run platform`.");
    expect(r.stdout).toContain("Nothing failed; 1 warning.");
  });

  it("exits 7 when a check failed, still printing the whole report, and --json is the report", async () => {
    const body = report([good, bad]);
    const s = await fake(200, body);
    const text = await s.cli(["server", "doctor"]);
    expect(text.code).toBe(exitCodes.operationFailed);
    expect(text.stdout).toContain("FAIL  docker: Could not check this: connect ENOENT");
    expect(text.stderr).toContain("1 of 2 checks failed: docker.");
    const json = await s.cli(["server", "doctor", "--json"]);
    expect(json.code).toBe(exitCodes.operationFailed);
    expect(json.json()).toEqual(body);
  });

  it("exits 4 for anyone but the owner", async () => {
    const s = await fake(403, apiError("forbidden", { reason: "owner_only", needs: "owner" }));
    const r = await s.cli(["server", "doctor"]);
    expect(r.code).toBe(exitCodes.forbidden);
  });

  it("documents itself: the checks, the exit code and the fallback for a server that is down", async () => {
    const r = await runCli(["server", "doctor", "--help"], { env: {} });
    expect(r.stdout).toMatch(/Exits 7 when any check failed/);
    expect(r.stdout).toContain("camp-admin doctor");
  });
});
