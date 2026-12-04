import { eq } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { routes } from "@onenomad/schema/routes/registry";
import { recordAudit, routeAuditAction } from "../audit.ts";
import { assertPasswordPolicy, hashPassword, verifyPassword } from "../auth/password.ts";
import { listLiveSessions, revokeOtherSessions, sessionIdOf } from "../auth/sessions.ts";
import type { Db } from "../db/client.ts";
import { user } from "../db/schema.ts";
import type { Registrar } from "../http/handle.ts";

// The signed-in person's own account. Session routes: a token never reaches them.
const limits = { password: { max: 8, windowMs: 15 * 60_000 } }; // per person: this checks the current password, so it can be guessed at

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
};
