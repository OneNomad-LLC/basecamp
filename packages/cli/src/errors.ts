import { errorCodes, type ErrorCode } from "@nomad-deploy/schema/errors";
import { brand } from "@nomad-deploy/schema/brand";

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
} as const;
export type ExitCode = (typeof exitCodes)[keyof typeof exitCodes];

export const exitCodeMeanings: Record<ExitCode, string> = {
  0: "success",
  1: "unexpected error (including a server that answers in a way this CLI does not understand)",
  2: "usage error: unknown command, missing argument or bad flag",
  3: "not signed in, or the token or session is not accepted",
  4: "refused: the token lacks a scope or your role does not allow it",
  5: "not found",
  6: "validation: the request is not valid, or conflicts with current state",
  7: "the operation failed (a build, deploy or rollback did not succeed)",
  8: "the server could not be reached",
  9: "rate limited: wait, then try again",
  10: "gave up waiting: the work was not cancelled and may still be running (a deploy that did not finish in time)",
};

// Every API error code maps to an exit code on purpose. The `Record` type makes adding a code to the
// contract without deciding its exit code a compile error; a test checks every code too.
const apiExitCodes: Record<ErrorCode, ExitCode> = {
  auth_required: exitCodes.notSignedIn,
  session_expired: exitCodes.notSignedIn,
  invalid_credentials: exitCodes.notSignedIn,
  token_invalid: exitCodes.notSignedIn,
  setup_link_invalid: exitCodes.validation,
  missing_scope: exitCodes.forbidden,
  forbidden: exitCodes.forbidden,
  not_found: exitCodes.notFound,
  validation_failed: exitCodes.validation,
  conflict: exitCodes.validation,
  rate_limited: exitCodes.rateLimited,
  upload_too_large: exitCodes.validation,
  upload_unsafe: exitCodes.validation,
  build_failed: exitCodes.operationFailed,
  health_check_failed: exitCodes.operationFailed,
  deploy_failed: exitCodes.operationFailed,
  rollback_target_unusable: exitCodes.operationFailed,
  internal: exitCodes.unexpected,
};

export const exitCodeForApiError = (code: ErrorCode): ExitCode => apiExitCodes[code];
export const allApiErrorCodes: readonly ErrorCode[] = errorCodes;

/** Error codes that only the CLI produces (the server's are in @nomad-deploy/schema/errors). */
export type CliErrorCode =
  | "usage_error"
  | "no_server"
  | "not_signed_in"
  | "server_unreachable"
  | "version_mismatch"
  | "operation_failed"
  | "timed_out"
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
export const operationFailed = (message: string, hint: string, detail?: Record<string, unknown>) =>
  new CliError({ code: "operation_failed", message, hint, exitCode: exitCodes.operationFailed, detail });
