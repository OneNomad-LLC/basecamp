import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { idSchema, slug, timestamp } from "./common.ts";

export const appSourceSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("upload") }),
  z.object({
    type: z.literal("github"),
    repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/, "Use owner/name"),
    branch: z.string().min(1).default("main"),
  }),
]);
export type AppSource = z.infer<typeof appSourceSchema>;

// Unset commands mean "use what the builder detected".
export const buildSettingsSchema = z.object({
  builder: z.enum(["auto", "dockerfile"]).default("auto"),
  rootDirectory: z.string().default("."),
  installCommand: z.string().min(1).nullable().default(null),
  buildCommand: z.string().min(1).nullable().default(null),
  startCommand: z.string().min(1).nullable().default(null),
});
export type BuildSettings = z.infer<typeof buildSettingsSchema>;

const port = z.number().int().min(1).max(65535);
const healthCheckPath = z.string().startsWith("/");
const cpuLimit = z.number().positive().max(256); // cores
const memoryLimitMb = z.number().int().min(64);

const appConfigShape = {
  buildSettings: buildSettingsSchema.prefault({}),
  port: port.default(3000),
  healthCheckPath: healthCheckPath.default("/"),
  cpuLimit: cpuLimit.default(1),
  memoryLimitMb: memoryLimitMb.default(512),
};

export const appSchema = z.object({
  id: idSchema(idPrefixes.app),
  organisationId: idSchema(idPrefixes.organisation),
  projectId: idSchema(idPrefixes.project),
  serverId: idSchema(idPrefixes.server),
  name: z.string().min(1).max(100),
  // Derived from the name on create, unique per project, never changed afterwards. Routes address apps by it.
  slug,
  source: appSourceSchema,
  ...appConfigShape,
  // Where the app answers now: a full URL, null when no deployment is live. Fetch it as it is.
  url: z.url().nullable(),
  createdAt: timestamp,
});
export type App = z.infer<typeof appSchema>;

export const createAppInputSchema = z.object({
  name: appSchema.shape.name,
  source: appSourceSchema.default({ type: "upload" }),
  ...appConfigShape,
});
export type CreateAppInput = z.infer<typeof createAppInputSchema>;

// No defaults here: an update must not reset fields the caller left out.
export const updateAppInputSchema = z.object({
  name: appSchema.shape.name.optional(),
  buildSettings: buildSettingsSchema.partial().optional(),
  port: port.optional(),
  healthCheckPath: healthCheckPath.optional(),
  cpuLimit: cpuLimit.optional(),
  memoryLimitMb: memoryLimitMb.optional(),
});
export type UpdateAppInput = z.infer<typeof updateAppInputSchema>;
