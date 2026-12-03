import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { openEnum } from "../open-enum.ts";
import { actorSchema } from "./actor.ts";
import { idSchema, timestamp } from "./common.ts";

export const auditEventSchema = z.object({
  id: idSchema(idPrefixes.auditEvent),
  organisationId: idSchema(idPrefixes.organisation),
  projectId: idSchema(idPrefixes.project).nullable(), // lets project admins see their own project's events
  actor: actorSchema,
  origin: openEnum(["api", "server"]), // "server" for the server-only admin command
  action: z.string().min(1), // for example "token.created"
  target: z.object({ type: z.string().min(1), id: z.string().min(1) }).nullable(),
  detail: z.record(z.string(), z.json()),
  ip: z.string().nullable(),
  createdAt: timestamp,
});
export type AuditEvent = z.infer<typeof auditEventSchema>;
