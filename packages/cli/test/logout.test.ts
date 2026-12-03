import { afterAll, afterEach, describe, expect, it } from "vitest";
import { brand } from "@nomad-deploy/schema/brand";
import { apiError } from "@nomad-deploy/schema/errors";
import { idPrefixes, newId } from "@nomad-deploy/schema/ids";
import { createConfigStore } from "../src/config.ts";
import { cleanTempDirs, makeTempDir, runCli, sendJson, startFakeServer } from "../src/testing.ts";

// C13: `nd logout` ends the token on the server before it forgets it, and says plainly when it could not.

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

const SAVED = `${brand.tokenPrefix}savedtokenforlogouttest00001`;
const org = newId(idPrefixes.organisation);
const revokedToken = {
  id: newId(idPrefixes.token), organisationId: org, userId: newId(idPrefixes.user), name: "nd (CLI)", scopes: ["deploy"], projectIds: null, createdFrom: "api",
  createdAt: "2026-01-01T00:00:00.000Z", lastUsedAt: null, expiresAt: null, revokedAt: "2026-01-02T00:00:00.000Z",
};

async function loggedIn(handler: Parameters<typeof startFakeServer>[0]) {
  const s = await startFakeServer(handler);
  closers.push(s.close);
  const dir = makeTempDir();
  const store = createConfigStore(dir);
  store.saveServer(s.url, SAVED);
  return { s, dir, store, run: (argv: string[], env: Record<string, string> = {}) => runCli(argv, { env: { ND_CONFIG_DIR: dir, ...env } }) };
}

describe("logout", () => {
  it("revokes the saved token on the server, then forgets it, and says so", async () => {
    const w = await loggedIn((req, res) => (req.method === "DELETE" && req.url === "/v1/tokens/current" ? sendJson(res, 200, revokedToken) : sendJson(res, 404, apiError("not_found"))));
    const r = await w.run(["logout"]);
    expect(r.code).toBe(0);
    expect(w.s.requests).toEqual([{ method: "DELETE", url: "/v1/tokens/current", authorization: `Bearer ${SAVED}` }]);
    expect(r.stdout).toContain("revoked on the server");
    expect(r.stdout).not.toContain("NOT revoked");
    expect(w.store.read().servers).toEqual({});
    expect(r.stdout + r.stderr).not.toContain(SAVED);
  });

  it("--json says revoked: true only when the server said so", async () => {
    const w = await loggedIn((_req, res) => sendJson(res, 200, revokedToken));
    const r = await w.run(["logout", "--json"]);
    expect(r.json()).toEqual({ server: w.s.url, removed: true, revoked: true, revocation: "revoked" });
  });

  it("when the server cannot be reached it still forgets the token, and says plainly that it was NOT revoked and how to revoke it", async () => {
    const w = await loggedIn((_req, res) => sendJson(res, 200, revokedToken));
    await w.s.close();
    const r = await w.run(["logout"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("NOT revoked");
    expect(r.stdout).toContain("anyone who copied it can still use it");
    expect(r.stdout).toContain(w.s.url);
    expect(w.store.read().servers).toEqual({});
    const again = await loggedIn((_req, res) => sendJson(res, 200, revokedToken));
    await again.s.close();
    const j = await again.run(["logout", "--json"]);
    expect(j.json()).toEqual({ server: again.s.url, removed: true, revoked: false, revocation: "not_revoked" });
  });

  it("when the server refuses (an error answer), the token is still forgotten, not revoked, and the reason is shown", async () => {
    const w = await loggedIn((_req, res) => sendJson(res, 500, apiError("internal")));
    const r = await w.run(["logout", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json()).toMatchObject({ removed: true, revoked: false, revocation: "not_revoked" });
    expect(w.store.read().servers).toEqual({});
    const text = await (await loggedIn((_req, res) => sendJson(res, 500, apiError("internal")))).run(["logout"]);
    expect(text.stdout).toContain("NOT revoked");
  });

  it("when the token was no longer valid there (already revoked, or expired), it says so and does not claim to have revoked it", async () => {
    const w = await loggedIn((_req, res) => sendJson(res, 401, apiError("auth_required")));
    const r = await w.run(["logout"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("already not valid");
    expect(r.stdout).not.toContain("NOT revoked");
    expect((await (await loggedIn((_req, res) => sendJson(res, 401, apiError("auth_required")))).run(["logout", "--json"])).json()).toMatchObject({ revoked: false, revocation: "already_invalid" });
  });

  it("--dry-run says what it would do and calls nothing", async () => {
    const w = await loggedIn((_req, res) => sendJson(res, 200, revokedToken));
    const r = await w.run(["logout", "--dry-run", "--json"]);
    expect(r.json()).toMatchObject({ dryRun: true });
    expect(JSON.stringify(r.json())).toContain("revoke");
    expect(w.s.requests).toEqual([]);
    expect(Object.keys(w.store.read().servers)).toHaveLength(1);
  });

  it("does not call anything when there is no saved login", async () => {
    const r = await runCli(["logout", "--json"]);
    expect(r.json()).toEqual({ server: null, removed: false, revoked: false, revocation: "not_attempted" });
  });
});
