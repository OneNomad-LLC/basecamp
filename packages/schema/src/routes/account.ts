import { z } from "zod";
import { idSchema, timestamp } from "../entities/common.ts";
import { idPrefixes } from "../ids.ts";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, twoFactorCodeSchema } from "./auth.ts";
import { access, defineRoute } from "./define.ts";

// The signed-in person's own account. Browser session only: a token cannot change a password or end sessions.
export const passwordChange = defineRoute({
  operationId: "accountPasswordChange",
  method: "POST",
  path: "/v1/account/password",
  summary: `Change your password. The current one is required. Every other browser session of yours is signed out; this one stays. Tokens are not affected. The new password must be ${PASSWORD_MIN_LENGTH} to ${PASSWORD_MAX_LENGTH} characters.`,
  access: access.session,
  body: z.object({
    currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH),
    newPassword: z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH),
  }),
  response: z.object({ changed: z.literal(true), otherSessionsSignedOut: z.number().int().min(0) }).meta({ id: "PasswordChanged" }),
  errors: ["rate_limited"],
});

export const sessionsList = defineRoute({
  operationId: "accountSessionsList",
  method: "GET",
  path: "/v1/account/sessions",
  summary: "Your browser sessions that are still valid, newest first, with the one making this request marked.",
  access: access.session,
  response: z.object({
    items: z.array(z.object({
      id: idSchema(idPrefixes.session),
      createdAt: timestamp,
      lastUsedAt: timestamp,
      expiresAt: timestamp,
      current: z.boolean().describe("True for the session making this request."),
    }).meta({ id: "AccountSession" })),
  }).meta({ id: "AccountSessionList" }),
});

export const sessionsRevokeOthers = defineRoute({
  operationId: "accountSessionsRevokeOthers",
  method: "DELETE",
  path: "/v1/account/sessions",
  summary: "Sign out every other browser session of yours. This one stays.",
  access: access.session,
  response: z.object({ signedOut: z.number().int().min(0) }).meta({ id: "OtherSessionsSignedOut" }),
});

// Two-factor sign-in (an authenticator app, RFC 6238). Start, then confirm with the first code: nothing is on until then.
const code6 = z.string().trim().regex(/^\d{6}$/, "A code is 6 digits.");

export const twoFactorStart = defineRoute({
  operationId: "accountTwoFactorStart",
  method: "POST",
  path: "/v1/account/two-factor/start",
  summary: "Begin turning on two-factor sign-in. Makes a new secret (kept pending, replacing any earlier pending one) and returns it with the `otpauth://` address an authenticator app reads, usually as a QR code. Nothing changes at sign-in until `accountTwoFactorConfirm` succeeds. Browser session only.",
  access: access.session,
  response: z.object({
    secret: z.string().describe("The secret in base32, for typing into an authenticator app by hand. Shown here only."),
    uri: z.string().describe("The `otpauth://totp/...` address that carries the secret. Draw it as a QR code."),
  }).meta({ id: "TwoFactorStarted" }),
  errors: ["conflict", "rate_limited"], // two_factor_on
});

export const twoFactorConfirm = defineRoute({
  operationId: "accountTwoFactorConfirm",
  method: "POST",
  path: "/v1/account/two-factor/confirm",
  summary: "Finish turning on two-factor sign-in with the first 6-digit code from the app. Returns 10 recovery codes, once: each works one time in place of an app code.",
  access: access.session,
  body: z.object({ code: code6 }),
  response: z.object({ recoveryCodes: z.array(z.string()).describe("Shown once. Only their hashes are kept.") }).meta({ id: "TwoFactorEnabled" }),
  errors: ["conflict", "two_factor_invalid", "rate_limited"], // two_factor_not_started, two_factor_on
});

export const twoFactorDisable = defineRoute({
  operationId: "accountTwoFactorDisable",
  method: "POST",
  path: "/v1/account/two-factor/disable",
  summary: "Turn two-factor sign-in off. Needs your password and a current code (or a recovery code).",
  access: access.session,
  body: z.object({ password: z.string().min(1).max(PASSWORD_MAX_LENGTH), code: twoFactorCodeSchema }),
  response: z.object({ disabled: z.literal(true) }).meta({ id: "TwoFactorDisabled" }),
  errors: ["conflict", "two_factor_invalid", "two_factor_locked", "rate_limited"], // two_factor_off; a wrong password is validation_failed
});

export const twoFactorRecoveryCodes = defineRoute({
  operationId: "accountTwoFactorRecoveryCodes",
  method: "POST",
  path: "/v1/account/two-factor/recovery-codes",
  summary: "Make 10 new recovery codes; the old ones stop working. Needs a current code (or a recovery code). Returned once.",
  access: access.session,
  body: z.object({ code: twoFactorCodeSchema }),
  response: z.object({ recoveryCodes: z.array(z.string()) }).meta({ id: "TwoFactorRecoveryCodes" }),
  errors: ["conflict", "two_factor_invalid", "two_factor_locked", "rate_limited"], // two_factor_off
});
