import { z } from "zod";
import { auditEventSchema } from "../entities/audit-event.ts";
import { idSchema, timestampInput } from "../entities/common.ts";
import { idPrefixes } from "../ids.ts";
import { access, defineRoute, pageOf, pageQueryShape } from "./define.ts";

// The audit log (F23) is read-only: there is no route to change or remove an event, and the database refuses it too.
export const list = defineRoute({
  operationId: "auditList",
  method: "GET",
  path: "/v1/audit",
  summary: "List audit events, newest first. The owner sees every event, with the caller's address; a project admin sees the events of their projects, without addresses; anyone else is refused (`role_too_low`). Events about no project (setup, tokens, GitHub) are the owner's alone. A token needs the elevated scope `audit:read`, and sees no more than the person it belongs to and its project list allow.",
  access: access.scope("audit:read"),
  query: z.object({
    ...pageQueryShape,
    project: z.string().min(1).max(100).optional().describe("Only events of this project (id or slug)."),
    actorType: z.enum(["user", "token", "server"]).optional().describe("Who acted: a signed-in person, a token, or the server-only admin command."),
    actorUser: idSchema(idPrefixes.user).optional().describe("Only events by this person, including through their tokens."),
    actorToken: idSchema(idPrefixes.token).optional().describe("Only events by this token."),
    action: z.string().min(1).max(64).optional().describe("One action, for example `deployment.create`, or a prefix ending in a dot, for example `deployment.`."),
    targetType: z.string().min(1).max(64).optional().describe("Only events about this kind of thing, for example `app`."),
    targetId: z.string().min(1).max(100).optional().describe("Only events about this id."),
    since: timestampInput.optional().describe("Only events at or after this moment (UTC, ISO 8601)."),
    until: timestampInput.optional().describe("Only events before this moment (UTC, ISO 8601)."),
  }),
  response: pageOf(auditEventSchema, "AuditEventPage"),
  errors: ["not_found"], // a project you cannot see
});
