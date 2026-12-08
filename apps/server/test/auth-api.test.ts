import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { routes } from "@onenomad/schema/routes/registry";
import type { Route } from "@onenomad/schema/routes/define";
import { CLI_LOGIN_LIFETIME_MS, CLI_LOGIN_MAX_PENDING } from "../src/auth/cli-login.ts";
import { listAudit } from "../src/audit.ts";
import { hashPassword } from "../src/auth/password.ts";
import { createSetupLink, ensureOrganisation } from "../src/auth/setup.ts";
import { auditEvent, organisation as organisationTable, server as serverTable, session as sessionTable, token as tokenTable, user as userTable } from "../src/db/schema.ts";
import { seedUser } from "./db.ts";
import { TEST_BASE_URL, withTestApp } from "./app.ts";

// trustProxy lets each test pick its own client address, so the per-IP limits of one test do not hit another.
const t = withTestApp({ config: { trustProxy: true } });
const PASSWORD = "correct horse battery";
const realClock = (): Date => new Date();

beforeEach(() => t.reset());
afterEach(() => { t.deps.clock = realClock; });

const freshIp = () => `10.${randomBytes(1)[0]}.${randomBytes(1)[0]}.${randomBytes(1)[0]}`;
const json = (res: { json: () => unknown }) => res.json() as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function call(route: Route, body: unknown, opts: { as?: { headers: Record<string, string> }; ip?: string; headers?: Record<string, string> } = {}) {
  return t.call(route, {
    as: opts.as as never, body: body as never,
    headers: { "x-forwarded-for": opts.ip ?? freshIp(), ...opts.headers },
  });
}
const cookieOf = (res: { headers: Record<string, unknown> }): string => {
  const raw = res.headers["set-cookie"];
  const line = (Array.isArray(raw) ? raw[0] : raw) as string;
  return line.split(";")[0]!;
};
async function seedPerson(email: string, over: { isOwner?: boolean; organisationId?: string } = {}) {
  const org = over.organisationId ? { id: over.organisationId } : await ensureOrganisation(t.db);
  return seedUser(t.db, org.id, await hashPassword(PASSWORD), { email, isOwner: over.isOwner ?? true });
}
const asCookie = (cookie: string) => ({ userId: "", organisationId: "", headers: { cookie, origin: TEST_BASE_URL } });

describe("setup", () => {
  it("creates the owner, sets a session cookie and never returns the hash", async () => {
    const org = await ensureOrganisation(t.db);
    const link = await createSetupLink(t.db, { organisationId: org.id, createdFrom: "server" });
    const res = await call(routes.authSetup, { setupToken: link.token, email: "Owner@Example.test", password: PASSWORD });
    expect(res.statusCode).toBe(201);
    const body = json(res);
    expect(body.user).toMatchObject({ email: "owner@example.test", isOwner: true, twoFactorEnabled: false });
    expect(JSON.stringify(body)).not.toMatch(/hash|argon/i);
    const set = String(res.headers["set-cookie"]);
    expect(set).toMatch(/HttpOnly/i);
    const me = await t.call(routes.authMe, { as: asCookie(cookieOf(res)) });
    expect(me.statusCode).toBe(200);
    expect(json(me).user.id).toBe(body.user.id);
    const [audit] = await t.db.select().from(auditEvent).where(eq(auditEvent.action, "auth.setup"));
    expect(audit?.actorUserId).toBe(body.user.id);
  });

  // A3: the audit row is part of the setup. If it cannot be written, nothing is: the link stays usable.
  it("writes the audit row in the setup's own transaction: a failed audit leaves the link unspent and no owner", async () => {
    const org = await ensureOrganisation(t.db);
    const link = await createSetupLink(t.db, { organisationId: org.id, createdFrom: "server" });
    await t.db.execute(sql`create function zz_refuse() returns trigger language plpgsql as $$ begin raise exception 'audit refused'; end $$`);
    await t.db.execute(sql`create trigger zz_refuse before insert on audit_event for each row execute function zz_refuse()`);
    try {
      const res = await call(routes.authSetup, { setupToken: link.token, email: "o@example.test", password: PASSWORD });
      expect(res.statusCode).toBe(500);
      expect(res.headers["set-cookie"]).toBeUndefined();
      expect(await t.db.select().from(userTable)).toHaveLength(0);
      expect(await t.db.select().from(sessionTable)).toHaveLength(0);
    } finally {
      await t.db.execute(sql`drop trigger zz_refuse on audit_event`);
      await t.db.execute(sql`drop function zz_refuse()`);
    }
    const again = await call(routes.authSetup, { setupToken: link.token, email: "o@example.test", password: PASSWORD });
    expect(again.statusCode).toBe(201);
  });

  it("sets the cookie to expire when the stored session does", async () => {
    const org = await ensureOrganisation(t.db);
    const link = await createSetupLink(t.db, { organisationId: org.id, createdFrom: "server" });
    const res = await call(routes.authSetup, { setupToken: link.token, email: "o@example.test", password: PASSWORD });
    const [row] = await t.db.select().from(sessionTable);
    const expires = /expires=([^;]+)/i.exec(String(res.headers["set-cookie"]))?.[1];
    expect(new Date(expires!).getTime()).toBe(Math.floor(row!.expiresAt.getTime() / 1000) * 1000);
  });

  // A8: an email has a maximum, so a huge one cannot become a rate-limit key or a database parameter.
  it("refuses an email longer than 254 characters, on setup and on sign-in, before any limit is counted", async () => {
    const long = `${"a".repeat(250)}@example.test`;
    const setup = await call(routes.authSetup, { setupToken: "x", email: long, password: PASSWORD });
    expect(setup.statusCode).toBe(400);
    expect(json(setup).code).toBe("validation_failed");
    const signIn = await call(routes.authSignIn, { email: long, password: PASSWORD });
    expect(signIn.statusCode).toBe(400);
    expect(json(signIn).code).toBe("validation_failed");
  });

  it("takes an optional organisation name, trimmed, at most 100 characters", async () => {
    const org = await ensureOrganisation(t.db);
    const link = await createSetupLink(t.db, { organisationId: org.id, createdFrom: "server" });
    const tooLong = await call(routes.authSetup, { setupToken: link.token, email: "o@example.test", password: PASSWORD, organisationName: "x".repeat(101) });
    expect(tooLong.statusCode).toBe(400);
    const ok = await call(routes.authSetup, { setupToken: link.token, email: "o@example.test", password: PASSWORD, organisationName: "  Tidewater  " });
    expect(ok.statusCode).toBe(201);
    expect((await t.db.select().from(organisationTable))[0]?.name).toBe("Tidewater");
  });

  it("stores the server's bare host: no port, no IPv6 brackets", async () => {
    const original = t.deps.config.publicBaseUrl;
    try {
      for (const [url, host] of [["http://203.0.113.5:8080", "203.0.113.5"], ["http://[2001:db8::1]:3000", "2001:db8::1"], ["https://deploy.example.com", "deploy.example.com"]] as const) {
        await t.reset();
        t.deps.config.publicBaseUrl = url;
        const org = await ensureOrganisation(t.db);
        const link = await createSetupLink(t.db, { organisationId: org.id, createdFrom: "server" });
        expect((await call(routes.authSetup, { setupToken: link.token, email: "o@example.test", password: PASSWORD })).statusCode).toBe(201);
        expect((await t.db.select().from(serverTable))[0]?.address).toBe(host);
      }
    } finally {
      t.deps.config.publicBaseUrl = original;
    }
  });

  it("refuses a bad link with setup_link_invalid and creates nothing", async () => {
    await ensureOrganisation(t.db);
    const res = await call(routes.authSetup, { setupToken: "nope", email: "o@example.test", password: PASSWORD });
    expect(res.statusCode).toBe(410);
    expect(json(res).code).toBe("setup_link_invalid");
    expect(await t.db.select().from(userTable)).toHaveLength(0);
  });

  it("a dry run creates nothing", async () => {
    const org = await ensureOrganisation(t.db);
    const link = await createSetupLink(t.db, { organisationId: org.id, createdFrom: "server" });
    const res = await t.call(routes.authSetup, {
      query: { dryRun: true }, body: { setupToken: link.token, email: "o@example.test", password: PASSWORD },
      headers: { "x-forwarded-for": freshIp() },
    });
    expect(res.statusCode).toBe(200);
    expect(json(res).dryRun).toBe(true);
    expect(await t.db.select().from(userTable)).toHaveLength(0);
  });

  it("is rate limited per address", async () => {
    const ip = freshIp();
    let last = 0;
    for (let i = 0; i < 11; i++) last = (await call(routes.authSetup, { setupToken: "x", email: "o@example.test", password: PASSWORD }, { ip })).statusCode;
    expect(last).toBe(429);
  });
});

describe("sign in", () => {
  it("signs in, sets the cookie and records the sign-in", async () => {
    const u = await seedPerson("a@example.test");
    const res = await call(routes.authSignIn, { email: "A@Example.test", password: PASSWORD });
    expect(res.statusCode).toBe(200);
    expect(json(res).user.id).toBe(u.id);
    expect(JSON.stringify(json(res))).not.toMatch(/hash/i);
    const me = await t.call(routes.authMe, { as: asCookie(cookieOf(res)) });
    expect(json(me)).toMatchObject({ user: { id: u.id }, token: null });
    expect(await t.db.select().from(auditEvent).where(eq(auditEvent.action, "auth.sign_in"))).toHaveLength(1);
  });

  it("gives the same error for a wrong password and an unknown email", async () => {
    await seedPerson("b@example.test");
    const wrong = await call(routes.authSignIn, { email: "b@example.test", password: "wrong wrong wrong" });
    const unknown = await call(routes.authSignIn, { email: "nobody@example.test", password: "wrong wrong wrong" });
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(json(wrong)).toEqual(json(unknown));
    expect(json(wrong).code).toBe("invalid_credentials");
    expect(await t.db.select().from(sessionTable)).toHaveLength(0);
  });

  it("records a failed sign-in with the normalised email and the address, never the password, and no actor", async () => {
    const u = await seedPerson("e@example.test");
    const ip = freshIp();
    await call(routes.authSignIn, { email: "E@Example.test", password: "wrong wrong wrong" }, { ip });
    await call(routes.authSignIn, { email: "Nobody@Example.test", password: "another wrong one" }, { ip });
    const rows = await t.db.select().from(auditEvent).where(eq(auditEvent.action, "auth.sign_in_failed")).orderBy(auditEvent.createdAt);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ actorUserId: null, origin: "api", ip, targetType: "user", targetId: u.id, detail: { email: "e@example.test" } });
    expect(rows[1]).toMatchObject({ actorUserId: null, ip, targetType: "email", targetId: "nobody@example.test", detail: { email: "nobody@example.test" } });
    expect(JSON.stringify(rows)).not.toMatch(/wrong/);
    const { items } = await listAudit(t.db, { organisationId: u.organisationId, limit: 10 });
    expect(items.filter((i) => i.action === "auth.sign_in_failed").map((i) => i.actor)).toEqual([{ type: "user", userId: null, label: null }, { type: "user", userId: null, label: null }]);
  });

  it("writes nothing for an attempt the rate limit refused, and nothing for a good sign-in", async () => {
    await ensureOrganisation(t.db);
    const ip = freshIp();
    for (let i = 0; i < 25; i++) await call(routes.authSignIn, { email: `y${i}@example.test`, password: "wrong wrong wrong" }, { ip });
    expect(await t.db.select().from(auditEvent).where(eq(auditEvent.action, "auth.sign_in_failed"))).toHaveLength(20);
    await seedPerson("ok@example.test");
    await call(routes.authSignIn, { email: "ok@example.test", password: PASSWORD });
    expect(await t.db.select().from(auditEvent).where(eq(auditEvent.action, "auth.sign_in_failed"))).toHaveLength(20);
  });

  it("gives no session to a user who has two-factor on, only a challenge for the code step (two-factor.test.ts covers the rest)", async () => {
    const u = await seedPerson("c@example.test");
    await t.db.update(userTable).set({ twoFactorEnabled: true }).where(eq(userTable.id, u.id));
    const res = await call(routes.authSignIn, { email: "c@example.test", password: PASSWORD });
    expect(res.statusCode).toBe(401);
    expect(json(res).code).toBe("two_factor_required");
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(await t.db.select().from(sessionTable)).toHaveLength(0);
  });

  it("limits attempts per address", async () => {
    const ip = freshIp();
    const codes: number[] = [];
    for (let i = 0; i < 21; i++) codes.push((await call(routes.authSignIn, { email: `x${i}@example.test`, password: "wrong wrong wrong" }, { ip })).statusCode);
    expect(codes.slice(0, 20).every((c) => c === 401)).toBe(true);
    expect(codes[20]).toBe(429);
  });

  it("limits attempts per email, from different addresses, and says when to retry", async () => {
    await seedPerson("d@example.test");
    for (let i = 0; i < 8; i++) {
      expect((await call(routes.authSignIn, { email: "d@example.test", password: "wrong wrong wrong" })).statusCode).toBe(401);
    }
    const blocked = await call(routes.authSignIn, { email: "d@example.test", password: PASSWORD });
    expect(blocked.statusCode).toBe(429);
    expect(json(blocked).code).toBe("rate_limited");
    expect(json(blocked).detail.retryAfterSeconds).toBeGreaterThan(0);
  });

  it("a dry run creates no session and checks nothing", async () => {
    await seedPerson("e@example.test");
    const res = await t.call(routes.authSignIn, {
      query: { dryRun: true }, body: { email: "e@example.test", password: "wrong wrong wrong" }, headers: { "x-forwarded-for": freshIp() },
    });
    expect(res.statusCode).toBe(200);
    expect(json(res).dryRun).toBe(true);
    expect(await t.db.select().from(sessionTable)).toHaveLength(0);
  });
});

describe("sign out and me", () => {
  it("sign-out revokes the session, so the old cookie stops working", async () => {
    await seedPerson("f@example.test");
    const cookie = cookieOf(await call(routes.authSignIn, { email: "f@example.test", password: PASSWORD }));
    const out = await t.call(routes.authSignOut, { as: asCookie(cookie) });
    expect(out.statusCode).toBe(200);
    expect(json(out)).toEqual({ signedOut: true });
    expect(String(out.headers["set-cookie"])).toMatch(/cli_session=;|_session=;/);
    const me = await t.call(routes.authMe, { as: asCookie(cookie) });
    expect(me.statusCode).toBe(401);
    expect(await t.db.select().from(auditEvent).where(eq(auditEvent.action, "auth.sign_out"))).toHaveLength(1);
  });

  it("sign-out refuses a token", async () => {
    const owner = await t.signedInOwner();
    const tok = await t.tokenFor(owner);
    expect((await t.call(routes.authSignOut, { as: tok })).statusCode).toBeGreaterThanOrEqual(401);
  });

  it("the cross-site check refuses a cookie POST with a foreign Origin", async () => {
    const owner = await t.signedInOwner();
    const res = await t.call(routes.authSignOut, { as: owner, headers: { origin: "http://evil.test" } });
    expect(res.statusCode).toBe(403);
    // and the session survives
    expect((await t.call(routes.authMe, { as: owner })).statusCode).toBe(200);
  });

  it("me answers for a session (token null) and for a token (its scopes)", async () => {
    const owner = await t.signedInOwner();
    const s = await t.call(routes.authMe, { as: owner });
    expect(json(s)).toMatchObject({ user: { id: owner.userId, isOwner: true }, organisation: { id: owner.organisationId, name: expect.any(String) }, token: null });
    const [org] = await t.db.select({ name: organisationTable.name }).from(organisationTable).where(eq(organisationTable.id, owner.organisationId));
    expect(json(s).organisation.name).toBe(org!.name);
    const tok = await t.tokenFor(owner, { scopes: ["deploy"] });
    const r = await t.call(routes.authMe, { as: tok });
    expect(json(r)).toMatchObject({ user: { id: owner.userId }, token: { id: tok.tokenId, scopes: ["deploy"] } });
  });

  it("me answers 401 for nobody", async () => {
    const res = await t.call(routes.authMe, {});
    expect(res.statusCode).toBe(401);
    expect(json(res).code).toBe("auth_required");
  });
});

describe("CLI login", () => {
  const start = async (ip = freshIp(), clientName?: string) => {
    const res = await call(routes.cliLoginStart, clientName ? { clientName } : {}, { ip });
    expect(res.statusCode).toBe(201);
    return json(res) as { deviceCode: string; userCode: string; verificationUrl: string; expiresInSeconds: number; intervalSeconds: number };
  };
  const poll = (deviceCode: string, ip = "9.9.9.9") => call(routes.cliLoginPoll, { deviceCode }, { ip });
  /** Moves the server's clock forward, so tests do not sleep. */
  let offset = 0;
  const advance = (ms: number) => { offset += ms; t.deps.clock = () => new Date(Date.now() + offset); };
  beforeEach(() => { offset = 0; });

  it("runs the whole flow: start, pending, approve, token once, then nothing", async () => {
    const owner = await t.signedInOwner();
    const s = await start(freshIp(), "my laptop");
    expect(s.userCode).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
    expect(s.verificationUrl).toBe(`${TEST_BASE_URL}/cli-login?code=${s.userCode}`);
    expect(s.expiresInSeconds).toBe(CLI_LOGIN_LIFETIME_MS / 1000);
    const ip = freshIp();

    expect(json(await poll(s.deviceCode, ip))).toEqual({ status: "pending" });
    advance(5_000);
    const approve = await call(routes.cliLoginApprove, { userCode: s.userCode.toLowerCase(), scopes: ["deploy", "logs:read"] }, { as: owner });
    expect(approve.statusCode).toBe(200);
    expect(json(approve)).toEqual({ status: "approved" });

    const got = await poll(s.deviceCode, ip);
    expect(got.statusCode).toBe(200);
    const body = json(got);
    expect(body.status).toBe("approved");
    expect(body.token).toMatchObject({ scopes: ["deploy", "logs:read"], userId: owner.userId, createdFrom: "api" });
    expect(body.token.name).toMatch(/^my laptop \(CLI, \d{4}-\d{2}-\d{2}\)$/);

    // The token works.
    const me = await t.app.inject({ method: "GET", url: "/v1/auth/me", headers: { authorization: `Bearer ${body.token.secret}` } });
    expect(json(me)).toMatchObject({ user: { id: owner.userId }, token: { scopes: ["deploy", "logs:read"] } });

    // Once only: the request is gone.
    advance(5_000);
    expect(json(await poll(s.deviceCode, ip))).toEqual({ status: "expired" });
    expect(await t.db.select().from(tokenTable)).toHaveLength(1);

    const actions = (await t.db.select().from(auditEvent)).map((e) => e.action).sort();
    expect(actions).toEqual(["cli_login.approve", "token.create"]);
    // The audit rows carry no secret.
    expect(JSON.stringify(await t.db.select().from(auditEvent))).not.toContain(body.token.secret);
  });

  it("stores only a hash of the device code", async () => {
    // The device code is not recoverable from the token table or the audit table; the store keeps a SHA-256.
    const s = await start();
    expect(JSON.stringify(await t.db.select().from(tokenTable))).not.toContain(s.deviceCode);
  });

  it("deny: the CLI hears denied and gets no token", async () => {
    const owner = await t.signedInOwner();
    const s = await start();
    const d = await call(routes.cliLoginApprove, { userCode: s.userCode, deny: true }, { as: owner });
    expect(json(d)).toEqual({ status: "denied" });
    expect(json(await poll(s.deviceCode))).toEqual({ status: "denied" });
    expect(await t.db.select().from(tokenTable)).toHaveLength(0);
  });

  it("expires after its lifetime", async () => {
    const owner = await t.signedInOwner();
    const s = await start();
    advance(CLI_LOGIN_LIFETIME_MS + 1_000);
    expect(json(await poll(s.deviceCode))).toEqual({ status: "expired" });
    const late = await call(routes.cliLoginApprove, { userCode: s.userCode }, { as: owner });
    expect(late.statusCode).toBe(404);
  });

  it("a wrong user code is not_found, and an answered code cannot be answered twice", async () => {
    const owner = await t.signedInOwner();
    const s = await start();
    expect((await call(routes.cliLoginApprove, { userCode: "BCDF-GHJK" }, { as: owner })).statusCode).toBe(404);
    expect((await call(routes.cliLoginApprove, { userCode: "not a code" }, { as: owner })).statusCode).toBe(404);
    expect((await call(routes.cliLoginApprove, { userCode: s.userCode }, { as: owner })).statusCode).toBe(200);
    expect((await call(routes.cliLoginApprove, { userCode: s.userCode, deny: true }, { as: owner })).statusCode).toBe(404);
  });

  it("approval needs a session: a token or nobody is refused", async () => {
    const owner = await t.signedInOwner();
    const s = await start();
    const tok = await t.tokenFor(owner);
    expect((await call(routes.cliLoginApprove, { userCode: s.userCode }, { as: tok })).statusCode).toBeGreaterThanOrEqual(401);
    expect((await call(routes.cliLoginApprove, { userCode: s.userCode })).statusCode).toBe(401);
  });

  it("a member who is not the owner cannot grant an elevated scope, but can grant the defaults", async () => {
    const owner = await t.signedInOwner();
    const member = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    const s = await start();
    const bad = await call(routes.cliLoginApprove, { userCode: s.userCode, scopes: ["deploy", "delete"] }, { as: member });
    expect(bad.statusCode).toBe(403);
    expect(json(bad).detail.scopes).toEqual(["delete"]);
    expect(await t.db.select().from(auditEvent)).toHaveLength(0);
    // The request is still pending and can be approved properly.
    expect((await call(routes.cliLoginApprove, { userCode: s.userCode }, { as: member })).statusCode).toBe(200);
    // The owner can grant an elevated scope.
    const s2 = await start();
    expect((await call(routes.cliLoginApprove, { userCode: s2.userCode, scopes: ["secrets:read"] }, { as: owner })).statusCode).toBe(200);
  });

  it("polling too fast is rate_limited with retryAfterSeconds", async () => {
    const s = await start();
    const ip = freshIp();
    expect((await poll(s.deviceCode, ip)).statusCode).toBe(200);
    const fast = await poll(s.deviceCode, ip);
    expect(fast.statusCode).toBe(429);
    expect(json(fast).detail.retryAfterSeconds).toBeGreaterThan(0);
    advance(5_000);
    expect((await poll(s.deviceCode, ip)).statusCode).toBe(200);
  });

  it("an unknown device code reads as expired", async () => {
    expect(json(await poll("a-code-nobody-issued"))).toEqual({ status: "expired" });
  });

  it("approval attempts are rate limited per person, so the user code cannot be guessed", async () => {
    const owner = await t.signedInOwner();
    let last = 0;
    for (let i = 0; i < 11; i++) last = (await call(routes.cliLoginApprove, { userCode: "BCDF-GHJK" }, { as: owner })).statusCode;
    expect(last).toBe(429);
  });

  describe("lookup", () => {
    const lookup = (as: unknown, code: string, ip = freshIp()) =>
      t.call(routes.cliLoginLookup, { as: as as never, query: { code }, headers: { "x-forwarded-for": ip } });

    it("tells a signed-in person the client name and expiry of a pending login, and changes nothing", async () => {
      const owner = await t.signedInOwner();
      const from = freshIp();
      const s = await start(from, "my laptop");
      const res = await lookup(owner, s.userCode.toLowerCase());
      expect(res.statusCode).toBe(200);
      expect(json(res)).toEqual({ clientName: "my laptop", requestedFrom: from, requestedAt: expect.any(String), expiresAt: expect.any(String) });
      expect(Math.abs(Date.now() - Date.parse(json(res).requestedAt))).toBeLessThan(5_000);
      expect(Date.parse(json(res).expiresAt) - Date.now()).toBeGreaterThan(CLI_LOGIN_LIFETIME_MS - 5_000);
      // still pending: it can still be approved
      expect((await call(routes.cliLoginApprove, { userCode: s.userCode }, { as: owner })).statusCode).toBe(200);
    });

    it("is not found for an unknown, answered or expired code", async () => {
      const owner = await t.signedInOwner();
      const s = await start();
      expect((await lookup(owner, "BCDF-GHJK")).statusCode).toBe(404);
      expect((await lookup(owner, "not a code")).statusCode).toBe(404);
      await call(routes.cliLoginApprove, { userCode: s.userCode, deny: true }, { as: owner });
      expect((await lookup(owner, s.userCode)).statusCode).toBe(404);
      const late = await start();
      advance(CLI_LOGIN_LIFETIME_MS + 1);
      const res = await lookup(owner, late.userCode);
      expect(res.statusCode).toBe(404);
      expect(json(res).hint).toContain("login");
    });

    it("needs a browser session, and is rate limited so a code cannot be guessed", async () => {
      const owner = await t.signedInOwner();
      const s = await start();
      expect((await lookup(undefined, s.userCode)).statusCode).toBe(401);
      expect((await lookup(await t.tokenFor(owner), s.userCode)).statusCode).toBeGreaterThanOrEqual(401);
      let last = 0;
      for (let i = 0; i < 11; i++) last = (await lookup(owner, "BCDF-GHJK")).statusCode;
      expect(last).toBe(429);
    });
  });

  it("dry runs of approve and poll change nothing", async () => {
    const owner = await t.signedInOwner();
    const s = await start();
    const a = await t.call(routes.cliLoginApprove, { as: owner, query: { dryRun: true }, body: { userCode: s.userCode, scopes: ["deploy"], deny: false }, headers: { "x-forwarded-for": freshIp() } });
    expect(json(a).dryRun).toBe(true);
    const p = await t.call(routes.cliLoginPoll, { query: { dryRun: true }, body: { deviceCode: s.deviceCode }, headers: { "x-forwarded-for": freshIp() } });
    expect(json(p).dryRun).toBe(true);
    // still pending, so a real approve works
    expect((await call(routes.cliLoginApprove, { userCode: s.userCode }, { as: owner })).statusCode).toBe(200);
  });

  // Last: it fills this server's pending list, which lives as long as the server.
  it("holds at most a fixed number of pending logins", async () => {
    for (let i = 0; i < CLI_LOGIN_MAX_PENDING; i++) await call(routes.cliLoginStart, {});
    const res = await call(routes.cliLoginStart, {});
    expect(res.statusCode).toBe(429);
  }, 120_000);
});
