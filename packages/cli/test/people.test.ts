import { afterAll, afterEach, describe, expect, it } from "vitest";
import { brand } from "@onenomad/schema/brand";
import { apiError } from "@onenomad/schema/errors";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { cleanTempDirs, runCli, sendJson, startFakeServer } from "../src/testing.ts";

// `camp invites`, `camp members` and `camp users`, through the real SDK against a fake server that records every request.

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

const nd = brand.cliCommand;
const TOKEN = `${brand.tokenPrefix}logintokenforthecli00000001`;
const stamp = "2026-01-01T00:00:00.000Z";
const inviteId = newId(idPrefixes.invite);
const userId = newId(idPrefixes.user);
const projectId = newId(idPrefixes.project);
const plan = { dryRun: true, summary: "Would do it.", wouldDo: [{ action: "do", target: "it" }], warnings: [] };

const inviteOf = (over: Record<string, unknown> = {}) => ({
  id: inviteId, email: "alice@example.com", projects: [{ project: { id: projectId, slug: "shop", name: "Shop" }, role: "developer" }],
  createdBy: { id: userId, email: "owner@example.com" }, createdAt: stamp, expiresAt: "2026-01-08T00:00:00.000Z", ...over,
});
const link = "http://nomad.test/invite#token=SECRETSECRETSECRET";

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
  const cli = (argv: string[]) => runCli(argv, { env: { CAMP_SERVER: s.url, CAMP_TOKEN: TOKEN } });
  return { cli, calls };
}

describe("invites create", () => {
  it("sends the email and the project with its role, and prints the link once with how to revoke it", async () => {
    const s = await fake(() => [201, { ...inviteOf(), link }]);
    const r = await s.cli(["invites", "create", "alice@example.com", "--project", "shop", "--role", "developer"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "POST", path: "/v1/invites", body: { email: "alice@example.com", projects: [{ project: "shop", role: "developer" }] } });
    expect(r.stdout).toContain("Invited alice@example.com to shop as developer.");
    expect(r.stdout).toContain(link);
    expect(r.stdout).toContain(`${nd} invites revoke ${inviteId}`);
    expect(r.stderr).toContain("shown only this once");
  });

  it("takes several projects with --on, and gives the whole answer with --json", async () => {
    const body = { ...inviteOf(), link };
    const s = await fake(() => [201, body]);
    const r = await s.cli(["invites", "create", "alice@example.com", "--on", "shop=developer", "--on", "blog=viewer", "--json"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]!.body).toMatchObject({ projects: [{ project: "shop", role: "developer" }, { project: "blog", role: "viewer" }] });
    expect(r.json()).toMatchObject({ id: inviteId, link, linkShownOnce: true });
  });

  it("refuses a bad role or no project before sending anything", async () => {
    const s = await fake(() => [201, { ...inviteOf(), link }]);
    for (const argv of [["--on", "shop=boss"], ["--on", "shop"], ["--on", "=viewer"], []]) {
      const r = await s.cli(["invites", "create", "alice@example.com", ...argv]);
      expect(r.code, argv.join(" ")).toBe(2);
    }
    expect(s.calls).toHaveLength(0);
  });

  it("with --dry-run asks the server for a plan and prints it", async () => {
    const s = await fake(() => [200, plan]);
    const r = await s.cli(["invites", "create", "alice@example.com", "--on", "shop=viewer", "--dry-run"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]!.query.get("dryRun")).toBe("true");
    expect(r.stdout).toContain("Would do it.");
  });

  it("exits 4 when an admin asks for the admin role", async () => {
    const s = await fake(() => [403, apiError("forbidden", { reason: "owner_only", needs: "owner" })]);
    const r = await s.cli(["invites", "create", "alice@example.com", "--on", "shop=admin"]);
    expect(r.code).toBe(4);
    expect(r.stderr).toContain("owner");
  });
});

describe("invites list and revoke", () => {
  it("lists the waiting invites without any link", async () => {
    const s = await fake(() => [200, { items: [inviteOf()] }]);
    const r = await s.cli(["invites", "list"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/EMAIL\s+PROJECTS\s+ID\s+EXPIRES\s+BY/);
    expect(r.stdout).toMatch(/alice@example\.com\s+shop:developer/);
    expect(r.stdout).not.toContain("SECRET");
  });

  it("says so when none are waiting", async () => {
    const s = await fake(() => [200, { items: [] }]);
    expect((await s.cli(["invites", "list"])).stdout).toContain("No invites are waiting");
  });

  it("revokes by id, refuses something that is not an id, and supports --dry-run", async () => {
    const s = await fake((c) => (c.query.get("dryRun") ? [200, plan] : [200, { id: inviteId, deleted: true }]));
    const r = await s.cli(["invites", "revoke", inviteId]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "DELETE", path: `/v1/invites/${inviteId}` });
    expect(r.stdout).toContain("no longer works");
    expect((await s.cli(["invites", "revoke", "alice"])).code).toBe(2);
    expect((await s.cli(["invites", "revoke", inviteId, "--dry-run"])).stdout).toContain("Would do it.");
  });
});

describe("members", () => {
  const member = { user: { id: userId, email: "alice@example.com" }, role: "developer", createdAt: stamp };

  it("lists a project's members", async () => {
    const s = await fake(() => [200, { items: [member] }]);
    const r = await s.cli(["members", "list", "--project", "shop"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "GET", path: "/v1/projects/shop/members" });
    expect(r.stdout).toMatch(/alice@example\.com\s+developer/);
  });

  it("sets a role by email, URL-encoded, and refuses a role that does not exist before sending", async () => {
    const s = await fake(() => [200, { ...member, role: "viewer" }]);
    const r = await s.cli(["members", "set", "alice@example.com", "viewer", "--project", "shop"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "PATCH", path: "/v1/projects/shop/members/alice%40example.com", body: { role: "viewer" } });
    expect(r.stdout).toContain("alice@example.com is viewer on shop");
    expect((await s.cli(["members", "set", "alice@example.com", "boss", "--project", "shop"])).code).toBe(2);
    expect(s.calls).toHaveLength(1);
  });

  it("removes only with --yes when there is no terminal, and with --dry-run asks for the plan", async () => {
    const s = await fake((c) => (c.query.get("dryRun") ? [200, plan] : [200, { id: userId, deleted: true }]));
    const refused = await s.cli(["members", "rm", "alice@example.com", "--project", "shop"]);
    expect(refused.code).toBe(2);
    expect(s.calls).toHaveLength(0);
    const r = await s.cli(["members", "rm", "alice@example.com", "--project", "shop", "--yes"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "DELETE" });
    expect(r.stdout).toContain("Removed alice@example.com from shop");
    expect((await s.cli(["members", "rm", "alice@example.com", "--project", "shop", "--dry-run"])).stdout).toContain("Would do it.");
  });

  it("exits 4 when an admin tries to touch an admin", async () => {
    const s = await fake(() => [403, apiError("forbidden", { reason: "owner_only", needs: "owner" })]);
    expect((await s.cli(["members", "set", "alice@example.com", "viewer", "--project", "shop"])).code).toBe(4);
  });
});

describe("users", () => {
  const owner = { id: newId(idPrefixes.user), organisationId: newId(idPrefixes.organisation), email: "owner@example.com", isOwner: true, twoFactorEnabled: false, createdAt: stamp, projects: [] };
  const alice = { ...owner, id: userId, email: "alice@example.com", isOwner: false, projects: [{ project: { id: projectId, slug: "shop", name: "Shop" }, role: "viewer" }] };

  it("lists everyone, marking the owner", async () => {
    const s = await fake(() => [200, { items: [owner, alice] }]);
    const r = await s.cli(["users", "list"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("owner@example.com (owner)");
    expect(r.stdout).toMatch(/alice@example\.com\s+usr_\w+\s+shop:viewer/);
  });

  it("removes a user found by email, only with --yes when there is no terminal", async () => {
    const s = await fake((c) => (c.method === "GET" ? [200, { items: [owner, alice] }] : [200, { id: userId, deleted: true }]));
    const refused = await s.cli(["users", "rm", "alice@example.com"]);
    expect(refused.code).toBe(2);
    expect(s.calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
    const r = await s.cli(["users", "rm", "Alice@Example.com", "--yes"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls.at(-1)).toMatchObject({ method: "DELETE", path: `/v1/users/${userId}` });
    expect(r.stdout).toContain("Removed alice@example.com");
    const none = await s.cli(["users", "rm", "nobody@example.com", "--yes"]);
    expect(none.code).toBe(2);
  });

  it("exits 11 when the owner is named", async () => {
    const s = await fake((c) => (c.method === "GET" ? [200, { items: [owner, alice] }] : [409, apiError("conflict", { reason: "owner_not_removable" })]));
    const r = await s.cli(["users", "rm", "owner@example.com", "--yes"]);
    expect(r.code).toBe(11);
  });
});
