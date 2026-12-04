import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { brand } from "@onenomad/schema/brand";
import { routes } from "@onenomad/schema/routes/registry";
import type { Route } from "@onenomad/schema/routes/define";
import { hashPassword } from "../src/auth/password.ts";
import { createInvite } from "../src/auth/invites.ts";
import { codeAtStep, stepAt } from "../src/auth/totp.ts";
import { decrypt } from "../src/crypto.ts";
import { ensureOrganisation } from "../src/auth/setup.ts";
import { auditEvent, project, projectMember, recoveryCode, session as sessionTable, user as userTable } from "../src/db/schema.ts";
import { seedProject, seedUser } from "./db.ts";
import { TEST_BASE_URL, withTestApp, type Credentials } from "./app.ts";

// Q-7 / task 7.2: two-factor sign-in, every rule through the HTTP routes. The clock is held still and moved by hand, so each code is
// for a step the test chooses.

const t = withTestApp({ config: { trustProxy: true } });
const PASSWORD = "correct horse battery";
const START = new Date();
let now = START;
let n = 0;
// Sign-in is rate limited per email and the limiter outlives a test, so each test has addresses of its own.
let A = "", M = "", O = "";
const realClock = (): Date => new Date();

beforeEach(async () => { await t.reset(); n++; A = `a${n}@example.test`; M = `m${n}@example.test`; O = `owner${n}@example.test`; now = new Date(START); t.deps.clock = () => now; });
afterEach(() => { t.deps.clock = realClock; });

const freshIp = () => `10.${randomBytes(1)[0]}.${randomBytes(1)[0]}.${randomBytes(1)[0]}`;
const json = (res: { json: () => unknown }) => res.json() as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const call = (route: Route, opts: { as?: Credentials; params?: Record<string, string>; body?: unknown; query?: Record<string, unknown>; ip?: string } = {}) =>
  t.call(route, { as: opts.as, params: opts.params as never, body: opts.body as never, query: opts.query as never, headers: { "x-forwarded-for": opts.ip ?? freshIp() } });
const cookieOf = (res: { headers: Record<string, unknown> }): string => {
  const raw = res.headers["set-cookie"];
  return ((Array.isArray(raw) ? raw[0] : raw) as string).split(";")[0]!;
};
const asCookie = (cookie: string, userId = "", organisationId = ""): Credentials => ({ userId, organisationId, headers: { cookie, origin: TEST_BASE_URL } });
const advance = (ms: number) => { now = new Date(now.getTime() + ms); };
/** A code for the step after the one last used (moves the clock on 30 seconds), so a test never reuses a step by accident. */
const nextCode = (secret: string) => { advance(30_000); return codeAtStep(secret, stepAt(now)); };
const wrongCode = (secret: string) => { const good = codeAtStep(secret, stepAt(now)); return good === "000000" ? "000001" : "000000"; };

async function seedPerson(email: string, over: { isOwner?: boolean; organisationId?: string } = {}) {
  const org = over.organisationId ? { id: over.organisationId } : await ensureOrganisation(t.db);
  return seedUser(t.db, org.id, await hashPassword(PASSWORD), { email, isOwner: over.isOwner ?? true });
}
/** Signs in with the password (two-factor still off), for a session. */
async function signInPlain(email: string): Promise<Credentials & { cookie: string }> {
  const res = await call(routes.authSignIn, { body: { email, password: PASSWORD } });
  expect(res.statusCode, res.body).toBe(200);
  const cookie = cookieOf(res);
  return { ...asCookie(cookie, json(res).user.id), cookie };
}
/** Turns two-factor on for the person the session belongs to. */
async function enrol(as: Credentials) {
  const started = json(await call(routes.accountTwoFactorStart, { as }));
  const res = await call(routes.accountTwoFactorConfirm, { as, body: { code: codeAtStep(started.secret, stepAt(now)) } });
  expect(res.statusCode, res.body).toBe(200);
  return { secret: started.secret as string, recoveryCodes: json(res).recoveryCodes as string[] };
}
/** Password step, then the code step. */
async function signInWith(email: string, code: string, ip = freshIp()) {
  const first = await call(routes.authSignIn, { body: { email, password: PASSWORD }, ip });
  expect(first.statusCode, first.body).toBe(401);
  expect(json(first).code).toBe("two_factor_required");
  return call(routes.authSignInTwoFactor, { body: { challenge: json(first).detail.challenge, code }, ip });
}
const rowOf = async (id: string) => (await t.db.select().from(userTable).where(eq(userTable.id, id)))[0]!;

describe("enrolment", () => {
  it("starts with a pending secret, and turns on only when a right code is confirmed", async () => {
    const p = await seedPerson(A);
    const as = await signInPlain(A);
    const res = await call(routes.accountTwoFactorStart, { as });
    expect(res.statusCode).toBe(200);
    const { secret, uri } = json(res);
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(uri).toBe(`otpauth://totp/${encodeURIComponent(brand.productName)}:${encodeURIComponent(A)}?secret=${secret}&issuer=${encodeURIComponent(brand.productName)}`);

    // Stored encrypted, and pending: sign-in still does not ask for a code.
    const pending = await rowOf(p.id);
    expect(pending).toMatchObject({ twoFactorEnabled: false, twoFactorSecret: null });
    expect(pending.twoFactorPendingSecret).not.toContain(secret);
    expect(decrypt(pending.twoFactorPendingSecret!, t.deps.key)).toBe(secret);
    expect((await call(routes.authSignIn, { body: { email: A, password: PASSWORD } })).statusCode).toBe(200);

    const wrong = await call(routes.accountTwoFactorConfirm, { as, body: { code: wrongCode(secret) } });
    expect(wrong.statusCode).toBe(401);
    expect(json(wrong).code).toBe("two_factor_invalid");
    expect((await rowOf(p.id)).twoFactorEnabled).toBe(false);

    const ok = await call(routes.accountTwoFactorConfirm, { as, body: { code: codeAtStep(secret, stepAt(now)) } });
    expect(ok.statusCode).toBe(200);
    const codes = json(ok).recoveryCodes as string[];
    expect(codes).toHaveLength(10);
    expect(await rowOf(p.id)).toMatchObject({ twoFactorEnabled: true, twoFactorPendingSecret: null });
    expect(decrypt((await rowOf(p.id)).twoFactorSecret!, t.deps.key)).toBe(secret);
    expect(json(await call(routes.authMe, { as })).user.twoFactorEnabled).toBe(true);

    // Only hashes are kept, and the audit row carries neither the secret nor a code.
    const stored = JSON.stringify(await t.db.select().from(recoveryCode));
    for (const c of codes) expect(stored).not.toContain(c.replace("-", ""));
    const audits = (await t.db.select().from(auditEvent)).filter((e) => e.action === "account.two_factor_enable");
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits)).not.toContain(secret);
    expect(JSON.stringify(audits)).not.toContain(codes[0]!);

    // Already on: start and confirm say so.
    for (const r of [routes.accountTwoFactorStart, routes.accountTwoFactorConfirm]) {
      const again = await call(r, { as, body: { code: "123456" } });
      expect(again.statusCode).toBe(409);
      expect(json(again).detail.reason).toBe("two_factor_on");
    }
  });

  it("refuses a confirm with nothing started, and a token", async () => {
    await seedPerson(A);
    const as = await signInPlain(A);
    const none = await call(routes.accountTwoFactorConfirm, { as, body: { code: "123456" } });
    expect(none.statusCode).toBe(409);
    expect(json(none).detail.reason).toBe("two_factor_not_started");
    const tok = await t.tokenFor({ userId: as.userId, organisationId: (await rowOf(as.userId)).organisationId });
    expect((await call(routes.accountTwoFactorStart, { as: tok })).statusCode).toBe(403);
  });
});

describe("sign-in", () => {
  it("asks for a code after a right password, and a right code opens a session", async () => {
    await seedPerson(A);
    const { secret } = await enrol(await signInPlain(A));
    await t.db.delete(sessionTable); // no session exists yet for this attempt

    const first = await call(routes.authSignIn, { body: { email: A, password: PASSWORD } });
    expect(first.statusCode).toBe(401);
    expect(first.headers["set-cookie"]).toBeUndefined();
    expect(json(first)).toMatchObject({ code: "two_factor_required", detail: { challenge: expect.any(String) } });
    expect(await t.db.select().from(sessionTable)).toHaveLength(0);

    // A wrong password does not get a challenge.
    const bad = await call(routes.authSignIn, { body: { email: A, password: "wrong wrong wrong" } });
    expect(json(bad).code).toBe("invalid_credentials");

    const done = await call(routes.authSignInTwoFactor, { body: { challenge: json(first).detail.challenge, code: nextCode(secret) } });
    expect(done.statusCode, done.body).toBe(200);
    expect(json(done).user).toMatchObject({ email: A, twoFactorEnabled: true });
    expect((await call(routes.authMe, { as: asCookie(cookieOf(done)) })).statusCode).toBe(200);
    expect((await t.db.select().from(auditEvent)).filter((e) => e.action === "auth.sign_in")).toHaveLength(2); // the plain one, and this

    // The challenge is spent.
    const again = await call(routes.authSignInTwoFactor, { body: { challenge: json(first).detail.challenge, code: nextCode(secret) } });
    expect(again.statusCode).toBe(401);
    expect(json(again).code).toBe("two_factor_required");
    expect(json(again).detail?.challenge).toBeUndefined();
  });

  it("refuses a wrong code, and a code used already, even from a new sign-in", async () => {
    const p = await seedPerson(A);
    const { secret } = await enrol(await signInPlain(A));

    const wrong = await signInWith(A, wrongCode(secret));
    expect(wrong.statusCode).toBe(401);
    expect(json(wrong).code).toBe("two_factor_invalid");
    expect(wrong.headers["set-cookie"]).toBeUndefined();

    const code = nextCode(secret);
    expect((await signInWith(A, code)).statusCode).toBe(200);
    const replay = await signInWith(A, code);
    expect(replay.statusCode).toBe(401);
    expect(json(replay).code).toBe("two_factor_invalid");
    // The step before the one used is refused too, and the step after is fine.
    const older = await signInWith(A, codeAtStep(secret, stepAt(now) - 1));
    expect(json(older).code).toBe("two_factor_invalid");
    const newer = await signInWith(A, codeAtStep(secret, stepAt(now) + 1));
    expect(newer.statusCode).toBe(200);

    const failures = (await t.db.select().from(auditEvent)).filter((e) => e.action === "auth.sign_in_failed");
    expect(failures.length).toBe(3);
    expect(failures[0]).toMatchObject({ targetId: p.id });
    expect(JSON.stringify(failures)).not.toContain(code);
  });

  it("gives a challenge 5 wrong codes, then the password is needed again", async () => {
    await seedPerson(A);
    const { secret } = await enrol(await signInPlain(A));
    const ip = freshIp();
    const first = await call(routes.authSignIn, { body: { email: A, password: PASSWORD }, ip });
    const challenge = json(first).detail.challenge as string;
    for (let i = 0; i < 5; i++) expect(json(await call(routes.authSignInTwoFactor, { body: { challenge, code: wrongCode(secret) }, ip })).code).toBe("two_factor_invalid");
    const sixth = await call(routes.authSignInTwoFactor, { body: { challenge, code: nextCode(secret) }, ip });
    expect(json(sixth).code).toBe("two_factor_required"); // the right code, but the challenge is gone
  });

  it("locks for 15 minutes after 10 wrong codes in a row, even for a right one, then lets the person in", async () => {
    const p = await seedPerson(A);
    const { secret } = await enrol(await signInPlain(A));
    const ip = freshIp();
    let last: Awaited<ReturnType<typeof call>> | undefined;
    for (let round = 0; round < 2; round++) { // a challenge allows 5 wrong codes, so two sign-ins make 10
      const challenge = json(await call(routes.authSignIn, { body: { email: A, password: PASSWORD }, ip })).detail.challenge as string;
      for (let i = 0; i < 5; i++) last = await call(routes.authSignInTwoFactor, { body: { challenge, code: wrongCode(secret) }, ip });
    }
    expect(last!.statusCode).toBe(429);
    expect(json(last!)).toMatchObject({ code: "two_factor_locked", detail: { retryAfterSeconds: 900 } });
    expect((await rowOf(p.id)).twoFactorLockedUntil).not.toBeNull();

    advance(5 * 60_000);
    const locked = await signInWith(A, nextCode(secret), ip);
    expect(locked.statusCode).toBe(429);
    expect(json(locked).code).toBe("two_factor_locked");

    advance(11 * 60_000);
    const open = await signInWith(A, nextCode(secret), ip);
    expect(open.statusCode, open.body).toBe(200);
    expect(await rowOf(p.id)).toMatchObject({ twoFactorFailures: 0, twoFactorLockedUntil: null });
  });

  it("a recovery code works once, in any case or spacing, and is audited without the code", async () => {
    await seedPerson(A);
    const { recoveryCodes } = await enrol(await signInPlain(A));
    const typed = ` ${recoveryCodes[0]!.toUpperCase()} `;
    const res = await signInWith(A, typed);
    expect(res.statusCode, res.body).toBe(200);
    const spent = await signInWith(A, recoveryCodes[0]!);
    expect(spent.statusCode).toBe(401);
    expect(json(spent).code).toBe("two_factor_invalid");
    expect((await signInWith(A, recoveryCodes[1]!)).statusCode).toBe(200);
    const used = (await t.db.select().from(auditEvent)).filter((e) => e.action === "auth.recovery_code_used");
    expect(used).toHaveLength(2);
    expect(JSON.stringify(used)).not.toContain(recoveryCodes[0]!.replace("-", ""));
  });

  it("an expired challenge asks for the password again", async () => {
    await seedPerson(A);
    const { secret } = await enrol(await signInPlain(A));
    const first = await call(routes.authSignIn, { body: { email: A, password: PASSWORD } });
    advance(6 * 60_000);
    const late = await call(routes.authSignInTwoFactor, { body: { challenge: json(first).detail.challenge, code: nextCode(secret) } });
    expect(late.statusCode).toBe(401);
    expect(json(late).code).toBe("two_factor_required");
  });
});

describe("manage", () => {
  it("disable needs the password and a current code, and forgets everything", async () => {
    const p = await seedPerson(A);
    const as = await signInPlain(A);
    const { secret } = await enrol(as);

    const badPassword = await call(routes.accountTwoFactorDisable, { as, body: { password: "wrong wrong wrong", code: nextCode(secret) } });
    expect(badPassword.statusCode).toBe(400);
    const badCode = await call(routes.accountTwoFactorDisable, { as, body: { password: PASSWORD, code: wrongCode(secret) } });
    expect(json(badCode).code).toBe("two_factor_invalid");
    expect((await rowOf(p.id)).twoFactorEnabled).toBe(true);

    const ok = await call(routes.accountTwoFactorDisable, { as, body: { password: PASSWORD, code: nextCode(secret) } });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(await rowOf(p.id)).toMatchObject({ twoFactorEnabled: false, twoFactorSecret: null, twoFactorPendingSecret: null, twoFactorLastStep: null });
    expect(await t.db.select().from(recoveryCode)).toHaveLength(0);
    expect((await call(routes.authSignIn, { body: { email: A, password: PASSWORD } })).statusCode).toBe(200);
    expect((await t.db.select().from(auditEvent)).some((e) => e.action === "account.two_factor_disable")).toBe(true);

    const off = await call(routes.accountTwoFactorDisable, { as, body: { password: PASSWORD, code: "123456" } });
    expect(off.statusCode).toBe(409);
    expect(json(off).detail.reason).toBe("two_factor_off");
  });

  it("new recovery codes replace the old ones and need a code", async () => {
    await seedPerson(A);
    const as = await signInPlain(A);
    const { secret, recoveryCodes: old } = await enrol(as);
    expect((await call(routes.accountTwoFactorRecoveryCodes, { as, body: { code: wrongCode(secret) } })).statusCode).toBe(401);
    const res = await call(routes.accountTwoFactorRecoveryCodes, { as, body: { code: nextCode(secret) } });
    expect(res.statusCode, res.body).toBe(200);
    const fresh = json(res).recoveryCodes as string[];
    expect(fresh).toHaveLength(10);
    expect(fresh.some((c) => old.includes(c))).toBe(false);
    expect(await t.db.select().from(recoveryCode)).toHaveLength(10);
    expect(json(await signInWith(A, old[0]!)).code).toBe("two_factor_invalid");
    expect((await signInWith(A, fresh[0]!)).statusCode).toBe(200);
  });

  it("the owner resets another person: sessions end, tokens keep working, it is audited", async () => {
    const owner = await seedPerson(O);
    const org = owner.organisationId;
    const member = await seedPerson(M, { isOwner: false, organisationId: org });
    const memberSession = await signInPlain(M);
    await enrol(memberSession);
    const memberToken = await t.tokenFor({ userId: member.id, organisationId: org });
    const ownerSession = await signInPlain(O);

    // A token, even the member's own, cannot reset; nor can a plain member; nor the owner for themselves.
    expect((await call(routes.usersTwoFactorReset, { as: memberToken, params: { user: member.id } })).statusCode).toBe(403);
    expect((await call(routes.usersTwoFactorReset, { as: memberSession, params: { user: member.id } })).statusCode).toBe(403);
    const self = await call(routes.usersTwoFactorReset, { as: ownerSession, params: { user: owner.id } });
    expect(self.statusCode).toBe(409);
    expect(json(self).detail.reason).toBe("own_account");
    expect((await call(routes.usersTwoFactorReset, { as: ownerSession, params: { user: owner.id }, query: { dryRun: true } })).statusCode).toBe(409);

    // The member's token works while two-factor is on, and after.
    expect((await call(routes.authMe, { as: memberToken })).statusCode).toBe(200);
    const dry = await call(routes.usersTwoFactorReset, { as: ownerSession, params: { user: member.id }, query: { dryRun: true } });
    expect(json(dry).dryRun).toBe(true);
    expect((await rowOf(member.id)).twoFactorEnabled).toBe(true);

    const res = await call(routes.usersTwoFactorReset, { as: ownerSession, params: { user: member.id } });
    expect(res.statusCode, res.body).toBe(200);
    expect(json(res)).toEqual({ id: member.id, reset: true });
    expect(await rowOf(member.id)).toMatchObject({ twoFactorEnabled: false, twoFactorSecret: null });
    expect(await t.db.select().from(recoveryCode).where(eq(recoveryCode.userId, member.id))).toHaveLength(0);
    expect((await call(routes.authMe, { as: memberSession })).statusCode).toBe(401); // their session ended
    expect((await call(routes.authMe, { as: memberToken })).statusCode).toBe(200); // their token did not
    expect((await call(routes.authSignIn, { body: { email: M, password: PASSWORD } })).statusCode).toBe(200);
    const audit = (await t.db.select().from(auditEvent)).filter((e) => e.action === "user.two_factor_reset");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorUserId: owner.id, targetId: member.id });

    const again = await call(routes.usersTwoFactorReset, { as: ownerSession, params: { user: member.id } });
    expect(again.statusCode).toBe(409);
    expect(json(again).detail.reason).toBe("two_factor_off");
  });

  it("tokens are not asked for a code", async () => {
    const p = await seedPerson(A);
    await enrol(await signInPlain(A));
    const tok = await t.tokenFor({ userId: p.id, organisationId: p.organisationId });
    expect((await call(routes.authMe, { as: tok })).statusCode).toBe(200);
  });
});

describe("invite accept", () => {
  it("asks an existing account with two-factor on for a code, and leaves the link unused until it is right", async () => {
    const owner = await seedPerson(O);
    const org = owner.organisationId;
    const proj = await seedProject(t.db, org, { name: "Alpha" });
    await seedPerson(M, { isOwner: false, organisationId: org });
    const { secret } = await enrol(await signInPlain(M));
    const made = await createInvite(t.db, { organisationId: org, createdByUserId: owner.id, email: M, projects: [{ projectId: proj.id, role: "developer" }], now });
    const accept = (code?: string) => call(routes.invitesAccept, { body: { token: made.token, password: PASSWORD, ...(code ? { code } : {}) } });

    const none = await accept();
    expect(none.statusCode).toBe(401);
    expect(json(none).code).toBe("two_factor_required");
    const wrong = await accept(wrongCode(secret));
    expect(json(wrong).code).toBe("two_factor_invalid");
    expect(await t.db.select().from(projectMember)).toHaveLength(0);

    const ok = await accept(nextCode(secret));
    expect(ok.statusCode, ok.body).toBe(201);
    expect(ok.headers["set-cookie"]).toBeDefined();
    expect(await t.db.select().from(projectMember)).toHaveLength(1);
    expect(await t.db.select().from(project)).toHaveLength(1);
    const used = await accept(nextCode(secret));
    expect(json(used).code).toBe("invite_invalid");
  });
});

describe("the CLI login of a two-factor person", () => {
  it("goes through the browser session, which needed the code", async () => {
    await seedPerson(A);
    const { secret } = await enrol(await signInPlain(A));
    const browser = await signInWith(A, nextCode(secret));
    expect(browser.statusCode).toBe(200);
    const as = asCookie(cookieOf(browser));

    const started = json(await call(routes.cliLoginStart, { body: { clientName: "laptop" } }));
    expect((await call(routes.cliLoginApprove, { as, body: { userCode: started.userCode, scopes: ["deploy"] } })).statusCode).toBe(200);
    const polled = json(await call(routes.cliLoginPoll, { body: { deviceCode: started.deviceCode } }));
    expect(polled.status).toBe("approved");
    const me = await call(routes.authMe, { as: { userId: "", organisationId: "", headers: { authorization: `Bearer ${polled.token.secret}` } } });
    expect(me.statusCode).toBe(200);
    expect(json(me).user.twoFactorEnabled).toBe(true);
  });
});

