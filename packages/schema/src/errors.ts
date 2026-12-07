import { z } from "zod";
import { brand } from "./brand.ts";
import { detailRequiredCodes, errorDetailSchemas, type ErrorDetail, type ErrorDetailInput, type ErrorDetailSchemas } from "./error-details.ts";
import { openEnum } from "./open-enum.ts";

// One error shape for the API, SDK and CLI. Every error says what went wrong (code, message)
// and what to do next (hint). Nothing here carries secrets, stack traces or file paths.

type Detail = Record<string, z.core.util.JSONType>;
type Defaults = { status: number; message: string; hint: string | ((detail: Detail) => string) };

const nd = brand.cliCommand;
const str = (v: unknown, fallback: string): string => (typeof v === "string" && v ? v : fallback);

const forbiddenHints: Record<string, (d: Detail) => string> = {
  owner_only: () => "Only the owner can do this. Ask the owner to do it.",
  person_only: () =>
    `This needs a person signed in to the dashboard. Tokens cannot do it (to manage tokens with a token, the owner grants it the tokens:manage scope). To make a token on the server itself, run "${brand.adminCommand} token create --name <name>".`,
  token_only: () => `This ends the token that makes the request, so it needs a token and you are signed in with a browser session. To end the session, sign out: POST /v1/auth/sign-out, or Sign out in the dashboard.`,
  token_project_limit: () => "This token is limited to other projects. Create a token that includes this project.",
  // No project exists yet when one is being created, so "this project" would point at nothing.
  token_needs_all_projects: () => "A token limited to certain projects cannot create new projects. Use a token made without a project limit.",
  role_too_low: (d) => `This needs the ${str(d.needs, "required")} role on the project or higher. Ask a project admin or the owner to change your role.`,
  cross_site: () => "Make the request from the dashboard, or use a token in the Authorization header.",
  elevated_scope: () => "Ask for the default scopes only, or ask the owner to do it.",
};

const defaults = {
  auth_required: {
    status: 401,
    message: "This request needs you to be signed in.",
    hint: `Sign in with \`${nd} login\`, or send a token in the Authorization header as \`Bearer <token>\`.`,
  },
  session_expired: {
    status: 401,
    message: "Your session has expired.",
    hint: `Sign in again with \`${nd} login\` or from the dashboard.`,
  },
  invalid_credentials: {
    status: 401,
    message: "The email or password is wrong.",
    hint: "Check both and try again. Someone who is still signed in can change their password on the Account screen.",
  },
  two_factor_required: {
    status: 401,
    message: "This account needs a two-factor code.",
    hint: "Enter the 6-digit code from your authenticator app, or one of your recovery codes.",
  },
  two_factor_invalid: {
    status: 401,
    message: "The code is wrong, or it was already used.",
    hint: "Wait for the next code in your authenticator app and try again, or use a recovery code. A code works once.",
  },
  two_factor_locked: {
    status: 429,
    message: "Too many wrong codes. Two-factor sign-in is locked for this account for a while.",
    hint: (d) =>
      typeof d.retryAfterSeconds === "number"
        ? `Try again in ${Math.ceil(d.retryAfterSeconds / 60)} minutes, or ask the owner to reset your two-factor sign-in.`
        : "Try again in 15 minutes, or ask the owner to reset your two-factor sign-in.",
  },
  token_invalid: {
    status: 401,
    message: "The token is not valid. It may be mistyped, revoked or expired.",
    hint: `Create a new token under Tokens in the dashboard, or on the server with \`${brand.adminCommand} token create --name <name>\`, then use it instead.`,
  },
  setup_link_invalid: {
    status: 410,
    message: "The setup link has already been used or has expired.",
    hint: "Run the install script again on the server to print a fresh setup link.",
  },
  invite_invalid: {
    status: 410,
    message: "The invite link has already been used, was revoked or has expired.",
    hint: "Ask whoever invited you for a new link.",
  },
  missing_scope: {
    status: 403,
    message: "The token does not have the scope this action needs.",
    hint: (d) =>
      `Ask the account owner to add the "${str(d.scope, "required")}" scope to this token, or use a token that has it. An agent should stop and report this rather than retry.`,
  },
  forbidden: {
    status: 403,
    message: "Your role does not allow this action.",
    // The words follow the reason (error-details.ts), so a refusal never sends a token to "ask a project admin" when the real answer is "a person must do it".
    hint: (d) => forbiddenHints[str(d.reason, "")]?.(d) ?? "Ask a project admin or the owner to do it, or to change your role.",
  },
  not_found: {
    status: 404,
    message: "That item does not exist, or you do not have access to it.",
    hint: `Check the ID or name. List the items with the matching \`${nd} ... list\` command to see what you can reach.`,
  },
  validation_failed: {
    status: 400,
    message: "The request is not valid.",
    hint: "Fix the fields named in `detail.issues` and send the request again.",
  },
  conflict: {
    status: 409,
    message: "This conflicts with the current state of the item.",
    hint: "Fetch the item again to see its current state, then retry. Pick a different name if it is already taken.",
  },
  rate_limited: {
    status: 429,
    message: "Too many requests.",
    hint: (d) =>
      typeof d.retryAfterSeconds === "number"
        ? `Wait ${d.retryAfterSeconds} seconds, then try again.`
        : "Wait a minute, then try again.",
  },
  upload_too_large: {
    status: 413,
    message: "The upload is larger than the server allows.",
    hint: "Leave out build output and dependencies (add them to your ignore file) and upload again.",
  },
  upload_unsafe: {
    status: 422,
    message: "The upload was rejected because the archive is unsafe.",
    hint: `Pack the folder again with \`${nd} deploy\`. Archives with paths outside the folder, links or device files are refused.`,
  },
  rollback_target_unusable: {
    status: 409,
    message: "That version cannot be rolled back to.",
    hint: `Pick another recent deployment from \`${nd} deployments list\`. Traffic stays on the current version.`,
  },
  github_needs_https: {
    status: 422,
    message: "GitHub needs this server to have a public HTTPS address, and it has none.",
    hint: "Give this server a domain name so that its address starts with https://, then connect GitHub again. GitHub sends its webhooks to that address, and HTTPS keeps the webhook secret's signature meaningful.",
  },
  github_error: {
    status: 502,
    message: "GitHub did not accept the request or could not be reached.",
    hint: "Try again in a moment. If it keeps happening, check that this server can reach GitHub and, if GitHub was reached, that the app is still installed.",
  },
  internal: {
    status: 500,
    message: "Something went wrong on the server.",
    hint: "Try again. If it keeps happening, check the server logs and report it with the time of the request.",
  },
} satisfies Record<string, Defaults>;

export type ErrorCode = keyof typeof defaults;
/** The HTTP status a code is sent with. */
export const errorStatus = (code: ErrorCode): number => defaults[code].status;
export const errorCodes = Object.keys(defaults) as [ErrorCode, ...ErrorCode[]];

export const apiErrorSchema = z.object({
  // A string, not a closed list: a server that adds a code must not break clients built earlier. `errorCodes` lists the known ones.
  code: openEnum(errorCodes),
  message: z.string(),
  hint: z.string(),
  status: z.number().int(),
  // z.json() is recursive, which OpenAPI generation cannot expand: say "any JSON object" explicitly.
  detail: z.record(z.string(), z.json()).meta({ type: "object", additionalProperties: true, description: "Shaped by `code`: see the Detail components and `x-error-details` in the OpenAPI document." }).optional(),
}).meta({ id: "ApiError" });
export type ApiError = z.infer<typeof apiErrorSchema>;

type Overrides = { message?: string; hint?: string };
type RequiredDetail = (typeof detailRequiredCodes)[number];
/** The arguments after the code: a detail shaped by the registry in error-details.ts (required where the server always sends one), then the words to override. */
type Args<C extends ErrorCode> = C extends keyof ErrorDetailSchemas
  ? C extends RequiredDetail ? [detail: ErrorDetailInput<C>, overrides?: Overrides] : [detail?: ErrorDetailInput<C>, overrides?: Overrides]
  : [detail?: undefined, overrides?: Overrides];

export function apiError<C extends ErrorCode>(code: C, ...args: Args<C>): ApiError {
  const detail = args[0] as Detail | undefined;
  const overrides = args[1] as Overrides | undefined;
  const d: Defaults = defaults[code];
  return {
    code,
    message: overrides?.message ?? d.message,
    hint: overrides?.hint ?? (typeof d.hint === "function" ? d.hint(detail ?? {}) : d.hint),
    status: d.status,
    ...(detail && { detail }),
  };
}

export const isApiError = (value: unknown): value is ApiError => apiErrorSchema.safeParse(value).success;

// Throwable wrapper so handlers can `throw new ApiException(apiError(...))`.
export class ApiException extends Error {
  readonly error: ApiError;
  constructor(error: ApiError) {
    super(error.message);
    this.error = error;
  }
}

// Anything that is not an ApiException becomes a bare `internal` error: the original message,
// stack and paths never reach the wire. Log the original at the call site.
export const toApiError = (thrown: unknown): ApiError =>
  thrown instanceof ApiException ? thrown.error : apiError("internal");

/**
 * The typed detail of an error, or undefined when it is not that code's or does not have the registered shape.
 * Reads leniently: an unknown reason or a missing optional field is fine, a wrong type is not.
 */
export function detailOf<C extends keyof ErrorDetailSchemas>(error: Pick<ApiError, "code" | "detail">, code: C): ErrorDetail<C> | undefined {
  if (error.code !== code || !error.detail) return undefined;
  const r = errorDetailSchemas[code].safeParse(error.detail);
  return r.success ? (r.data as ErrorDetail<C>) : undefined;
}
