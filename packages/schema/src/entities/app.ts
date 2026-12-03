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
]).meta({ id: "AppSource" });
export type AppSource = z.infer<typeof appSourceSchema>;

// Unset commands mean "use what the builder detected".
const builder = z.enum(["auto", "dockerfile"]);
const rootDirectory = z.string();
const command = z.string().min(1).nullable();
// A build's own limits, separate from the running app's. null means "use the server default" below, so an app saved
// before these existed (its stored settings lack them) behaves the same as one that never set them.
export const defaultBuildMemoryLimitMb = 1024;
export const defaultBuildTimeoutMinutes = 30;
export const buildMemoryLimitBounds = { min: 256, max: 65536 } as const; // MB
export const buildTimeoutBounds = { min: 1, max: 360 } as const; // minutes
const buildMemoryLimitMb = z.number().int().min(buildMemoryLimitBounds.min).max(buildMemoryLimitBounds.max).nullable();
const buildTimeoutMinutes = z.number().int().min(buildTimeoutBounds.min).max(buildTimeoutBounds.max).nullable();

export const buildSettingsSchema = z.object({
  builder: builder.default("auto"),
  rootDirectory: rootDirectory.default("."),
  installCommand: command.default(null),
  buildCommand: command.default(null),
  startCommand: command.default(null),
  buildMemoryLimitMb: buildMemoryLimitMb.default(null),
  buildTimeoutMinutes: buildTimeoutMinutes.default(null),
}).meta({ id: "BuildSettings" });
export type BuildSettings = z.infer<typeof buildSettingsSchema>;
/** What the database may hold: rows saved before the two build limits existed lack them. */
export type StoredBuildSettings = Omit<BuildSettings, "buildMemoryLimitMb" | "buildTimeoutMinutes"> &
  Partial<Pick<BuildSettings, "buildMemoryLimitMb" | "buildTimeoutMinutes">>;
// Not `buildSettingsSchema.partial()`: that still fills each missing field with its default, which would reset
// what an update left out. Here a field that is not sent stays undefined.
export const updateBuildSettingsSchema = z.object({
  builder: builder.optional(),
  rootDirectory: rootDirectory.optional(),
  installCommand: command.optional(),
  buildCommand: command.optional(),
  startCommand: command.optional(),
  buildMemoryLimitMb: buildMemoryLimitMb.optional(),
  buildTimeoutMinutes: buildTimeoutMinutes.optional(),
}).meta({ id: "UpdateBuildSettings" });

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
}).meta({ id: "App" });
export type App = z.infer<typeof appSchema>;

export const createAppInputSchema = z.object({
  name: appSchema.shape.name,
  source: appSourceSchema.default({ type: "upload" }),
  ...appConfigShape,
}).meta({ id: "CreateAppInput" });
export type CreateAppInput = z.infer<typeof createAppInputSchema>;

// No defaults here: an update must not reset fields the caller left out.
export const updateAppInputSchema = z.object({
  name: appSchema.shape.name.optional(),
  buildSettings: updateBuildSettingsSchema.optional(),
  port: port.optional(),
  healthCheckPath: healthCheckPath.optional(),
  cpuLimit: cpuLimit.optional(),
  memoryLimitMb: memoryLimitMb.optional(),
}).meta({ id: "UpdateAppInput" });
export type UpdateAppInput = z.infer<typeof updateAppInputSchema>;

// What an update answers: the app as it is now, and whether the change reaches the running app. Only a new
// deployment picks up port, health check, limits and build settings; a rename is immediate. `note` is the sentence
// to show, null when there is nothing to say.
export const appUpdatedSchema = appSchema.extend({
  appliesOnNextDeploy: z.boolean(),
  note: z.string().nullable(),
}).meta({ id: "AppUpdated" });
export type AppUpdated = z.infer<typeof appUpdatedSchema>;
