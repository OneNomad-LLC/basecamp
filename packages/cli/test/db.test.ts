import { afterAll, afterEach, describe, expect, it } from "vitest";
import { apiError } from "@onenomad/schema/errors";
import { brand } from "@onenomad/schema/brand";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { cleanTempDirs, runCli, sendJson, startFakeServer } from "../src/testing.ts";

// `camp db`, through the real SDK against a fake server that records every request.

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

const nd = brand.cliCommand;
const TOKEN = `${brand.tokenPrefix}logintokenforthecli00000001`;
const stamp = "2026-01-01T00:00:00.000Z";
const svcId = newId(idPrefixes.service);
const appId = newId(idPrefixes.app);
const PASSWORD = "do-not-print-me-0000000000000000";
const actor = { type: "user", userId: newId(idPrefixes.user), label: "a@example.com" };
const projId = newId(idPrefixes.project);
const attachment = { appId, app: "web", projectId: projId, project: "site", variable: "DATABASE_URL", environments: ["production", "preview"], sensitive: true };
const serviceOf = (over: Record<string, unknown> = {}) => ({
  id: svcId, projects: [{ id: projId, slug: "site", name: "Site" }], kind: "postgres", name: "Main", slug: "main", version: "18", status: "running", statusReason: null, memoryMb: 256,
  extensions: [], publicAccess: false, attachments: [attachment], createdAt: stamp, updatedAt: stamp, updatedBy: actor, ...over,
});
const connection = (over: Record<string, unknown> = {}) => ({ host: "main", port: 5432, database: "app", user: "app", password: PASSWORD, url: `postgresql://app:${PASSWORD}@main:5432/app`, publicUrl: null, ...over });
const plan = { dryRun: true, summary: "Would do it.", wouldDo: [{ action: "x", target: "site/main" }], warnings: [] };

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

const base = "/v1/storage/services";

describe("db list", () => {
  it("shows name, kind, status, memory, public access and what it is attached to; --json is the API's list", async () => {
    const services = [serviceOf(), serviceOf({ id: newId(idPrefixes.service), slug: "old", version: "16", status: "failed", attachments: [], publicAccess: true })];
    const s = await fake(() => [200, { services, buckets: [] }]);
    const r = await s.cli(["db", "list"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "GET", path: "/v1/storage" });
    expect(s.calls[0]!.query.get("project")).toBe("site"); // --project narrows the list
    expect(r.stdout).toMatch(/NAME\s+KIND\s+STATUS\s+MEMORY\s+PUBLIC\s+CONNECTED TO/);
    expect(r.stdout).toContain("postgres 18");
    expect(r.stdout).toContain("site/web (DATABASE_URL)");
    expect((await s.cli(["db", "list", "--json"])).json()).toEqual({ items: services });
  });

  it("says how to make the first one", async () => {
    const s = await fake(() => [200, { services: [], buckets: [] }]);
    expect((await s.cli(["db", "list"])).stdout).toContain(`${nd} db create`);
  });
});

describe("db create", () => {
  it("sends the name, and the version and memory when given, and says it is being made", async () => {
    const s = await fake(() => [202, serviceOf({ status: "creating", attachments: [] })]);
    const r = await s.cli(["db", "create", "Main", "--major", "17", "--memory", "512"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "POST", path: base, body: { kind: "postgres", name: "Main", version: "17", memoryMb: 512 } });
    expect(r.stdout).toContain("Creating main");
    expect(r.stdout).toContain(`${nd} db attach main --app`);
    await s.cli(["db", "create", "Main"]);
    expect(s.calls[1]!.body).toEqual({ kind: "postgres", name: "Main" });
  });

  it("makes a Redis with --kind redis, which sends the kind and no version or memory of its own", async () => {
    const s = await fake(() => [202, serviceOf({ kind: "redis", name: "Cache", slug: "cache", version: "9", memoryMb: 128, status: "creating", attachments: [] })]);
    const r = await s.cli(["db", "create", "Cache", "--kind", "redis"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]!.body).toEqual({ kind: "redis", name: "Cache" });
    expect(r.stdout).toContain("Creating cache (redis 9)");
  });

  it("sends --extension vector, and says the database has it", async () => {
    const s = await fake(() => [202, serviceOf({ status: "creating", attachments: [], extensions: ["vector"] })]);
    const r = await s.cli(["db", "create", "Main", "--extension", "vector"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]!.body).toEqual({ kind: "postgres", name: "Main", extensions: ["vector"] });
    expect(r.stdout).toContain("Creating main (postgres 18 with vector)");
    expect((await s.cli(["db", "create", "x", "--extension", "postgis"])).code).toBe(2);
    expect(s.calls).toHaveLength(1);
  });

  it("refuses a bad memory or an unknown kind before sending; a dry run shows the plan; a name clash is exit 11", async () => {
    const s = await fake((c) => (c.query.get("dryRun") ? [200, plan] : [409, apiError("conflict", { reason: "too_many_services" })]));
    expect((await s.cli(["db", "create", "x", "--memory", "10"])).code).toBe(2);
    expect((await s.cli(["db", "create", "x", "--kind", "mysql"])).code).toBe(2);
    expect(s.calls).toHaveLength(0);
    expect((await s.cli(["db", "create", "x", "--dry-run"])).code).toBe(0);
    expect(s.calls[0]!.query.get("dryRun")).toBe("true");
    expect((await s.cli(["db", "create", "x"])).code).toBe(11);
  });
});

describe("db get", () => {
  it("prints the connection string for someone who may read it, and says why not for someone who may not", async () => {
    const withIt = await fake(() => [200, { ...serviceOf({ publicAccess: true }), connection: connection({ publicUrl: "postgresql://app:p@srv:41000/app?sslmode=require" }) }]);
    const r = await withIt.cli(["db", "get", "main"]);
    expect(r.code, r.stderr).toBe(0);
    expect(withIt.calls[0]).toMatchObject({ method: "GET", path: `${base}/main` });
    expect(r.stdout).toContain(`postgresql://app:${PASSWORD}@main:5432/app`);
    expect(r.stdout).toContain("sslmode=require");
    expect(r.stdout).toContain("Connected to: site/web as DATABASE_URL");
    const without = await fake(() => [200, { ...serviceOf(), connection: null }]);
    const r2 = await without.cli(["db", "get", "main"]);
    expect(r2.stdout).not.toContain(PASSWORD);
    expect(r2.stdout).toContain("secrets:read");
    expect((await fake(() => [404, apiError("not_found")]).then((f) => f.cli(["db", "get", "nope"]))).code).toBe(5);
  });
});

describe("db attach and detach", () => {
  it("attaches with the default variable or --as, and prints the next-deploy note", async () => {
    const s = await fake(() => [201, { service: serviceOf(), attachment, appliesOnNextDeploy: true, note: "This takes effect on the app's next deploy." }]);
    const r = await s.cli(["db", "attach", "main", "--app", "web"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "POST", path: `${base}/main/attachments`, body: { app: "web", project: "site" } });
    expect(r.stdout).toContain("next deploy");
    await s.cli(["db", "attach", "main", "--app", "web", "--as", "PG_URL", "--environments", "production", "--not-secret"]);
    expect(s.calls[1]!.body).toEqual({ app: "web", project: "site", variable: "PG_URL", environments: ["production"], sensitive: false });
    expect((await s.cli(["db", "attach", "main", "--app", "web", "--environments", "staging"])).code).toBe(2);
    expect((await s.cli(["db", "attach", "main"])).code).toBe(2); // --app is required
  });

  it("detaches, and a dry run changes nothing; a variable clash is exit 11", async () => {
    const s = await fake((c) => [200, c.query.get("dryRun") ? plan : { id: svcId, appId, detached: true, appliesOnNextDeploy: true, note: "next deploy" }]);
    const r = await s.cli(["db", "detach", "main", "--app", "web"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "DELETE", path: `${base}/main/attachments/web` });
    expect(s.calls[0]!.query.get("project")).toBe("site");
    expect((await s.cli(["db", "detach", "main", "--app", "web", "--dry-run"])).code).toBe(0);
    expect(s.calls[1]!.query.get("dryRun")).toBe("true");
    const clash = await fake(() => [409, apiError("conflict", { reason: "variable_taken" })]);
    expect((await clash.cli(["db", "attach", "main", "--app", "web"])).code).toBe(11);
  });
});

describe("db rm", () => {
  const handler = (c: Call): [number, unknown] => [200, c.query.get("dryRun") ? plan : { id: svcId, deleted: true }];

  it("needs --yes without a terminal and calls nothing without it", async () => {
    const s = await fake(handler);
    const r = await s.cli(["db", "rm", "main"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--yes");
    expect(s.calls).toHaveLength(0);
  });

  it("deletes with --yes; --dry-run shows the plan; an unknown name is exit 5", async () => {
    const s = await fake(handler);
    const r = await s.cli(["db", "rm", "main", "--yes"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "DELETE", path: `${base}/main` });
    expect(r.stdout).toContain("Deleted main");
    expect((await s.cli(["db", "rm", "main", "--dry-run"])).code).toBe(0);
    expect(s.calls[1]!.query.get("dryRun")).toBe("true");
    expect((await (await fake(() => [404, apiError("not_found")])).cli(["db", "rm", "main", "--yes"])).code).toBe(5);
  });
});

describe("db update, restart and public", () => {
  it("changes the memory, restarts, and says the connections drop", async () => {
    const s = await fake(() => [202, serviceOf({ status: "creating", memoryMb: 512 })]);
    const u = await s.cli(["db", "update", "main", "--memory", "512"]);
    expect(u.code, u.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "PATCH", path: `${base}/main`, body: { memoryMb: 512 } });
    expect(u.stdout).toContain("connections drop");
    const r = await s.cli(["db", "restart", "main"]);
    expect(s.calls[1]).toMatchObject({ method: "POST", path: `${base}/main/restart` });
    expect(r.stdout).toContain("Restarting main");
    expect((await s.cli(["db", "update", "main"])).code).toBe(2);
  });

  it("turns public access on or off and prints the warning; the owner-only refusal is exit 4", async () => {
    const s = await fake(() => [202, { service: serviceOf({ publicAccess: true }), warning: "Anyone on the internet can now reach this database's port." }]);
    const r = await s.cli(["db", "public", "main", "--on"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "POST", path: `${base}/main/public-access`, body: { enabled: true } });
    expect(r.stdout).toContain("Warning: Anyone on the internet");
    await s.cli(["db", "public", "main", "--off"]);
    expect(s.calls[1]!.body).toEqual({ enabled: false });
    expect((await s.cli(["db", "public", "main"])).code).toBe(2);
    expect((await s.cli(["db", "public", "main", "--on", "--off"])).code).toBe(2);
    const refused = await fake(() => [403, apiError("forbidden", { reason: "owner_only", needs: "owner" })]);
    expect((await refused.cli(["db", "public", "main", "--on"])).code).toBe(4);
  });
});

describe("db psql", () => {
  it("prints the psql command for a database with public access", async () => {
    const url = "postgresql://app:p@srv:41000/app?sslmode=require";
    const s = await fake(() => [200, { ...serviceOf({ publicAccess: true }), connection: connection({ publicUrl: url }) }]);
    const r = await s.cli(["db", "psql", "main"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain(`psql "${url}"`);
    expect((await s.cli(["db", "psql", "main", "--json"])).json()).toEqual({ publicUrl: url, command: `psql "${url}"` });
  });

  it("says psql is for Postgres when the service is a Redis, and prints no secret", async () => {
    const s = await fake(() => [200, { ...serviceOf({ kind: "redis", slug: "cache", version: "9" }), connection: connection({ user: "default", url: `redis://default:${PASSWORD}@cache:6379` }) }]);
    const r = await s.cli(["db", "psql", "cache"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("psql is for Postgres");
    expect(r.stderr).toContain("REDIS_URL");
    expect(r.stdout + r.stderr).not.toContain(PASSWORD);
  });

  it("explains a private database, and one whose connection the caller may not read", async () => {
    const priv = await fake(() => [200, { ...serviceOf(), connection: connection() }]);
    const r = await priv.cli(["db", "psql", "main"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("private");
    expect(r.stderr).toContain(`${nd} db public main --on`);
    expect(r.stdout + r.stderr).not.toContain(PASSWORD);
    const hidden = await fake(() => [200, { ...serviceOf(), connection: null }]);
    const h = await hidden.cli(["db", "psql", "main"]);
    expect(h.code).toBe(2);
    expect(h.stderr).toContain("secrets:read");
  });
});
