import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { idSchema, timestamp } from "./common.ts";

export const organisationSchema = z.object({
  id: idSchema(idPrefixes.organisation),
  name: z.string().min(1).max(100),
  createdAt: timestamp,
});
export type Organisation = z.infer<typeof organisationSchema>;
