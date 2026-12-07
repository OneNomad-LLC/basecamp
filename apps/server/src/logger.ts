import { DrizzleQueryError } from "drizzle-orm/errors";
import type { FastifyRequest } from "fastify";
import { ApiException } from "@onenomad/schema/errors";
import { DockerError } from "./docker/errors.ts";
import { ASK_PATH } from "./proxy/caddy.ts";

/**
 * What background work needs from the server's logger. Fastify's own logger (`app.log`, pino) satisfies it, and main.ts
 * hands that one to the jobs, so request and job lines share one stream and one level. Tests pass their own or nothing.
 */
export interface Logger {
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

/** What jobs use when no logger was given. */
export const silentLogger: Logger = { warn: () => undefined, error: () => undefined };

/** The pieces of a Postgres error that name the failure without holding any data: SQLSTATE code and constraint name. */
function databaseFailure(e: unknown): string | null {
  const wrapped = e instanceof DrizzleQueryError;
  const pg = (wrapped ? e.cause : e) as { code?: unknown; constraint?: unknown; severity?: unknown } | null | undefined;
  if (typeof pg?.code === "string" && (wrapped || typeof pg.severity === "string")) {
    return `database error ${pg.code}${typeof pg.constraint === "string" ? ` (${pg.constraint})` : ""}`;
  }
  return wrapped ? "database error" : null;
}

/**
 * The part of an error that is safe to log: the message of an error this server raised itself (Docker's, or an API
 * error), the code and constraint of a database error, never the stack or the cause, which can carry paths,
 * environment values or request bodies. A failed query's own message holds the statement and every value it was
 * given (password and token hashes among them), so a database error is never logged by its message.
 */
export const reasonOf = (e: unknown): string =>
  e instanceof DockerError ? e.message : e instanceof ApiException ? e.error.message : databaseFailure(e) ?? "unexpected error";

/** The stack's frames, without the message line: a message can hold what reasonOf leaves out. Empty when they cannot be told apart. */
function framesOf(e: unknown): string | undefined {
  if (!(e instanceof Error) || !e.stack) return undefined;
  const at = e.message === "" ? -1 : e.stack.indexOf(e.message);
  if (at < 0) return undefined;
  const rest = e.stack.slice(at + e.message.length);
  // A multi-line message continues past its first line; frames are the lines that start with "at".
  return rest.split("\n").filter((l) => /^\s+at /.test(l)).join("\n") || undefined;
}

/**
 * The fields a log line carries for an error. The only form of an error that may be logged. An error this server
 * does not recognise keeps its own message (a request's 500 is useless without it); a database error never does,
 * because its message is the statement and its values.
 */
export function errorFields(e: unknown): { reason: string; type?: string; message?: string; frames?: string } {
  const reason = reasonOf(e);
  const frames = framesOf(e);
  return {
    reason,
    ...(e instanceof Error ? { type: e.constructor.name } : {}),
    ...(e instanceof Error && reason === "unexpected error" ? { message: e.message } : {}),
    ...(frames ? { frames } : {}),
  };
}

/**
 * The one way to log a caught error. It never writes the error object, so a query's parameters (hashes, emails,
 * secrets) cannot reach the log, and the reason is the same one the jobs log.
 */
export function logError(log: Pick<Logger, "error">, e: unknown, msg: string, extra: Record<string, unknown> = {}): void {
  log.error({ ...extra, ...errorFields(e) }, msg);
}

const lastWarned = new Map<string, number>();
/**
 * `logError`'s quieter sibling for a failure that repeats (every line of a flood): a warning, at most once per `key` per `everyMs`. Like logError it writes the reason, never the error
 * itself, so it is safe for failures that touch secrets. `key` names the failure and what it hit (a drain's id, a deployment's), so two different ones both show.
 */
export function warnLimited(log: Pick<Logger, "warn"> | undefined, key: string, e: unknown, msg: string, extra: Record<string, unknown> = {}, everyMs = 60_000, now = Date.now()): void {
  if (!log) return;
  const last = lastWarned.get(key);
  if (last !== undefined && now - last < everyMs) return;
  if (lastWarned.size >= 1000) lastWarned.clear(); // keys can be per deployment: bounded
  lastWarned.set(key, now);
  log.warn({ ...extra, ...errorFields(e) }, msg);
}

/** How the server's pino is set up (main.ts and the tests). The `err` serializer is a second guard: a stray `{ err }` is scrubbed too. */
export const serverLoggerOptions = (level: string) => ({
  level,
  serializers: {
    // Fastify's own request fields, except that the ask endpoint's URL is logged without its query: the query carries the secret Caddy proves itself with.
    req: (r: FastifyRequest) => ({
      method: r.method, url: r.url.split("?")[0] === ASK_PATH ? ASK_PATH : r.url, version: r.headers["accept-version"]?.toString(), host: r.host, remoteAddress: r.ip, remotePort: r.socket?.remotePort,
    }),
    err: (e: unknown) => {
      const f = errorFields(e);
      return { type: f.type ?? "unknown", message: f.message ?? f.reason, stack: f.frames ?? "", reason: f.reason };
    },
  },
});
