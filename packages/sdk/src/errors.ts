import type { ApiError } from "@nomad-deploy/schema/errors";

/** Base of everything the SDK throws on purpose. */
export class NomadError extends Error {
  override readonly name: string = "NomadError";
}

/** The server answered with an error that follows the contract's error model. */
export class NomadApiError extends NomadError {
  override readonly name = "NomadApiError";
  readonly error: ApiError;
  /** The `x-request-id` response header, to quote when reporting a problem. */
  readonly requestId: string | undefined;
  constructor(error: ApiError, requestId: string | undefined) {
    super(error.message);
    this.error = error;
    this.requestId = requestId;
  }
  get code(): ApiError["code"] { return this.error.code; }
  get hint(): string { return this.error.hint; }
  get status(): number { return this.error.status; }
  get detail(): ApiError["detail"] { return this.error.detail; }
}

/** An answer that is not the error model: HTML from a proxy, invalid JSON, an empty body. */
export class NomadUnexpectedResponseError extends NomadError {
  override readonly name = "NomadUnexpectedResponseError";
  readonly status: number;
  readonly excerpt: string;
  readonly requestId: string | undefined;
  constructor(message: string, status: number, excerpt: string, requestId: string | undefined) {
    super(`${message} (HTTP ${status}): ${excerpt}`);
    this.status = status;
    this.excerpt = excerpt;
    this.requestId = requestId;
  }
}

/** The request never got an answer: DNS, refused connection, TLS, a dropped socket. */
export class NomadNetworkError extends NomadError {
  override readonly name: string = "NomadNetworkError";
  readonly url: string;
  constructor(url: string, cause: unknown) {
    super(`Could not reach ${url}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.url = url;
  }
}

/** The server did not answer in time (the call's `timeoutMs`). Whether it acted on the request is not known. */
export class NomadTimeoutError extends NomadNetworkError {
  override readonly name = "NomadTimeoutError";
  readonly timeoutMs: number;
  /** True when it was the idle limit of an upload (nothing moved for that long), not a total time. */
  readonly idle: boolean;
  constructor(url: string, timeoutMs: number, idle = false) {
    super(url, new Error(`${idle ? "no progress" : "no answer"} within ${Math.round(timeoutMs / 1000)} seconds, so it is not known whether the request was acted on`));
    this.timeoutMs = timeoutMs;
    this.idle = idle;
  }
}

/** The server answered 2xx but the body does not match the contract. The server and SDK are out of step. */
export class NomadContractError extends NomadError {
  override readonly name = "NomadContractError";
  readonly operationId: string;
  readonly issues: readonly string[];
  readonly requestId: string | undefined;
  constructor(operationId: string, issues: readonly string[], requestId: string | undefined) {
    super(`The server's answer to ${operationId} does not match the API contract. Is the server the same version as this client? ${issues.slice(0, 3).join("; ")}`);
    this.operationId = operationId;
    this.issues = issues;
    this.requestId = requestId;
  }
}

/**
 * The token cannot be sent as an `Authorization` header (a line break from a bad paste, a space, a control or non-ASCII
 * character). Thrown before anything is sent, and the message never contains the token or any part of it: handing the value
 * to `fetch` would make it throw an error that quotes the whole header.
 */
export class NomadInvalidTokenError extends NomadError {
  override readonly name = "NomadInvalidTokenError";
  /** What is wrong and where, for example "it contains a line break at position 12". Never a character of the token. */
  readonly problem: string;
  constructor(problem: string) {
    super(`The token cannot be used: ${problem}. Copy it again, whole, with nothing around it.`);
    this.problem = problem;
  }
}
export const isNomadInvalidTokenError = (e: unknown): e is NomadInvalidTokenError => e instanceof NomadInvalidTokenError;

export const isNomadError =(e: unknown): e is NomadError => e instanceof NomadError;
export const isNomadApiError = (e: unknown): e is NomadApiError => e instanceof NomadApiError;
export const isNomadUnexpectedResponseError = (e: unknown): e is NomadUnexpectedResponseError => e instanceof NomadUnexpectedResponseError;
export const isNomadNetworkError = (e: unknown): e is NomadNetworkError => e instanceof NomadNetworkError;
export const isNomadTimeoutError = (e: unknown): e is NomadTimeoutError => e instanceof NomadTimeoutError;
export const isNomadContractError = (e: unknown): e is NomadContractError => e instanceof NomadContractError;
