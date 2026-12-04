import { z } from "zod";
import { bucketSchema } from "./bucket.ts";
import { serviceSchema } from "./service.ts";

/**
 * Everything the account's Storage page lists: databases (Postgres, Valkey) and buckets, each with the projects it is connected to.
 * The owner sees all of it; anyone else sees the stores connected to a project they belong to.
 */
export const storageListSchema = z.object({
  services: z.array(serviceSchema),
  buckets: z.array(bucketSchema),
}).meta({ id: "StorageList" });
export type StorageList = z.infer<typeof storageListSchema>;
