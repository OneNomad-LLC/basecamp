import { eq } from "drizzle-orm";
import { brand } from "@onenomad/schema/brand";
import { elevatedTokenScopes } from "@onenomad/schema/entities/token";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { idPrefixes, type Id } from "@onenomad/schema/ids";
import { routes, type AnyRoute } from "@onenomad/schema/routes/registry";
import { sessionPrincipal } from "../auth/authorize.ts";
import { CLI_LOGIN_LIFETIME_MS, CLI_LOGIN_POLL_INTERVAL_SECONDS, createCliLoginStore } from "../auth/cli-login.ts";
import { hashPassword, verifyPassword } from "../auth/password.ts";
import { createSession, revokeSession } from "../auth/sessions.ts";
import { completeSetup, serverRecordFor } from "../auth/setup.ts";
import { createToken } from "../auth/tokens.ts";
import { checkSecondFactor, createChallengeStore } from "../auth/two-factor.ts";
import { toUser } from "../auth/user-view.ts";
import { anonymous, recordAudit } from "../audit.ts";
import type { Db } from "../db/client.ts";
import { organisation, user as userTable } from "../db/schema.ts";
import { clearSessionCookie, setSessionCookie } from "../http/cookie.ts";
import type { Ctx, Registrar } from "../http/handle.ts";
import { logError } from "../logger.ts";

// Rate limits (in memory, per server process; see http/ratelimit.ts). Counted per attempt, not per failure.
const MIN = 60_000;
const limits = {
  setup: { max: 10, windowMs: 15 * MIN }, // per IP. The link carries 256 bits; this only stops noise.
  signInIp: { max: 20, windowMs: 15 * MIN }, // per IP: slows one machine guessing across emails.
  // per email: slows guessing one account from many IPs. It also lets a stranger delay that person's own
  // sign-in for up to 15 minutes; accepted for a small self-hosted install.
  signInEmail: { max: 8, windowMs: 15 * MIN },
  twoFactorIp: { max: 20, windowMs: 15 * MIN }, // per IP: the per-account lock (10 wrong codes) is in the database; this slows one machine across accounts.
  cliStartIp: { max: 10, windowMs: 10 * MIN }, // per IP: starts are public and each holds memory.
  cliApproveUser: { max: 10, windowMs: 10 * MIN }, // per signed-in user: guesses at the user code (20^8 codes, 10 minute life).
  cliApproveIp: { max: 20, windowMs: 10 * MIN },
  cliPollIp: { max: 200, windowMs: 10 * MIN }, // per IP, on top of the per-request gap in the store.
};

/**
 * One audit row per failed attempt, written only after both rate limits passed, so a flood costs at most the limit per
 * address (20 rows per 15 minutes, about 2,000 a day, a few hundred bytes each) and a refused request writes nothing.
 * Known and unknown emails take the same path, so the timing does not tell them apart. The row has no actor; it names
 * the account that was tried, or the email when there is none. The email is stored as the sign-in normalised it
 * (trimmed, lower case) and cut at 254 characters; the password is never read here. Before setup there is no organisation to record in.
 */
async function auditFailedSignIn(db: Db, input: { email: string; account: { id: string; organisationId: string } | undefined; ip: string; reason?: string }): Promise<void> {
  const email = input.email.slice(0, 254);
  const organisationId = input.account?.organisationId ?? (await db.select({ id: organisation.id }).from(organisation).limit(1))[0]?.id;
  if (!organisationId) return;
  await recordAudit(db, {
    by: anonymous(organisationId), action: "auth.sign_in_failed", organisationId, ip: input.ip, detail: { email, ...(input.reason && { reason: input.reason }) },
    target: input.account ? { type: "user", id: input.account.id } : { type: "email", id: email },
  });
}



// An unknown email still pays for one argon2 verification, so timing does not say which emails exist.
let dummyHash: Promise<string> | undefined;
const getDummyHash = () => (dummyHash ??= hashPassword("not-a-real-password-for-timing"));

const noLoginWaiting = () =>
  new ApiException(apiError("not_found", { reason: "no_login_waiting" }, {
    message: "No login is waiting with that code. It may have expired or been answered already.",
    hint: `Run \`${brand.cliCommand} login\` again and use the new code.`,
  }));

export default (handle: Registrar) => {
  // Pending CLI logins live in this server's memory (see auth/cli-login.ts for the limit).
  const cliLogins = createCliLoginStore();
  // Sign-ins waiting for a two-factor code live in memory too (auth/two-factor.ts).
  const challenges = createChallengeStore();

  const startSession = async (ctx: Pick<Ctx<AnyRoute>, "deps" | "reply" | "ip">, row: typeof userTable.$inferSelect) => {
    const { db, config } = ctx.deps;
    const s = await db.transaction(async (tx) => {
      const created = await createSession(tx, { userId: row.id, organisationId: row.organisationId });
      await recordAudit(tx, {
        by: sessionPrincipal({ userId: row.id, organisationId: row.organisationId, isOwner: row.isOwner }), action: "auth.sign_in", target: { type: "user", id: row.id },
        organisationId: row.organisationId, ip: ctx.ip,
      });
      return created;
    });
    setSessionCookie(ctx.reply, config, s.token, s.expiresAt);
    return { user: toUser(row) };
  };

  handle(routes.authSetup, async (ctx) => {
    ctx.rateLimit({ key: `${ctx.ip}:auth.setup`, ...limits.setup });
    if (ctx.dryRun) {
      return ctx.plan({
        summary: "Create the owner account from the setup link and sign in.",
        wouldDo: [{ action: "create owner", target: ctx.body.email.trim().toLowerCase() }, { action: "create session", target: ctx.body.email.trim().toLowerCase() }],
      });
    }
    const { config } = ctx.deps;
    const record = serverRecordFor(config);
    const { user, sessionToken, expiresAt } = await completeSetup(ctx.deps.db, {
      rawToken: ctx.body.setupToken, email: ctx.body.email, password: ctx.body.password,
      serverAddress: record.address, wildcardDomain: record.wildcardDomain, organisationName: ctx.body.organisationName, ip: ctx.ip,
    });
    setSessionCookie(ctx.reply, config, sessionToken, expiresAt);
    return { user: toUser(user) };
  });

  handle(routes.authSignIn, async (ctx) => {
    const email = ctx.body.email.trim().toLowerCase();
    ctx.rateLimit({ key: `${ctx.ip}:auth.sign_in`, ...limits.signInIp });
    ctx.rateLimit({ key: `auth.sign_in:${email}`, ...limits.signInEmail });
    if (ctx.dryRun) {
      return ctx.plan({
        summary: "Sign in with email and password.",
        wouldDo: [{ action: "create session", target: email }],
        warnings: ["The credentials are not checked in a dry run."],
      });
    }
    const { db } = ctx.deps;
    const [row] = await db.select().from(userTable).where(eq(userTable.email, email)).limit(1);
    const ok = await verifyPassword(ctx.body.password, row ? row.passwordHash : await getDummyHash());
    if (!row || !ok) {
      await auditFailedSignIn(db, { email, account: row, ip: ctx.ip }).catch((e: unknown) => logError(ctx.request.log, e, "could not record a failed sign-in"));
      throw new ApiException(apiError("invalid_credentials"));
    }
    // The password is right but the account wants a code too: no session yet, only a challenge to send back with the code.
    if (row.twoFactorEnabled) {
      throw new ApiException(apiError("two_factor_required", { challenge: challenges.issue(row.id, ctx.deps.clock()) }));
    }
    return startSession(ctx, row);
  });

  handle(routes.authSignInTwoFactor, async (ctx) => {
    ctx.rateLimit({ key: `${ctx.ip}:auth.sign_in_two_factor`, ...limits.twoFactorIp });
    if (ctx.dryRun) {
      return ctx.plan({ summary: "Finish a sign-in with a two-factor code.", wouldDo: [{ action: "create session", target: "the account the challenge is for" }], warnings: ["The code is not checked in a dry run."] });
    }
    const { db, key, clock } = ctx.deps;
    const { challenge, code } = ctx.body;
    const now = clock();
    const userId = challenges.userOf(challenge, now);
    const [row] = userId ? await db.select().from(userTable).where(eq(userTable.id, userId)).limit(1) : [];
    // An unknown, used or expired challenge, or an account that no longer has two-factor on: start again from the password.
    if (!row || !row.twoFactorEnabled) { challenges.end(challenge); throw new ApiException(apiError("two_factor_required", undefined, { message: "This sign-in has expired.", hint: "Enter your email and password again." })); }
    try {
      await checkSecondFactor(db, key, row, code, { now, ip: ctx.ip });
    } catch (e) {
      if (e instanceof ApiException && e.error.code === "two_factor_locked") challenges.end(challenge);
      else if (e instanceof ApiException) challenges.wrong(challenge);
      if (e instanceof ApiException) await auditFailedSignIn(db, { email: row.email, account: row, ip: ctx.ip, reason: e.error.code }).catch((err: unknown) => logError(ctx.request.log, err, "could not record a failed two-factor sign-in"));
      throw e;
    }
    challenges.end(challenge);
    return startSession(ctx, row);
  });

  handle(routes.authSignOut, async (ctx) => {
    if (ctx.dryRun) return ctx.plan({ summary: "End this session.", wouldDo: [{ action: "revoke session", target: ctx.principal!.userId }, { action: "clear cookie", target: ctx.deps.config.cookie.name }] });
    const { db, config } = ctx.deps;
    const p = ctx.principal!;
    const cookie = ctx.request.cookies[config.cookie.name];
    if (cookie) await revokeSession(db, cookie);
    await recordAudit(db, {
      by: p, action: "auth.sign_out", target: { type: "user", id: p.userId }, organisationId: p.organisationId, ip: ctx.ip,
    });
    clearSessionCookie(ctx.reply, config);
    return { signedOut: true as const };
  });

  handle(routes.authMe, async (ctx) => {
    const p = ctx.principal!;
    const [row] = await ctx.deps.db.select().from(userTable).where(eq(userTable.id, p.userId));
    if (!row) throw new ApiException(apiError("auth_required"));
    const [org] = await ctx.deps.db.select({ id: organisation.id, name: organisation.name }).from(organisation).where(eq(organisation.id, row.organisationId));
    if (!org) throw new ApiException(apiError("auth_required"));
    return {
      user: toUser(row),
      organisation: { id: org.id as Id<typeof idPrefixes.organisation>, name: org.name },
      token: p.kind === "token" ? { id: p.tokenId as Id<typeof idPrefixes.token>, scopes: [...p.scopes] } : null,
    };
  });

  handle(routes.cliLoginStart, async (ctx) => {
    ctx.rateLimit({ key: `${ctx.ip}:cli_login.start`, ...limits.cliStartIp });
    if (ctx.dryRun) {
      return ctx.plan({ summary: "Start a CLI login.", wouldDo: [{ action: "create pending login", target: ctx.body.clientName }] });
    }
    const started = cliLogins.start(ctx.body.clientName, ctx.deps.clock(), ctx.ip);
    const url = new URL("/cli-login", ctx.deps.config.publicBaseUrl);
    url.searchParams.set("code", started.userCode);
    return {
      deviceCode: started.deviceCode, userCode: started.userCode, verificationUrl: url.toString(),
      expiresInSeconds: CLI_LOGIN_LIFETIME_MS / 1000, intervalSeconds: CLI_LOGIN_POLL_INTERVAL_SECONDS,
    };
  });

  handle(routes.cliLoginLookup, async (ctx) => {
    const p = ctx.principal!;
    // Its own budget, as large as approve's: a lookup tells a guesser as much as an approve does.
    ctx.rateLimit({ key: `${p.userId}:cli_login.lookup`, ...limits.cliApproveUser });
    ctx.rateLimit({ key: `${ctx.ip}:cli_login.lookup`, ...limits.cliApproveIp });
    const found = cliLogins.peek(ctx.query.code, ctx.deps.clock());
    if (!found) throw noLoginWaiting();
    return { clientName: found.clientName, requestedFrom: found.requestedFrom, requestedAt: found.requestedAt.toISOString(), expiresAt: found.expiresAt.toISOString() };
  });

  handle(routes.cliLoginApprove, async (ctx) => {
    const p = ctx.principal!;
    ctx.rateLimit({ key: `${p.userId}:cli_login.approve`, ...limits.cliApproveUser });
    ctx.rateLimit({ key: `${ctx.ip}:cli_login.approve`, ...limits.cliApproveIp });
    const { deny, scopes, userCode } = ctx.body;
    // A person may grant what they could use themselves. Roles are per project, so for now only
    // the owner may grant the elevated scopes.
    const elevated = scopes.filter((s) => (elevatedTokenScopes as readonly string[]).includes(s));
    if (!deny && elevated.length > 0 && !p.isOwner) {
      throw new ApiException(apiError("forbidden", { reason: "elevated_scope", needs: "owner", scopes: elevated }, {
        message: `Only the owner can give a login the ${elevated.join(", ")} scope${elevated.length > 1 ? "s" : ""}.`,
        hint: "Approve with the default scopes, or ask the owner to approve this login.",
      }));
    }
    if (ctx.dryRun) {
      return ctx.plan({
        summary: deny ? "Deny a CLI login." : "Approve a CLI login.",
        wouldDo: [{ action: deny ? "deny login" : "approve login", target: userCode }],
        warnings: deny ? [] : [`The CLI would receive a token with: ${scopes.join(", ")}.`],
      });
    }
    const decided = cliLogins.decide(userCode, ctx.deps.clock(), p, deny ? { deny: true } : { deny: false, scopes });
    if (!decided) throw noLoginWaiting();
    await recordAudit(ctx.deps.db, {
      by: p, action: "cli_login.approve", target: { type: "cli_login", id: decided.requestId },
      organisationId: p.organisationId, ip: ctx.ip,
      detail: { denied: deny, scopes: deny ? [] : scopes, clientName: decided.clientName },
    });
    return { status: deny ? ("denied" as const) : ("approved" as const) };
  });

  handle(routes.cliLoginPoll, async (ctx) => {
    ctx.rateLimit({ key: `${ctx.ip}:cli_login.poll`, ...limits.cliPollIp });
    if (ctx.dryRun) {
      return ctx.plan({ summary: "Collect the token of an approved CLI login.", wouldDo: [{ action: "create token if approved", target: "the approved login" }] });
    }
    const { db, clock } = ctx.deps;
    const r = cliLogins.poll(ctx.body.deviceCode, clock());
    if (r.status !== "approved") return { status: r.status };
    const g = r.grant;
    const day = clock().toISOString().slice(0, 10);
    const created = await db.transaction(async (tx) => {
      const t = await createToken(tx, {
        organisationId: g.organisationId, userId: g.userId, name: `${g.clientName} (CLI, ${day})`.slice(0, 100),
        scopes: g.scopes, projectIds: null, expiresAt: null, createdFrom: "api",
      });
      await recordAudit(tx, {
        by: sessionPrincipal(g),
        action: "token.create", target: { type: "token", id: t.id }, organisationId: g.organisationId, ip: ctx.ip,
        detail: { via: "cli_login", scopes: g.scopes, tokenId: t.id },
      });
      return t;
    });
    return { status: "approved" as const, token: created };
  });
};
