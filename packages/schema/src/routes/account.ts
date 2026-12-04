import { z } from "zod";
import { idSchema, timestamp } from "../entities/common.ts";
import { idPrefixes } from "../ids.ts";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "./auth.ts";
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
