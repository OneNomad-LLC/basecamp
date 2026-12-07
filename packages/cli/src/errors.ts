import { errorCodes, type ErrorCode } from "@onenomad/schema/errors";
import { isKnown } from "@onenomad/schema/open-enum";
import { brand } from "@onenomad/schema/brand";
import { isNomadApiError, isNomadNetworkError, isNomadUnexpectedResponseError } from "@onenomad/sdk/errors";

// Exit codes: a small, stable table. Scripts and agents branch on these, so never renumber.
// Shown in `--help`. Add new codes at the end only.
export const exitCodes = {
  ok: 0,
  unexpected: 1,
  usage: 2,
  notSignedIn: 3,
  forbidden: 4,
  notFound: 5,
  validation: 6,
  operationFailed: 7,
  unreachable: 8,
  rateLimited: 9,
  timedOut: 10,
  conflict: 11,
} as const;
export type ExitCode = (typeof exitCodes)[keyof typeof exitCodes];

export const exitCodeMeanings: Record<ExitCode, string> = {
  0: "success",
  1: "unexpected error (including a server that answers in a way this CLI does not understand)",
  2: "usage error: unknown command, missing argument or bad flag",
  3: "not signed in, or the token or session is not accepted",
  4: "refused: the token lacks a scope or your role does not allow it",
  5: "not found",
  6: "validation: the request is not valid; fix the input and run it again",
  7: "the operation failed: a build, deploy or rollback did not succeed. A deploy that failed, was cancelled or was replaced all exit 7; the final event or `failure` tells which",
  8: "the server could not be reached",
  9: "rate limited: wait, then try again",
  10: "timed out: no answer in time, or a deploy that did not finish in time. The outcome is unknown, the work was not cancelled and may still be running: look at the state before repeating it",
  11: "conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help",
};

// Every API error code maps to an exit code on purpose. The `Record` type makes adding a code to the
// contract without deciding its exit code a compile error; a test checks every code too.
const apiExitCodes: Record<ErrorCode, ExitCode> = {
  auth_required: exitCodes.notSignedIn,
  session_expired: exitCodes.notSignedIn,
  invalid_credentials: exitCodes.notSignedIn,
  two_factor_required: exitCodes.notSignedIn,
  two_factor_invalid: exitCodes.notSignedIn,
  two_factor_locked: exitCodes.rateLimited,
  token_invalid: exitCodes.notSignedIn,
  setup_link_invalid: exitCodes.validation,
  invite_invalid: exitCodes.validation,
  missing_scope: exitCodes.forbidden,
  forbidden: exitCodes.forbidden,
  not_found: exitCodes.notFound,
  validation_failed: exitCodes.validation,
  conflict: exitCodes.conflict,
  rate_limited: exitCodes.rateLimited,
  upload_too_large: exitCodes.validation,
  upload_unsafe: exitCodes.validation,
  rollback_target_unusable: exitCodes.operationFailed,
  github_needs_https: exitCodes.validation,
  github_error: exitCodes.operationFailed,
  internal: exitCodes.unexpected,
};

/**
 * The exit code for an error answer. A code in the contract has its own; a code a newer server has added is told apart by the HTTP
 * status alone (the server's message and hint are still printed): 401 not signed in, 403 refused, 404 not found, 409 conflict,
 * 429 rate limited, 5xx unexpected and any other 4xx a request to fix.
 */
export function exitCodeForApiError(code: string, status = 500): ExitCode {
  if (isKnown(errorCodes, code)) return apiExitCodes[code];
  if (status === 401) return exitCodes.notSignedIn;
  if (status === 403) return exitCodes.forbidden;
  if (status === 404) return exitCodes.notFound;
  if (status === 409) return exitCodes.conflict;
  if (status === 429) return exitCodes.rateLimited;
  return status >= 500 ? exitCodes.unexpected : exitCodes.validation;
}
export const allApiErrorCodes: readonly ErrorCode[] = errorCodes;

/** Error codes that only the CLI produces (the server's are in @onenomad/schema/errors). */
export type CliErrorCode =
  | "usage_error"
  | "no_server"
  | "not_signed_in"
  | "server_unreachable"
  | "version_mismatch"
  | "operation_failed"
  | "timed_out"
  | "access_lost"
  | "redirected"
  | "config_invalid"
  | "unexpected_error";

export interface CliErrorInit {
  code: CliErrorCode | ErrorCode;
  message: string;
  /** What to do next. Required: every error says so. */
  hint: string;
  exitCode: ExitCode;
  detail?: Record<string, unknown> | undefined;
}

/** Throw this from a command for a failure the CLI itself found. It prints in the same shape as an API error. */
export class CliError extends Error {
  readonly code: CliErrorCode | ErrorCode;
  readonly hint: string;
  readonly exitCode: ExitCode;
  readonly detail: Record<string, unknown> | undefined;
  constructor(init: CliErrorInit) {
    super(init.message);
    this.code = init.code;
    this.hint = init.hint;
    this.exitCode = init.exitCode;
    this.detail = init.detail;
  }
}

const nd = brand.cliCommand;
const loginHint = (server?: string) =>
  `Run \`${nd} login${server ? ` --server ${server}` : ""}\`, or set ${brand.envPrefix}TOKEN to a token. An agent needs a token made on the server: run \`${brand.adminCommand} token create --name <name>\` there, then give it to the CLI with \`printf '%s' "$TOKEN" | ${nd} login <server-url> --token-stdin\`.`;

export const usageError = (message: string, hint = `Run \`${nd} --help\` to see the commands and flags.`, detail?: Record<string, unknown>) =>
  new CliError({ code: "usage_error", message, hint, exitCode: exitCodes.usage, detail });
export const notSignedIn = (server?: string) =>
  new CliError({ code: "not_signed_in", message: "You are not signed in.", hint: loginHint(server), exitCode: exitCodes.notSignedIn });
export const noServer = () =>
  new CliError({
    code: "no_server",
    message: "No server is configured.",
    hint: `Run \`${nd} login --server <url>\`, pass --server <url>, or set ${brand.envPrefix}SERVER.`,
    exitCode: exitCodes.notSignedIn,
  });
/** A stream was closed by the server on purpose because the caller's access was withdrawn (a revoked token, a lost scope or project). */
export const accessLost = (what: string) =>
  new CliError({
    code: "access_lost",
    message: `Access to ${what} was withdrawn while following it: the server closed the stream on purpose, and following stopped.`,
    hint: `Your token may have been revoked or may have lost the scope or project it needed. Check it with \`${nd} whoami\`, sign in again if needed, then run the command again. Nothing was cancelled.`,
    exitCode: exitCodes.forbidden,
  });
/**
 * A failure of the connection rather than an answer: the network, a stream that closed, a proxy answering in its own way,
 * a 5xx. Worth reopening a stream for. What the server says on purpose (a 4xx, a changed contract) is not, nor is anything unexpected.
 */
export const isTransient = (e: unknown): boolean =>
  isNomadNetworkError(e) || ((isNomadApiError(e) || isNomadUnexpectedResponseError(e)) && e.status >= 500);

export const operationFailed = (message: string, hint: string, detail?: Record<string, unknown>) =>
  new CliError({ code: "operation_failed", message, hint, exitCode: exitCodes.operationFailed, detail });
