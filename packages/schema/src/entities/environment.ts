import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { idSchema, timestamp } from "./common.ts";

export const environmentKinds = ["production", "preview"] as const;
export const environmentKindSchema = z.enum(environmentKinds);
export type EnvironmentKind = z.infer<typeof environmentKindSchema>;

export const environmentSchema = z.object({
  id: idSchema(idPrefixes.environment),
  organisationId: idSchema(idPrefixes.organisation),
  appId: idSchema(idPrefixes.app),
  kind: environmentKindSchema,
  branch: z.string().min(1).nullable(), // null for an upload-only app
  createdAt: timestamp,
});
export type Environment = z.infer<typeof environmentSchema>;
