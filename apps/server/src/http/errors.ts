import type { FastifyError, FastifyReply, FastifyRequest } from "fastify";
import { ZodError } from "zod";
import { ApiException, apiError, toApiError, type ApiError } from "@nomad-deploy/schema/errors";
import { logError } from "../logger.ts";

export type Issue = { in: "params" | "query" | "body"; path: string; message: string };

export const validationFailed = (issues: Issue[]): ApiException =>
  new ApiException(apiError("validation_failed", { reason: "invalid_request", issues }));

export const issuesOf = (where: Issue["in"], e: ZodError): Issue[] =>
  e.issues.map((i) => ({ in: where, path: i.path.join("."), message: i.message }));

/** Turns anything thrown into the error model. Only ApiException and known client errors keep their words. */
export function mapError(thrown: unknown): ApiError {
  if (thrown instanceof ApiException) return thrown.error;
  if (thrown instanceof ZodError) return validationFailed(issuesOf("body", thrown)).error;
  const e = thrown as Partial<FastifyError> | null;
  if (e && typeof e.statusCode === "number" && e.statusCode >= 400 && e.statusCode < 500) {
    if (e.statusCode === 413 || e.code === "FST_REQ_FILE_TOO_LARGE") return apiError("upload_too_large");
    // Fastify's own parse errors (bad JSON, wrong content type). Their text is about the request, not the server.
    return validationFailed([{ in: "body", path: "", message: e.message ?? "The request body could not be read." }]).error;
  }
  return toApiError(thrown);
}

export function sendError(request: FastifyRequest, reply: FastifyReply, thrown: unknown): FastifyReply {
  const error = mapError(thrown);
  // Everything that is the server's fault is logged with the request id; the client sees only the model.
  if (error.status >= 500) logError(request.log, thrown, "request failed", { requestId: request.id });
  return reply.code(error.status).header("x-request-id", request.id).send(error);
}
