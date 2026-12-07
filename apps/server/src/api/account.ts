import { eq } from "drizzle-orm";
import { brand } from "@onenomad/schema/brand";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { routes } from "@onenomad/schema/routes/registry";
import { recordAudit, routeAuditAction } from "../audit.ts";
import { assertPasswordPolicy, hashPassword, verifyPassword } from "../auth/password.ts";
import { matchStep, newTotpSecret, otpauthUri } from "../auth/totp.ts";
import { checkSecondFactor, clearTwoFactor, replaceRecoveryCodes } from "../auth/two-factor.ts";
import { listLiveSessions, revokeOtherSessions, sessionIdOf } from "../auth/sessions.ts";
import { decrypt, encrypt } from "../crypto.ts";
import type { Db } from "../db/client.ts";
import { user } from "../db/schema.ts";
import type { Registrar } from "../http/handle.ts";

// The signed-in person's own account. Session routes: a token never reaches them.
const limits = {
  password: { max: 8, windowMs: 15 * 60_000 }, // per person: this checks the current password, so it can be guessed at
  twoFactor: { max: 10, windowMs: 15 * 60_000 }, // per person: these check a code, on top of the account lock after 10 wrong ones
};

const currentSession = async (db: Db, cookie: string | undefined) => (cookie ? sessionIdOf(db, cookie) : null);

export default (handle: Registrar) => {
  handle(routes.accountPasswordChange, async (ctx) => {
    const { db, config } = ctx.deps;
    const p = ctx.principal!;
    ctx.rateLimit({ key: `${p.userId}:account.password`, ...limits.password });
    const { currentPassword, newPassword } = ctx.body;
    if (ctx.dryRun) {
      return ctx.plan({
        summary: "Change your password.",
        wouldDo: [{ action: "set password", target: "you" }, { action: "sign out other sessions", target: "you" }],
        warnings: ["The current password is not checked in a dry run. Tokens are not affected."],
      });
    }
    const [row] = await db.select().from(user).where(eq(user.id, p.userId));
    if (!row) throw new ApiException(apiError("auth_required"));
    if (!(await verifyPassword(currentPassword, row.passwordHash))) {
      const message = "The current password is wrong.";
      throw new ApiException(apiError("validation_failed", { reason: "invalid_request", issues: [{ in: "body", path: "currentPassword", message }] }, { message, hint: "Type the password you sign in with now." }));
    }
    assertPasswordPolicy(newPassword);
    const newHash = await hashPassword(newPassword);
    const keep = await currentSession(db, ctx.request.cookies[config.cookie.name]);
    const signedOut = await db.transaction(async (tx) => {
      await tx.update(user).set({ passwordHash: newHash }).where(eq(user.id, row.id));
      const n = await revokeOtherSessions(tx, row.id, keep);
      await recordAudit(tx, {
        by: p, action: routeAuditAction.accountPasswordChange!, target: { type: "user", id: row.id }, organisationId: row.organisationId, ip: ctx.ip,
        detail: { otherSessionsSignedOut: n },
      });
      return n;
    });
    return { changed: true as const, otherSessionsSignedOut: signedOut };
  });

  handle(routes.accountSessionsList, async (ctx) => {
    const { db, config, clock } = ctx.deps;
    const keep = await currentSession(db, ctx.request.cookies[config.cookie.name]);
    const rows = await listLiveSessions(db, ctx.principal!.userId, clock());
    return {
      items: rows.map((s) => ({
        id: s.id as never, createdAt: s.createdAt.toISOString(), lastUsedAt: (s.lastUsedAt ?? s.createdAt).toISOString(),
        expiresAt: s.expiresAt.toISOString(), current: s.id === keep,
      })),
    };
  });

  handle(routes.accountSessionsRevokeOthers, async (ctx) => {
    const { db, config } = ctx.deps;
    const p = ctx.principal!;
    if (ctx.dryRun) return ctx.plan({ summary: "Sign out your other browser sessions.", wouldDo: [{ action: "revoke other sessions", target: "you" }], warnings: ["This session stays."] });
    const keep = await currentSession(db, ctx.request.cookies[config.cookie.name]);
    const n = await db.transaction(async (tx) => {
      const ended = await revokeOtherSessions(tx, p.userId, keep);
      await recordAudit(tx, {
        by: p, action: routeAuditAction.accountSessionsRevokeOthers!, target: { type: "user", id: p.userId }, organisationId: p.organisationId, ip: ctx.ip,
        detail: { signedOut: ended },
      });
      return ended;
    });
    return { signedOut: n };
  });

  // Two-factor sign-in. A person who is signed in manages their own; the answers never carry the stored secret, only `start` shows the new one.
  const ownRow = async (db: Db, userId: string) => {
    const [row] = await db.select().from(user).where(eq(user.id, userId));
    if (!row) throw new ApiException(apiError("auth_required"));
    return row;
  };
  const conflict = (reason: "two_factor_on" | "two_factor_off" | "two_factor_not_started", message: string, hint: string) =>
    new ApiException(apiError("conflict", { reason }, { message, hint }));
  const alreadyOn = () => conflict("two_factor_on", "Two-factor sign-in is already on.", "Turn it off first if you want to set it up again with a new app.");
  const notOn = () => conflict("two_factor_off", "Two-factor sign-in is not on.", "Set it up first on the Account screen.");

  handle(routes.accountTwoFactorStart, async (ctx) => {
    const { db, key } = ctx.deps;
    const p = ctx.principal!;
    ctx.rateLimit({ key: `${p.userId}:account.two_factor`, ...limits.twoFactor });
    const row = await ownRow(db, p.userId);
    if (row.twoFactorEnabled) throw alreadyOn();
    if (ctx.dryRun) return ctx.plan({ summary: "Start setting up two-factor sign-in.", wouldDo: [{ action: "make a pending secret", target: "you" }], warnings: ["Nothing changes at sign-in until a code is confirmed."] });
    const secret = newTotpSecret();
    await db.transaction(async (tx) => {
      await tx.update(user).set({ twoFactorPendingSecret: encrypt(secret, key) }).where(eq(user.id, row.id));
      await recordAudit(tx, { by: p, action: routeAuditAction.accountTwoFactorStart!, target: { type: "user", id: row.id }, organisationId: row.organisationId, ip: ctx.ip });
    });
    return { secret, uri: otpauthUri({ secret, issuer: brand.productName, account: row.email }) };
  });

  handle(routes.accountTwoFactorConfirm, async (ctx) => {
    const { db, key, clock } = ctx.deps;
    const p = ctx.principal!;
    ctx.rateLimit({ key: `${p.userId}:account.two_factor`, ...limits.twoFactor });
    const row = await ownRow(db, p.userId);
    if (row.twoFactorEnabled) throw alreadyOn();
    if (!row.twoFactorPendingSecret) throw conflict("two_factor_not_started", "No two-factor setup is waiting for a code.", "Start again: make a new secret and add it to your authenticator app.");
    if (ctx.dryRun) return ctx.plan({ summary: "Turn on two-factor sign-in.", wouldDo: [{ action: "turn on two-factor", target: "you" }, { action: "make 10 recovery codes", target: "you" }], warnings: ["The code is not checked in a dry run."] });
    const now = clock();
    const pending = decrypt(row.twoFactorPendingSecret, key);
    const step = matchStep(pending, ctx.body.code, now);
    if (step === null) throw new ApiException(apiError("two_factor_invalid"));
    const recoveryCodes = await db.transaction(async (tx) => {
      await tx.update(user).set({
        twoFactorEnabled: true, twoFactorSecret: row.twoFactorPendingSecret, twoFactorPendingSecret: null, twoFactorLastStep: step, twoFactorFailures: 0, twoFactorLockedUntil: null,
      }).where(eq(user.id, row.id));
      const codes = await replaceRecoveryCodes(tx, row.id, now);
      await recordAudit(tx, { by: p, action: routeAuditAction.accountTwoFactorConfirm!, target: { type: "user", id: row.id }, organisationId: row.organisationId, ip: ctx.ip });
      return codes;
    });
    return { recoveryCodes };
  });

  handle(routes.accountTwoFactorDisable, async (ctx) => {
    const { db, key, clock } = ctx.deps;
    const p = ctx.principal!;
    ctx.rateLimit({ key: `${p.userId}:account.password`, ...limits.password }); // the password is checked here: the same budget as changing it
    const row = await ownRow(db, p.userId);
    if (!row.twoFactorEnabled) throw notOn();
    if (ctx.dryRun) return ctx.plan({ summary: "Turn off two-factor sign-in.", wouldDo: [{ action: "turn off two-factor", target: "you" }, { action: "forget recovery codes", target: "you" }], warnings: ["The password and code are not checked in a dry run."] });
    if (!(await verifyPassword(ctx.body.password, row.passwordHash))) {
      const message = "The password is wrong.";
      throw new ApiException(apiError("validation_failed", { reason: "invalid_request", issues: [{ in: "body", path: "password", message }] }, { message, hint: "Type the password you sign in with now." }));
    }
    await checkSecondFactor(db, key, row, ctx.body.code, { now: clock(), ip: ctx.ip });
    await db.transaction(async (tx) => {
      await clearTwoFactor(tx, row.id);
      await recordAudit(tx, { by: p, action: routeAuditAction.accountTwoFactorDisable!, target: { type: "user", id: row.id }, organisationId: row.organisationId, ip: ctx.ip });
    });
    return { disabled: true as const };
  });

  handle(routes.accountTwoFactorRecoveryCodes, async (ctx) => {
    const { db, key, clock } = ctx.deps;
    const p = ctx.principal!;
    ctx.rateLimit({ key: `${p.userId}:account.two_factor`, ...limits.twoFactor });
    const row = await ownRow(db, p.userId);
    if (!row.twoFactorEnabled) throw notOn();
    if (ctx.dryRun) return ctx.plan({ summary: "Make new recovery codes.", wouldDo: [{ action: "replace recovery codes", target: "you" }], warnings: ["The old codes stop working. The code is not checked in a dry run."] });
    const now = clock();
    await checkSecondFactor(db, key, row, ctx.body.code, { now, ip: ctx.ip });
    const recoveryCodes = await db.transaction(async (tx) => {
      const codes = await replaceRecoveryCodes(tx, row.id, now);
      await recordAudit(tx, { by: p, action: routeAuditAction.accountTwoFactorRecoveryCodes!, target: { type: "user", id: row.id }, organisationId: row.organisationId, ip: ctx.ip });
      return codes;
    });
    return { recoveryCodes };
  });
};
