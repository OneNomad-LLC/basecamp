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

describe("server update", () => {
  interface Call { method: string; path: string; query: URLSearchParams; body: unknown }
  async function server(handler: (c: Call) => [number, unknown]) {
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
    return { calls, cli: (argv: string[]) => runCli(argv, { env: { CAMP_SERVER: s.url, CAMP_TOKEN: TOKEN } }) };
  }
  const T = "2026-12-07T10:00:00.000Z";
  const release = (version: string, notes: string, breaking = false) => ({ version, publishedAt: T, notes, url: `https://github.com/OneNomad-LLC/basecamp/releases/tag/v${version}`, prerelease: false, breaking });
  const idle = { state: "none", version: null, requestedAt: null, startedAt: null, finishedAt: null, exitCode: null, code: null, message: null, notPickedUp: false, log: [] };
  const state = (over: Record<string, unknown> = {}) => ({
    version: "0.2.0", checkAutomatically: true, updateAutomatically: false, checkedAt: T, checkError: null, releases: [release("0.2.1", "Fixes.")], breaking: false,
    canUpdate: true, command: "sudo camp-admin upgrade --version 0.2.1", update: idle, host: { behind: false, finishing: false, command: null }, ...over,
  });
  const plan = { dryRun: true, summary: "Would update the server from 0.2.0 to 0.2.1.", wouldDo: [{ action: "update the server", target: "0.2.1" }], warnings: [] };

  it("shows the version, the newer release and the switches; --json is the state", async () => {
    const s = await server(() => [200, state()]);
    const r = await s.cli(["server", "update"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls).toMatchObject([{ method: "GET", path: "/v1/server/update" }]);
    expect(r.stdout).toContain("Server 0.2.0. Last checked 2026-12-07T10:00:00.000Z.");
    expect(r.stdout).toContain("Version 0.2.1 is available");
    expect(r.stdout).toContain("Check automatically: on. Update automatically: off.");
    expect(r.stdout).not.toContain("BREAKING");
    expect((await s.cli(["server", "update", "--json"])).json()).toEqual(state());
  });

  it("warns about breaking changes with the notes of each breaking release, and shows the command when the server has no updater", async () => {
    const releases = [release("1.0.0", "Stable.", true), release("0.3.0", "## Breaking changes\n- The config file moved.", true), release("0.2.1", "Fixes.")];
    const s = await server(() => [200, state({ releases, breaking: true, canUpdate: false, command: "sudo camp-admin upgrade --version 1.0.0" })]);
    const r = await s.cli(["server", "update"]);
    expect(r.stdout).toContain("BREAKING CHANGES in 1.0.0, 0.3.0. Read the notes before updating:");
    expect(r.stdout).toContain("- The config file moved.");
    expect(r.stdout).not.toContain("Fixes.");
    expect(r.stdout).toContain("This server has no updater, so the update is run on the server: `sudo camp-admin upgrade --version 1.0.0`");
  });

  it("shows how the last update went, with the end of the log when it failed", async () => {
    const update = { ...idle, state: "failed", version: "0.2.1", exitCode: 31, code: "health_check_failed", message: "The old version is back.", log: ["pulling", "starting", "no answer on /healthz"] };
    const s = await server(() => [200, state({ update })]);
    const r = await s.cli(["server", "update"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Update to 0.2.1: failed (exit 31, health_check_failed). The old version is back.");
    expect(r.stdout).toContain("  no answer on /healthz");
  });

  it("check asks now, and exits 7 when GitHub could not be asked", async () => {
    const ok = await server(() => [200, state()]);
    const r = await ok.cli(["server", "update", "check"]);
    expect(r.code, r.stderr).toBe(0);
    expect(ok.calls).toMatchObject([{ method: "POST", path: "/v1/server/update/check" }]);
    expect(r.stdout).toContain("Version 0.2.1 is available");

    const down = await server(() => [200, state({ checkError: "GitHub could not be reached." })]);
    const failed = await down.cli(["server", "update", "check"]);
    expect(failed.code).toBe(exitCodes.operationFailed);
    expect(failed.stderr).toContain("The check failed: GitHub could not be reached.");
    expect(failed.stdout).toContain("Version 0.2.1 is available"); // the last good result is still shown
  });

  it("apply starts the newest, or --to a version, sends --accept-breaking only when given, and --dry-run changes nothing", async () => {
    const s = await server((c) => [c.query.get("dryRun") ? 200 : 202, c.query.get("dryRun") ? plan : state({ update: { ...idle, state: "requested", version: "0.2.1", requestedAt: T } })]);
    const r = await s.cli(["server", "update", "apply"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("The update to 0.2.1 is requested.");
    await s.cli(["server", "update", "apply", "--to", "0.2.1", "--accept-breaking"]);
    const dry = await s.cli(["server", "update", "apply", "--dry-run"]);
    expect(dry.stdout).toContain("Would update the server from 0.2.0 to 0.2.1.");
    expect(s.calls.map((c) => [c.method, c.path, c.query.get("dryRun"), c.body])).toEqual([
      ["POST", "/v1/server/update/start", null, {}],
      ["POST", "/v1/server/update/start", null, { version: "0.2.1", acceptBreaking: true }],
      ["POST", "/v1/server/update/start", "true", {}],
    ]);
  });

  it("apply exits 11 with the server's reason: breaking changes not accepted, and a server without an updater, with the command to run there", async () => {
    const breaking = await server(() => [409, apiError("conflict", { reason: "update_breaking", versions: ["0.3.0"] }, { message: "The update to 0.3.1 has breaking changes (in 0.3.0).", hint: "Read the notes of those releases, then start the update again with `acceptBreaking: true` (`--accept-breaking`)." })]);
    const r = await breaking.cli(["server", "update", "apply"]);
    expect(r.code).toBe(exitCodes.conflict);
    expect(r.stderr).toContain("breaking changes (in 0.3.0)");
    expect(r.stderr).toContain("--accept-breaking");

    const none = await server(() => [409, apiError("conflict", { reason: "update_no_updater" }, { message: "This server has no updater, so an update cannot be started from here.", hint: "Run it on the server: `sudo camp-admin upgrade --version 0.2.1`." })]);
    const n = await none.cli(["server", "update", "apply"]);
    expect(n.code).toBe(exitCodes.conflict);
    expect(n.stderr).toContain("sudo camp-admin upgrade --version 0.2.1");
  });

  it("changes the switches with --auto and --check-automatically, and refuses anything but on or off", async () => {
    const s = await server((c) => [200, state({ updateAutomatically: (c.body as { updateAutomatically?: boolean }).updateAutomatically ?? false, checkAutomatically: (c.body as { checkAutomatically?: boolean }).checkAutomatically ?? true })]);
    const on = await s.cli(["server", "update", "--auto", "on"]);
    expect(on.code, on.stderr).toBe(0);
    expect(on.stdout).toContain("Check automatically: on. Update automatically: on.");
    await s.cli(["server", "update", "--check-automatically", "off", "--auto", "off"]);
    expect(s.calls.map((c) => [c.method, c.path, c.body])).toEqual([
      ["PATCH", "/v1/server/update", { updateAutomatically: true }],
      ["PATCH", "/v1/server/update", { updateAutomatically: false, checkAutomatically: false }],
    ]);
    const bad = await s.cli(["server", "update", "--auto", "yes"]);
    expect(bad.code).toBe(exitCodes.usage);
    expect(s.calls).toHaveLength(2);
  });

  it("exits 4 for anyone but the owner, and documents itself", async () => {
    const s = await server(() => [403, apiError("forbidden", { reason: "owner_only", needs: "owner" })]);
    expect((await s.cli(["server", "update"])).code).toBe(exitCodes.forbidden);
    const help = await runCli(["server", "update", "apply", "--help"], { env: {} });
    expect(help.stdout).toContain("sudo camp-admin upgrade --version <version>");
    expect(help.stdout).toContain("--accept-breaking");
    expect((await runCli(["server", "update", "--help"], { env: {} })).stdout).toContain("anonymous request to GitHub");
  });
});
