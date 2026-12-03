import { ApiException } from "@nomad-deploy/schema/errors";
import { DockerError } from "./docker/errors.ts";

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

/**
 * The part of an error that is safe to log: the message of an error this server raised itself (Docker's, or an API
 * error), never the stack or the cause, which can carry paths, environment values or request bodies.
 */
export const reasonOf = (e: unknown): string =>
  e instanceof DockerError ? e.message : e instanceof ApiException ? e.error.message : "unexpected error";
