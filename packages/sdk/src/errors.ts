import type { ErrorDetail, ErrorDetailSchemas } from "@nomad-deploy/schema/error-details";
import { detailOf, type ApiError } from "@nomad-deploy/schema/errors";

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
  /** The HTTP status of the answer. The body also carries one; this is the one the server actually sent. */
  readonly status: number;
  constructor(error: ApiError, requestId: string | undefined, httpStatus: number = error.status) {
    super(error.message);
    this.error = error;
    this.requestId = requestId;
    this.status = httpStatus;
  }
  /** One of the known codes (`errorCodes`) or any other string a newer server sent. */
  get code(): ApiError["code"] { return this.error.code; }
  get hint(): string { return this.error.hint; }
  get detail(): ApiError["detail"] { return this.error.detail; }
  /**
   * The detail in its registered shape (`@nomad-deploy/schema/error-details`), for the code you expect: `e.detailFor("rate_limited")?.retryAfterSeconds`.
   * Undefined when this error is another code, has no detail, or its detail is not the shape that code promises.
   * `reason` and the other enumerated fields are open: compare them, and keep going on a value you do not know.
   */
  detailFor<C extends keyof ErrorDetailSchemas>(code: C): ErrorDetail<C> | undefined { return detailOf(this.error, code); }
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
  constructor(url: string, cause: unknown, message?: string) {
    super(message ?? `Could not reach ${url}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.url = url;
  }
}

/**
 * A stream ended without its `end` event, so the consumer cannot tell finished from cut off. It is a `NomadNetworkError`: a client
 * that reopens a dropped connection reopens this too. `reason`: `closed` (the connection ended), `silent` (nothing, not even a
 * heartbeat, for the client's `streamIdleTimeoutMs`) or `access_revoked` (the server closed it on purpose with the comment
 * `: access revoked`: reopening is pointless, the next attempt will be refused).
 */
export class NomadStreamClosedError extends NomadNetworkError {
  override readonly name = "NomadStreamClosedError";
  readonly reason: "closed" | "silent" | "access_revoked";
  constructor(url: string, reason: "closed" | "silent" | "access_revoked", silentMs?: number, cause?: unknown) {
    super(url, cause ?? new Error(reason), {
      closed: `The stream from ${url} closed before it ended.`,
      silent: `The stream from ${url} sent nothing, not even a heartbeat, for ${Math.round((silentMs ?? 0) / 1000)} seconds.`,
      access_revoked: `The server closed the stream from ${url} because access to it was withdrawn.`,
    }[reason]);
    this.reason = reason;
  }
}

/** `baseUrl` is not an http or https address. The message never quotes it (it may hold a password). */
export class NomadInvalidUrlError extends NomadError {
  override readonly name = "NomadInvalidUrlError";
  constructor(why: string) {
    super(`The server address cannot be used: ${why}. Give the full address, for example https://deploy.example.com.`);
  }
}

/** The server answered with a redirect. It is not followed: a POST would silently become a GET (an http address redirecting to https). */
export class NomadRedirectError extends NomadError {
  override readonly name = "NomadRedirectError";
  readonly status: number;
  /** Where it points, without query or fragment; null when the server sent no usable location. */
  readonly location: string | null;
  constructor(status: number, location: string | null) {
    super(`The server answered with a redirect (HTTP ${status})${location ? ` to ${location}` : ""}, which is not followed. Use the address it redirects to as the server address.`);
    this.status = status;
    this.location = location;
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

export const isNomadStreamClosedError = (e: unknown): e is NomadStreamClosedError => e instanceof NomadStreamClosedError;
export const isNomadRedirectError = (e: unknown): e is NomadRedirectError => e instanceof NomadRedirectError;
export const isNomadInvalidUrlError = (e: unknown): e is NomadInvalidUrlError => e instanceof NomadInvalidUrlError;
export const isNomadError = (e: unknown): e is NomadError => e instanceof NomadError;
export const isNomadApiError = (e: unknown): e is NomadApiError => e instanceof NomadApiError;
export const isNomadUnexpectedResponseError = (e: unknown): e is NomadUnexpectedResponseError => e instanceof NomadUnexpectedResponseError;
export const isNomadNetworkError = (e: unknown): e is NomadNetworkError => e instanceof NomadNetworkError;
export const isNomadTimeoutError = (e: unknown): e is NomadTimeoutError => e instanceof NomadTimeoutError;
export const isNomadContractError = (e: unknown): e is NomadContractError => e instanceof NomadContractError;
