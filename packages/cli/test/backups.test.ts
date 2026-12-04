import { afterAll, afterEach, describe, expect, it } from "vitest";
import { apiError } from "@onenomad/schema/errors";
import { brand } from "@onenomad/schema/brand";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { cleanTempDirs, runCli, sendJson, startFakeServer } from "../src/testing.ts";

// `camp backups ...` and `camp db restore`, through the real SDK against a fake server that records every request.

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

const nd = brand.cliCommand;
const TOKEN = `${brand.tokenPrefix}logintokenforthecli00000001`;
const SECRET = "s3-secret-must-not-print-0000000000";
const stamp = "2026-12-04T03:00:00.000Z";
const svcId = newId(idPrefixes.service);
const bakId = newId(idPrefixes.backup);
const backupOf = (over: Record<string, unknown> = {}) => ({
  id: bakId, kind: "service", target: "site/main", serviceId: svcId, sourceVersion: "17", trigger: "schedule", status: "succeeded", startedAt: stamp, finishedAt: stamp, sizeBytes: 43_600_000,
  location: `backups/service/${bakId}.dump`, remote: { status: "uploaded", key: `p/service/${bakId}.dump`, error: null }, error: null, ...over,
});
const settingsOf = (over: Record<string, unknown> = {}) => ({ dailyAt: "03:00", keepDaily: 7, keepWeekly: 4, lastDailyOn: "2026-12-04", offServer: null, ...over });
const offServer = { endpoint: "https://s3.example.test", region: "eu-1", bucket: "my-backups", accessKeyId: "AKIAEXAMPLE", prefix: "nomad", secretSet: true };
const plan = { dryRun: true, summary: "Would do it.", wouldDo: [{ action: "x", target: "site/main" }], warnings: ["Careful."] };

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
  const cli = (argv: string[], opts: { stdinText?: string; tty?: boolean } = {}) => runCli(["--project", "site", ...argv], { env: { CAMP_SERVER: s.url, CAMP_TOKEN: TOKEN }, ...opts });
  return { cli, calls };
}

describe("backups list", () => {
  it("shows target, status, when, size and the off-server state, and passes the filters; --json is the API's page", async () => {
    const body = { items: [backupOf(), backupOf({ id: newId(idPrefixes.backup), kind: "platform", target: "platform", serviceId: null, status: "failed", error: "boom", sizeBytes: null, remote: { status: "none", key: null, error: null } })], nextCursor: null };
    const s = await fake(() => [200, body]);
    const r = await s.cli(["backups", "list", "--kind", "service", "--status", "failed", "--service", svcId]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "GET", path: "/v1/backups" });
    expect(Object.fromEntries(s.calls[0]!.query)).toMatchObject({ kind: "service", status: "failed", service: svcId });
    expect(r.stdout).toMatch(/ID\s+TARGET\s+STATUS\s+WHEN\s+SIZE\s+OFF-SERVER/);
    expect(r.stdout).toContain("site/main");
    expect(r.stdout).toContain("43.6 MB");
    expect(r.stdout).toContain("uploaded");
    expect((await s.cli(["backups", "list", "--json"])).json()).toEqual(body);
  });

  it("refuses an unknown kind or status before sending, and says how to make the first backup", async () => {
    const s = await fake(() => [200, { items: [], nextCursor: null }]);
    expect((await s.cli(["backups", "list", "--kind", "redis"])).code).toBe(2);
    expect((await s.cli(["backups", "list", "--status", "done"])).code).toBe(2);
    expect(s.calls).toHaveLength(0);
    expect((await s.cli(["backups", "list"])).stdout).toContain(`${nd} backups run`);
  });

  it("is exit 4 for someone who is not the owner", async () => {
    const s = await fake(() => [403, apiError("forbidden", { reason: "owner_only", needs: "owner" })]);
    expect((await s.cli(["backups", "list"])).code).toBe(4);
  });
});

describe("backups run, get and rm", () => {
  it("runs all, or one target, and a dry run shows the plan", async () => {
    const s = await fake((c) => (c.query.get("dryRun") ? [200, plan] : [202, { items: [backupOf({ status: "running", sizeBytes: null, location: null })] }]));
    const r = await s.cli(["backups", "run"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "POST", path: "/v1/backups/run", body: {} });
    expect(r.stdout).toContain(`Started site/main: ${bakId}`);
    await s.cli(["backups", "run", "platform"]);
    expect(s.calls[1]!.body).toEqual({ target: "platform" });
    expect((await s.cli(["backups", "run", "--dry-run"])).code).toBe(0);
    expect(s.calls[2]!.query.get("dryRun")).toBe("true");
  });

  it("shows one backup, and says when the off-server copy failed", async () => {
    const s = await fake(() => [200, backupOf({ remote: { status: "failed", key: null, error: "the bucket answered 403" } })]);
    const r = await s.cli(["backups", "get", bakId]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "GET", path: `/v1/backups/${bakId}` });
    expect(r.stdout).toContain("off-server copy FAILED: the bucket answered 403");
  });

  it("deletes only with --yes when there is no terminal, and a dry run deletes nothing", async () => {
    const s = await fake((c) => [200, c.query.get("dryRun") ? plan : { id: bakId, deleted: true }]);
    const refused = await s.cli(["backups", "rm", bakId]);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("--yes");
    expect(s.calls).toHaveLength(0);
    expect((await s.cli(["backups", "rm", bakId, "--dry-run"])).code).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "DELETE" });
    expect(s.calls[0]!.query.get("dryRun")).toBe("true");
    const r = await s.cli(["backups", "rm", bakId, "--yes"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[1]).toMatchObject({ method: "DELETE", path: `/v1/backups/${bakId}` });
    expect(s.calls[1]!.query.get("dryRun")).toBeNull();
  });
});

describe("backups settings", () => {
  it("shows them with no flags, and never a secret", async () => {
    const s = await fake(() => [200, settingsOf({ offServer })]);
    const r = await s.cli(["backups", "settings"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls).toHaveLength(1);
    expect(r.stdout).toContain("Daily at 03:00");
    expect(r.stdout).toContain("my-backups");
    expect(r.stdout).toContain("never shown");
  });

  it("changes the time and retention", async () => {
    const s = await fake(() => [200, settingsOf({ dailyAt: "04:30", keepDaily: 14 })]);
    const r = await s.cli(["backups", "settings", "--daily-at", "04:30", "--keep-daily", "14", "--keep-weekly", "2"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "PATCH", path: "/v1/backups/settings", body: { dailyAt: "04:30", keepDaily: 14, keepWeekly: 2 } });
    expect((await s.cli(["backups", "settings", "--keep-daily", "many"])).code).toBe(2);
  });

  it("sets the S3 target, taking the secret from standard input only, and never prints it", async () => {
    const s = await fake((c) => [200, c.method === "GET" ? settingsOf() : settingsOf({ offServer })]);
    const r = await s.cli(["backups", "settings", "--s3-endpoint", "https://s3.example.test", "--s3-bucket", "my-backups", "--s3-access-key", "AKIAEXAMPLE", "--s3-region", "eu-1", "--s3-prefix", "nomad", "--s3-secret-stdin"], { stdinText: `${SECRET}\n` });
    expect(r.code, r.stderr).toBe(0);
    const patch = s.calls.find((c) => c.method === "PATCH")!;
    expect(patch.body).toEqual({ offServer: { endpoint: "https://s3.example.test", bucket: "my-backups", accessKeyId: "AKIAEXAMPLE", region: "eu-1", prefix: "nomad", secretAccessKey: SECRET } });
    expect(r.stdout + r.stderr).not.toContain(SECRET);
    expect(r.stdout).toContain(`${nd} backups test-target`);
  });

  it("changes one field of a saved target and keeps its secret; refuses a half-given new one; removes it with --no-s3", async () => {
    const s = await fake((c) => [200, c.method === "GET" ? settingsOf({ offServer }) : settingsOf()]);
    await s.cli(["backups", "settings", "--s3-bucket", "other-bucket"]);
    expect(s.calls.find((c) => c.method === "PATCH")!.body).toEqual({ offServer: { endpoint: "https://s3.example.test", bucket: "other-bucket", accessKeyId: "AKIAEXAMPLE", region: "eu-1", prefix: "nomad" } });
    const bare = await fake((c) => [200, c.method === "GET" ? settingsOf() : settingsOf()]);
    expect((await bare.cli(["backups", "settings", "--s3-bucket", "b"])).code).toBe(2);
    expect(bare.calls.some((c) => c.method === "PATCH")).toBe(false);
    expect((await s.cli(["backups", "settings", "--no-s3", "--s3-bucket", "b"])).code).toBe(2);
    await s.cli(["backups", "settings", "--no-s3"]);
    expect(s.calls.filter((c) => c.method === "PATCH").at(-1)!.body).toEqual({ offServer: null });
  });
});

describe("backups test-target", () => {
  it("says it worked", async () => {
    const s = await fake(() => [200, { ok: true, error: null }]);
    const r = await s.cli(["backups", "test-target"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "POST", path: "/v1/backups/settings/test-target" });
  });
  it("is exit 7 with the reason when the bucket refuses, and exit 11 with no target saved", async () => {
    const bad = await fake(() => [200, { ok: false, error: "The bucket answered 403" }]);
    const r = await bad.cli(["backups", "test-target"]);
    expect(r.code).toBe(7);
    expect(r.stderr).toContain("The bucket answered 403");
    const none = await fake(() => [409, apiError("conflict", { reason: "no_backup_target" })]);
    expect((await none.cli(["backups", "test-target"])).code).toBe(11);
  });
});

describe("db restore", () => {
  const path = "/v1/projects/site/services/main/restore";
  const handler = (c: Call): [number, unknown] => [200, c.query.get("dryRun") ? plan : { id: svcId, backup: bakId, restored: true, durationMs: 2300, note: "One transaction." }];

  it("asks the server first (a dry run), needs --yes without a terminal, and restores", async () => {
    const s = await fake(handler);
    const refused = await s.cli(["db", "restore", "main", "--backup", bakId]);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("--yes");
    expect(s.calls).toHaveLength(1); // the dry run only: it would have refused a bad backup first
    expect(s.calls[0]).toMatchObject({ method: "POST", path, body: { backup: bakId } });
    expect(s.calls[0]!.query.get("dryRun")).toBe("true");

    const r = await s.cli(["db", "restore", "main", "--backup", bakId, "--yes"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls.at(-1)!.query.get("dryRun")).toBeNull();
    expect(r.stdout).toContain(`Restored main from ${bakId} in 2.3 s`);
  });

  it("with --dry-run prints the plan and restores nothing; the backup option is required; a refused backup is exit 11", async () => {
    const s = await fake(handler);
    const r = await s.cli(["db", "restore", "main", "--backup", bakId, "--dry-run"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("Would do it.");
    expect(s.calls).toHaveLength(1);
    expect((await s.cli(["db", "restore", "main"])).code).toBe(2);
    const refused = await fake(() => [409, apiError("conflict", { reason: "backup_unusable" })]);
    expect((await refused.cli(["db", "restore", "main", "--backup", bakId, "--yes"])).code).toBe(11);
    expect(refused.calls).toHaveLength(1);
  });
});
