import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { openEnum } from "../open-enum.ts";
import { actorSchema } from "./actor.ts";
import { idSchema, timestamp } from "./common.ts";

export const auditEventSchema = z.object({
  id: idSchema(idPrefixes.auditEvent),
  organisationId: idSchema(idPrefixes.organisation),
  createdAt: timestamp,
  actor: actorSchema,
  origin: openEnum(["api", "server"]), // "server" for the server-only admin command
  action: z.string().min(1), // for example "token.create"
  project: z.object({
    id: idSchema(idPrefixes.project),
    slug: z.string().nullable().describe("Null once the project was deleted: the event keeps its id."),
  }).nullable().describe("The project the event is about; null for organisation-wide events (setup, tokens, GitHub)."),
  target: z.object({
    type: z.string().min(1),
    id: z.string().min(1),
    label: z.string().nullable().describe("A name taken from the event's detail, when it has one."),
  }).nullable(),
  detail: z.record(z.string(), z.json()).meta({ type: "object", additionalProperties: true }).describe("What changed, as recorded. Secret-looking keys were dropped when it was written."),
  ip: z.string().nullable().describe("The caller's address. Only the owner sees it; null for anyone else."),
}).meta({ id: "AuditEvent" });
export type AuditEvent = z.infer<typeof auditEventSchema>;
