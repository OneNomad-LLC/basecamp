import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { idSchema, timestamp } from "./common.ts";

export const serverStatuses = ["online", "offline"] as const;
export const serverStatusSchema = z.enum(serverStatuses);
export type ServerStatus = z.infer<typeof serverStatusSchema>;

export const serverSchema = z.object({
  id: idSchema(idPrefixes.server),
  organisationId: idSchema(idPrefixes.organisation),
  address: z.string().min(1),
  wildcardDomain: z.string().min(1).nullable(),
  status: serverStatusSchema,
  createdAt: timestamp,
});
export type Server = z.infer<typeof serverSchema>;
