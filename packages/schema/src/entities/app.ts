import { z } from "zod";
import { brand } from "../brand.ts";
import { idPrefixes } from "../ids.ts";
import { branchNameSchema, idSchema, slug, timestamp } from "./common.ts";
import { deploymentSchema } from "./deployment.ts";
import { envVarInputSchema, envVarLimits } from "./env-var.ts";
import { environmentKindSchema, environmentKinds } from "./environment.ts";
import { detectedServiceKinds } from "./git-connection.ts";
import { postgresExtensions } from "./service.ts";

// Defined in common.ts (env-var.ts needs it too, and app.ts imports env-var.ts); still exported from here.
export { branchNameSchema };

export const appSourceSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("upload") }),
  z.object({
    type: z.literal("github"),
    repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/, "Use owner/name"),
    /** The production branch. */
    branch: z.string().min(1).default("main"),
    repositoryId: z.number().int().describe("GitHub's id of the repository: stable when it is renamed or moved (`repo` is then out of date)."),
    installationId: z.number().int().describe("GitHub's id of the installation of this server's GitHub App that reaches the repository."),
  }),
]).meta({ id: "AppSource" });
export type AppSource = z.infer<typeof appSourceSchema>;

/**
 * What the API accepts for an app. The server and the CLI both read these (the CLI checks the same limits before it sends anything), so there is
 * one list. Memory has no upper bound the API can know (the server's own memory is not part of the contract): 1 TB is a sanity limit, not a promise.
 */
export const appLimits = {
  port: { min: 1, max: 65535 },
  cpuLimit: { min: 0.01, max: 256 }, // cores
  memoryLimitMb: { min: 64, max: 1_048_576 },
  nameMaxLength: 100,
  healthCheckPathMaxLength: 2048,
  commandMaxLength: 4096,
  /** How long a Next.js app's previous version keeps running after a deploy, for tabs opened on it (0 turns it off). */
  skewProtectionMinutes: { min: 0, max: 1440 },
  /** How many earlier versions that went live keep their image, log and source for a rollback. */
  rollbackVersions: { min: 1, max: 50 },
  rootDirectoryMaxLength: 255,
} as const;

const controlCharacter = /[\u0000-\u001f\u007f]/; // eslint-disable-line no-control-regex

/** Why this is not a usable root directory, or null when it is: relative, inside what was uploaded, with / between folders. */
export function rootDirectoryProblem(value: string): string | null {
  if (value === "") return "The root directory must not be empty: use . for the top folder.";
  if (value.length > appLimits.rootDirectoryMaxLength) return `The root directory must be at most ${appLimits.rootDirectoryMaxLength} characters.`;
  if (controlCharacter.test(value)) return "The root directory must not contain control characters.";
  if (value.startsWith("/") || /^[a-zA-Z]:/.test(value)) return "The root directory must be relative to the uploaded folder (no leading / and no drive letter).";
  if (value.includes("\\")) return "The root directory must use / between folders, not a backslash.";
  if (value.split("/").includes("..")) return "The root directory must stay inside the uploaded folder: it must not contain ..";
  return null;
}

/** Why this is not a usable health check path, or null: it starts with /, is not very long, and has no space or control character. */
export function healthCheckPathProblem(value: string): string | null {
  if (!value.startsWith("/")) return "The health check path must start with /, for example /health, or / for the home page.";
  if (value.length > appLimits.healthCheckPathMaxLength) return `The health check path must be at most ${appLimits.healthCheckPathMaxLength} characters.`;
  if (/\s/.test(value) || controlCharacter.test(value)) return "The health check path must not contain spaces or control characters.";
  return null;
}

// Unset commands mean "use what the builder detected".
const builder = z.enum(["auto", "dockerfile"]);
const rootDirectory = z.string().superRefine((value, ctx) => {
  const problem = rootDirectoryProblem(value);
  if (problem) ctx.addIssue({ code: "custom", message: problem });
});
const command = z
  .string()
  .min(1)
  .max(appLimits.commandMaxLength)
  .refine((c) => !c.includes("\0"), "A command must not contain a NUL byte.")
  .nullable();
// A build's own limits, separate from the running app's. null means "use the server default" below, so an app saved
// before these existed (its stored settings lack them) behaves the same as one that never set them.
export const defaultBuildMemoryLimitMb = 2048; // a one-page Next.js app with pnpm peaks just over 1,024 MB (measured on the droplet, 2026-12-06)
export const defaultBuildTimeoutMinutes = 30;
export const buildMemoryLimitBounds = { min: 256, max: 65536 } as const; // MB
export const buildTimeoutBounds = { min: 1, max: 240 } as const; // minutes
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

const port = z.number().int().min(appLimits.port.min).max(appLimits.port.max);
const healthCheckPath = z.string().superRefine((value, ctx) => {
  const problem = healthCheckPathProblem(value);
  if (problem) ctx.addIssue({ code: "custom", message: problem });
});
const cpuLimit = z.number().min(appLimits.cpuLimit.min).max(appLimits.cpuLimit.max); // cores
export const defaultSkewProtectionMinutes = 60;
const skewProtectionMinutes = z.number().int().min(appLimits.skewProtectionMinutes.min).max(appLimits.skewProtectionMinutes.max);
export const defaultRollbackVersionsKept = 10;
const rollbackVersionsKept = z.number().int().min(appLimits.rollbackVersions.min).max(appLimits.rollbackVersions.max);
const memoryLimitMb = z.number().int().min(appLimits.memoryLimitMb.min).max(appLimits.memoryLimitMb.max);

const previewEnabled = z.boolean().describe("Whether a push to a branch, or a pull request, makes a preview. Off: only a branch with a domain of its own is deployed.");
const previewPatterns = z.array(z.string().trim().min(1).max(250)).max(50);
export const previewBranchesSchema = z.object({
  enabled: previewEnabled.default(true),
  patterns: previewPatterns.default([]).describe("Which branches get a preview. Empty means every branch. `*` matches any characters, including `/`. A pattern that starts with `!` leaves branches out, for example `[\"*\", \"!dependabot/*\"]`."),
}).meta({ id: "PreviewBranches" });
export type PreviewBranches = z.infer<typeof previewBranchesSchema>;
export const defaultPreviewBranches: PreviewBranches = { enabled: true, patterns: [] };

/** `*` is any characters, everything else is itself. Walked by hand, not a RegExp: `*a*a*a…` against a long name would backtrack for ages, and an admin types these. */
function globMatches(glob: string, name: string): boolean {
  let g = 0, n = 0, star = -1, from = 0;
  while (n < name.length) {
    if (glob[g] === "*") { star = g++; from = n; }
    else if (g < glob.length && glob[g] === name[n]) { g++; n++; }
    else if (star >= 0) { g = star + 1; n = ++from; }
    else return false;
  }
  while (glob[g] === "*") g++;
  return g === glob.length;
}

/** Does the app's preview setting give this branch a preview? No patterns means every branch; `*` is any characters; `!` leaves matches out. A branch with a domain is not asked here. */
export function previewBranchAllowed(settings: PreviewBranches, branch: string): boolean {
  if (!settings.enabled) return false;
  const include = settings.patterns.filter((p) => !p.startsWith("!"));
  const exclude = settings.patterns.filter((p) => p.startsWith("!"));
  return (include.length === 0 || include.some((p) => globMatches(p, branch))) && !exclude.some((p) => globMatches(p.slice(1), branch));
}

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
  // Trimmed: "  web  " is "web", and a name of only spaces is empty.
  name: z.string().trim().min(1).max(appLimits.nameMaxLength),
  // Derived from the name on create, unique per project, never changed afterwards. Routes address apps by it.
  slug,
  source: appSourceSchema,
  ...appConfigShape,
  // Where the app answers now: a full URL, null when no deployment is live. Fetch it as it is.
  url: z.url().nullable(),
  downSince: timestamp.nullable().default(null).describe("Since when the live production version has not answered its health check, UTC with milliseconds; null while it answers, and when nothing is live. The server asks once a minute and sets this after three failures in a row, when it also sends `app.down`. A deployment's `live` status says which version serves, not that it answers: read this for that."),
  deployOnPush: z.boolean().default(true).describe("GitHub apps: whether a push to the production branch deploys it at once. On by default. Off: a push builds nothing for production; deploy with a sync. Previews have their own switch, `previewBranches.enabled`."),
  previewBranches: previewBranchesSchema.prefault({}).describe("Which branches other than the production branch get a preview deployment. Default: every branch."),
  previewsFromForks: z.boolean().default(false).describe("Whether a pull request from a fork gets a preview. Off by default: a fork's code is built with the preview variables, which can hold secrets. Only a project admin turns it on."),
  skewProtectionMinutes: skewProtectionMinutes.default(defaultSkewProtectionMinutes).describe("Next.js apps only: how many minutes the previous version keeps running after a deploy so tabs opened on it keep working (0 turns it off, at most 1440). Default 60. Only the immediately previous version is kept."),
  rollbackVersionsKept: rollbackVersionsKept.default(defaultRollbackVersionsKept).describe("How many earlier versions that went live are kept so a rollback can reach them, besides the one serving now (1 to 50). Default 10. Older ones lose their image, log and source."),
  createdAt: timestamp,
}).meta({ id: "App" });
export type App = z.infer<typeof appSchema>;

// Only upload can be deployed in this version, so a github source is refused here, in words, instead of being saved and failing at the first deploy.
const uploadOnlySource = appSourceSchema.refine((s) => s.type === "upload", {
  message: `An app is created from a GitHub repository with \`${brand.cliCommand} apps import <owner/name>\`. Here leave source out (or send { "type": "upload" }) and deploy a folder with \`${brand.cliCommand} deploy\`.`,
  path: ["type"],
});

export const createAppInputSchema = z.object({
  name: appSchema.shape.name,
  source: uploadOnlySource.default({ type: "upload" }),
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
  skewProtectionMinutes: skewProtectionMinutes.optional(),
  rollbackVersionsKept: rollbackVersionsKept.optional(),
  previewsFromForks: z.boolean().optional().describe("Turning it on needs the project admin role (a fork's build can read the preview variables)."),
  previewBranches: z.object({ enabled: previewEnabled.optional(), patterns: previewPatterns.optional() }).optional()
    .describe("Which branches get a preview: send `enabled`, `patterns` or both; what is left out stays. Needs the owner or a project admin. Applies at once."),
  deployOnPush: z.boolean().optional().describe("GitHub apps only: whether a push to the production branch deploys it. Needs the owner or a project admin. Applies at once."),
  productionBranch: branchNameSchema.optional().describe("GitHub apps only: the branch that deploys to production. Needs the owner or a project admin. Deploys nothing by itself: the next push to the branch, or a sync, does."),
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

/** The build settings an import sets. A field left out keeps the default (`null` commands: what the automatic build detects). */
export const importBuildSettingsSchema = z.object({
  rootDirectory: rootDirectory.optional().describe("The folder of the repository to build. Defaults to the repository root (`.`)."),
  installCommand: command.optional(),
  buildCommand: command.optional(),
  startCommand: command.optional(),
}).meta({ id: "ImportBuildSettings" });

/** A variable set at import time: for the kinds in `target`, before the first deploy is queued, so the first build sees it. */
export const importEnvVarSchema = z.object({
  key: envVarInputSchema.shape.key,
  value: envVarInputSchema.shape.value.optional().describe("The value. Leave it out when `generate` is given."),
  generate: z.enum(["secret", "appUrl"]).optional().describe("Instead of `value`: `secret` makes a random 32-byte secret (base64url) and stores it as a secret; `appUrl` sets the app's production address (production only)."),
  secret: z.boolean().default(false).describe("A secret is encrypted at rest and hidden from the log of the build."),
  target: z.array(environmentKindSchema).min(1).max(environmentKinds.length).default([...environmentKinds]).describe("`production`, `preview`, or both (the default)."),
}).refine((v) => (v.value === undefined) !== (v.generate === undefined), "Give a value or generate, not both.").meta({ id: "ImportEnvVar" });

/** A database or bucket an import creates and attaches before the first deploy, as the inspection suggests. */
export const importServiceSchema = z.object({
  kind: z.enum(detectedServiceKinds),
  variable: z.string().regex(/^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$/, "Capital letters, digits and single underscores, starting with a letter").max(64).optional()
    .describe("Postgres and Redis: the variable it is attached as (default DATABASE_URL or REDIS_URL). A bucket: the prefix of its variables (default S3), at most 30 characters."),
  extensions: z.array(z.enum(postgresExtensions)).optional().describe("Postgres only: `vector` creates the database with pgvector."),
}).meta({ id: "ImportService" });

export const importEnvVarsSchema = z.array(importEnvVarSchema).max(envVarLimits.perAppAndKind)
  .refine((vs) => {
    const seen = new Set<string>();
    for (const v of vs) for (const t of v.target) { const k = `${t}\0${v.key}`; if (seen.has(k)) return false; seen.add(k); }
    return true;
  }, "A name appears twice for the same target.");

export const importAppInputSchema = z.object({
  repository: z.string().trim().min(1).max(200).describe("The repository as `owner/name`, or GitHub's numeric repository id. It must be one this server's GitHub App can see."),
  name: appSchema.shape.name.optional().describe("The app's name. Defaults to the repository's name."),
  branch: branchNameSchema.optional().describe("The production branch. Defaults to `main` when the repository has a branch of that name, otherwise the repository's default branch."),
  rootDirectory: rootDirectory.optional().describe("The folder of the repository to build, relative to its root. Defaults to the repository root (`.`). `buildSettings.rootDirectory` wins when both are sent."),
  buildSettings: importBuildSettingsSchema.optional(),
  port: port.optional(),
  healthCheckPath: healthCheckPath.optional(),
  env: importEnvVarsSchema.optional().describe("Environment variables to set before the first deploy is queued."),
  services: z.array(importServiceSchema).max(5).optional().describe("Databases and buckets to create for the app (named after it) and attach before the first deploy: pass back what the inspection's `services` suggests. The owner only, since creating storage is the owner's."),
}).meta({ id: "ImportAppInput" });
export type ImportAppInput = z.infer<typeof importAppInputSchema>;

export const importedAppSchema = z.object({
  app: appSchema,
  deployment: deploymentSchema.describe("The production deployment of the branch's latest commit, just queued."),
}).meta({ id: "ImportedApp" });

export const syncAppInputSchema = z.object({
  force: z.boolean().optional().describe("Deploy even when the latest commit of the production branch is already live."),
}).meta({ id: "SyncAppInput" });
