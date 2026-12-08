import { z } from "zod";
import { tokenCreatedSchema, tokenScopeSchema, tokenScopes, defaultTokenScopes } from "../entities/token.ts";
import { userSchema } from "../entities/user.ts";
import { timestamp } from "../entities/common.ts";
import { openEnum } from "../open-enum.ts";
import { idSchema } from "../entities/common.ts";
import { idPrefixes } from "../ids.ts";
import { access, defineRoute } from "./define.ts";

// The one source of these limits: the server's password policy (apps/server/src/auth/password.ts) reads them from here.
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 200;
/** The longest address that can exist (RFC 5321). Also stops a huge email being used as a rate-limit key. */
export const EMAIL_MAX_LENGTH = 254;
const password = z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH);
const email = z.email().max(EMAIL_MAX_LENGTH);

export const userResultSchema = z.object({ user: userSchema }).meta({ id: "UserResult" });

export const setup = defineRoute({
  operationId: "authSetup",
  method: "POST",
  path: "/v1/auth/setup",
  summary: "Create the owner account from the one-time setup link. Signs the new owner in.",
  access: access.public,
  body: z.object({
    setupToken: z.string().min(1).describe("The token in the setup link."),
    email,
    password,
    organisationName: z.string().trim().max(100).optional().describe('What to call the organisation. Blank or left out means "My organisation".'),
  }),
  successStatus: 201,
  response: userResultSchema,
  errors: ["setup_link_invalid", "conflict"],
});

export const signIn = defineRoute({
  operationId: "authSignIn",
  method: "POST",
  path: "/v1/auth/sign-in",
  summary: "Sign in with email and password. Sets the session cookie. When the account has two-factor sign-in on and the password is right, no session is made: the answer is `two_factor_required` with a `challenge` in its detail, to send with the code to `authSignInTwoFactor`.",
  access: access.public,
  body: z.object({ email, password: z.string().min(1).max(PASSWORD_MAX_LENGTH) }),
  response: userResultSchema,
  errors: ["invalid_credentials", "two_factor_required"],
});

export const twoFactorCodeSchema = z.string().trim().min(1).max(32).describe("The 6-digit code from the authenticator app, or a recovery code.");

export const signInTwoFactor = defineRoute({
  operationId: "authSignInTwoFactor",
  method: "POST",
  path: "/v1/auth/sign-in/two-factor",
  summary: "The second step of a sign-in that answered `two_factor_required`: the challenge from that answer and a code (from the authenticator app, or a recovery code, which works once). Sets the session cookie. A challenge lasts 5 minutes and allows 5 wrong codes; 10 wrong codes in a row lock the account's two-factor sign-in for 15 minutes. If the challenge has expired the answer is `two_factor_required` without a challenge: enter the password again.",
  access: access.public,
  body: z.object({ challenge: z.string().min(1).max(200), code: twoFactorCodeSchema }),
  response: userResultSchema,
  errors: ["two_factor_required", "two_factor_invalid", "two_factor_locked"],
});

export const signOut = defineRoute({
  operationId: "authSignOut",
  method: "POST",
  path: "/v1/auth/sign-out",
  summary: "End the current session.",
  access: access.session,
  response: z.object({ signedOut: z.literal(true) }),
});

export const me = defineRoute({
  operationId: "authMe",
  method: "GET",
  path: "/v1/auth/me",
  summary: "The signed-in user. With a token, the user the token acts for, and the token's scopes.",
  access: access.authenticated,
  response: z.object({
    user: userSchema,
    organisation: z.object({ id: idSchema(idPrefixes.organisation), name: z.string().min(1).max(100) }).meta({ id: "MeOrganisation" }),
    // null for a browser session, which carries the user's full permissions.
    token: z.object({ id: idSchema(idPrefixes.token), scopes: z.array(openEnum(tokenScopes)) }).nullable(),
  }).meta({ id: "Me" }),
});

// Device-style login for `camp login`: the CLI starts, the person approves in a browser (on any machine),
// and the CLI polls until the token arrives. The CLI prints verificationUrl when it cannot open a browser.
export const cliLoginStart = defineRoute({
  operationId: "cliLoginStart",
  method: "POST",
  path: "/v1/auth/cli-login",
  summary: "Start a CLI login. Returns a code for the person to approve and a secret to poll with.",
  access: access.public,
  body: z.object({
    clientName: z.string().min(1).max(100).default("cli").describe("Shown on the approval page, for example the machine name."),
  }),
  successStatus: 201,
  response: z.object({
    deviceCode: z.string().describe("Secret. Only the polling client holds it."),
    userCode: z.string().describe("Short code the person sees and confirms."),
    verificationUrl: z.string().describe("Page where a signed-in person approves. Includes the code."),
    expiresInSeconds: z.number().int().positive(),
    intervalSeconds: z.number().int().positive().describe("Minimum gap between polls."),
  }).meta({ id: "CliLoginStarted" }),
});

export const cliLoginLookup = defineRoute({
  operationId: "cliLoginLookup",
  method: "GET",
  path: "/v1/auth/cli-login/pending",
  summary: "What a pending CLI login says about itself, so the person approving can check it. clientName is whatever the program sent when it started: show it as that, not as verified.",
  access: access.session,
  query: z.object({ code: z.string().min(1).describe("The code the CLI printed, for example BCDF-GHJK.") }),
  response: z.object({
    clientName: z.string().describe("What the program calls itself. Unverified."),
    requestedFrom: z.string().describe("The network address the login was started from, as the server saw it."),
    requestedAt: timestamp,
    expiresAt: timestamp,
  }).meta({ id: "CliLoginPending" }),
  // A code that is unknown, already answered or expired is not_found. Guessing is rate limited like cliLoginApprove.
  errors: ["not_found", "rate_limited"],
});

export const cliLoginApprove = defineRoute({
  operationId: "cliLoginApprove",
  method: "POST",
  path: "/v1/auth/cli-login/approve",
  summary: "Approve or deny a pending CLI login. On approval the CLI receives a token with the chosen scopes.",
  access: access.session,
  body: z.object({
    userCode: z.string().min(1),
    scopes: z.array(tokenScopeSchema).min(1).default([...defaultTokenScopes]),
    deny: z.boolean().default(false),
  }),
  response: z.object({ status: openEnum(["approved", "denied"]) }).meta({ id: "CliLoginDecision" }),
  errors: ["not_found", "rate_limited"],
});

// A tagged union is open like an enum: the last member takes any other status a newer server may add (treat it as not approved).
const approvedLoginSchema = z.object({ status: z.literal("approved"), token: tokenCreatedSchema });
export const cliLoginPollSchema = z.union([
  z.object({ status: z.literal("pending") }),
  approvedLoginSchema,
  z.object({ status: z.literal("denied") }),
  z.object({ status: z.literal("expired") }),
  z.looseObject({ status: z.string().min(1).refine((s) => !["pending", "approved", "denied", "expired"].includes(s)) }),
]).meta({ id: "CliLoginPoll" });
export type CliLoginPoll = z.infer<typeof cliLoginPollSchema>;
/** Narrows a poll answer to the approved one, the only one that carries a token. */
export const isApprovedLogin = (r: CliLoginPoll): r is z.infer<typeof approvedLoginSchema> => r.status === "approved" && "token" in r;

export const cliLoginPoll = defineRoute({
  operationId: "cliLoginPoll",
  method: "POST",
  path: "/v1/auth/cli-login/poll",
  summary: "Poll for the result of a CLI login. The token is returned once, on the first poll after approval.",
  access: access.public,
  body: z.object({ deviceCode: z.string().min(1) }),
  response: cliLoginPollSchema,
});
