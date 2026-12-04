import { randomBytes } from "node:crypto";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { recordAudit } from "../audit.ts";
import { decrypt } from "../crypto.ts";
import type { DbOrTx } from "../db/client.ts";
import { recoveryCode, user } from "../db/schema.ts";
import { sessionPrincipal } from "./authorize.ts";
import { hashSecret } from "./hash.ts";
import { matchStep, newRecoveryCodes, normaliseRecoveryCode } from "./totp.ts";

// The second step of sign-in, and of the account actions that need a current code. One function checks a typed code, whichever it is:
//   - 10 wrong codes in a row lock the account's two-factor check for 15 minutes (a right code is refused too while it lasts);
//   - an app code is accepted once: its 30-second step is written down, and that step or an earlier one is refused after;
//   - a recovery code is accepted once, then marked used.

export const FAILURES_BEFORE_LOCK = 10;
export const LOCK_MS = 15 * 60 * 1000;
export const CHALLENGE_LIFETIME_MS = 5 * 60 * 1000;
export const CHALLENGE_MAX_WRONG = 5;

type UserRow = typeof user.$inferSelect;

const locked = (until: Date, now: Date) =>
  new ApiException(apiError("two_factor_locked", { retryAfterSeconds: Math.max(1, Math.ceil((until.getTime() - now.getTime()) / 1000)) }));

/**
 * Passes for a right, unused code; throws two_factor_invalid for a wrong one and two_factor_locked while locked. `userRow` must be a
 * fresh read of an account whose two-factor is on. A recovery code that signs someone in is audited here.
 */
export async function checkSecondFactor(
  db: DbOrTx, key: Buffer, userRow: UserRow, typed: string, ctx: { now: Date; ip: string },
): Promise<"app" | "recovery"> {
  const { now } = ctx;
  if (userRow.twoFactorLockedUntil && userRow.twoFactorLockedUntil > now) throw locked(userRow.twoFactorLockedUntil, now);
  const digits = typed.replace(/\s/g, "");
  if (/^\d{6}$/.test(digits) && userRow.twoFactorSecret) {
    const step = matchStep(decrypt(userRow.twoFactorSecret, key), digits, now);
    if (step !== null) {
      // Atomic: of two requests with the same code only one moves the last-used step forward.
      const [claimed] = await db.update(user).set({ twoFactorLastStep: step, twoFactorFailures: 0, twoFactorLockedUntil: null })
        .where(and(eq(user.id, userRow.id), or(isNull(user.twoFactorLastStep), lt(user.twoFactorLastStep, step)))).returning({ id: user.id });
      if (claimed) return "app";
    }
  } else {
    const [spent] = await db.update(recoveryCode).set({ usedAt: now })
      .where(and(eq(recoveryCode.userId, userRow.id), eq(recoveryCode.codeHash, hashSecret(normaliseRecoveryCode(typed))), isNull(recoveryCode.usedAt)))
      .returning({ codeHash: recoveryCode.codeHash });
    if (spent) {
      await db.update(user).set({ twoFactorFailures: 0, twoFactorLockedUntil: null }).where(eq(user.id, userRow.id));
      await recordAudit(db, {
        by: sessionPrincipal({ userId: userRow.id, organisationId: userRow.organisationId, isOwner: userRow.isOwner }),
        action: "auth.recovery_code_used", target: { type: "user", id: userRow.id }, organisationId: userRow.organisationId, ip: ctx.ip,
      });
      return "recovery";
    }
  }
  const [after] = await db.update(user).set({ twoFactorFailures: sql`${user.twoFactorFailures} + 1` }).where(eq(user.id, userRow.id)).returning({ failures: user.twoFactorFailures });
  if ((after?.failures ?? 0) >= FAILURES_BEFORE_LOCK) {
    const until = new Date(now.getTime() + LOCK_MS);
    await db.update(user).set({ twoFactorFailures: 0, twoFactorLockedUntil: until }).where(eq(user.id, userRow.id));
    throw locked(until, now);
  }
  throw new ApiException(apiError("two_factor_invalid"));
}

/** Writes 10 new recovery codes (hashed), replacing any earlier ones, and returns them: the only time they are readable. */
export async function replaceRecoveryCodes(tx: DbOrTx, userId: string, now: Date): Promise<string[]> {
  const codes = newRecoveryCodes();
  await tx.delete(recoveryCode).where(eq(recoveryCode.userId, userId));
  await tx.insert(recoveryCode).values(codes.map((c) => ({ userId, codeHash: hashSecret(normaliseRecoveryCode(c)), createdAt: now })));
  return codes;
}

/** Turns two-factor off and forgets everything about it (secret, pending secret, used step, failures, recovery codes). */
export async function clearTwoFactor(tx: DbOrTx, userId: string): Promise<void> {
  await tx.update(user).set({
    twoFactorEnabled: false, twoFactorSecret: null, twoFactorPendingSecret: null, twoFactorLastStep: null, twoFactorFailures: 0, twoFactorLockedUntil: null,
  }).where(eq(user.id, userId));
  await tx.delete(recoveryCode).where(eq(recoveryCode.userId, userId));
}

/**
 * Sign-in challenges: what a correct password buys. A random value the browser sends back with the code, held in this server's memory
 * (like pending CLI logins: a restart or a second process loses them, and the person enters the password again). Only its hash is kept.
 * It lives 5 minutes, allows 5 wrong codes, and works for one sign-in.
 */
export function createChallengeStore() {
  const open = new Map<string, { userId: string; expiresAt: number; wrong: number }>();
  const sweep = (now: number) => { for (const [k, c] of open) if (c.expiresAt <= now) open.delete(k); };
  return {
    issue(userId: string, now: Date): string {
      const randomToken = randomBytes(32).toString("base64url");
      sweep(now.getTime());
      open.set(hashSecret(randomToken), { userId, expiresAt: now.getTime() + CHALLENGE_LIFETIME_MS, wrong: 0 });
      return randomToken;
    },
    /** The user the challenge is for, or undefined when it is unknown, used or expired. */
    userOf(token: string, now: Date): string | undefined {
      const c = open.get(hashSecret(token));
      if (c && c.expiresAt <= now.getTime()) open.delete(hashSecret(token));
      return c && c.expiresAt > now.getTime() ? c.userId : undefined;
    },
    /** Counts a wrong code; the fifth ends the challenge. */
    wrong(token: string): void {
      const k = hashSecret(token);
      const c = open.get(k);
      if (c && ++c.wrong >= CHALLENGE_MAX_WRONG) open.delete(k);
    },
    end(token: string): void { open.delete(hashSecret(token)); },
  };
}
