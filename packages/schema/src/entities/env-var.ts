import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { actorSchema } from "./actor.ts";
import { branchNameSchema, idSchema, timestamp } from "./common.ts";
import { environmentKindSchema } from "./environment.ts";

/** What the API accepts for environment variables. The CLI checks the same limits before it sends anything. */
export const envVarLimits = {
  keyMaxLength: 256,
  valueMaxBytes: 64 * 1024,
  perAppAndKind: 500,
} as const;

/** Names the platform sets itself on every app container; a variable with one of these names would be overridden or would break the app. */
export const reservedEnvVarKeys = ["PORT"] as const;

const key = z
  .string()
  .max(envVarLimits.keyMaxLength, `A variable name is at most ${envVarLimits.keyMaxLength} characters.`)
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "A variable name uses letters, digits and underscores, and does not start with a digit.")
  .refine((k) => !(reservedEnvVarKeys as readonly string[]).includes(k), `That name is set by the platform itself (${reservedEnvVarKeys.join(", ")}) and cannot be changed.`);

// A NUL cannot be stored in the database or passed in an environment. The messages never repeat the value.
const value = z
  .string()
  .refine((v) => new TextEncoder().encode(v).length <= envVarLimits.valueMaxBytes, `A value is at most ${envVarLimits.valueMaxBytes / 1024} KiB.`)
  .refine((v) => !v.includes("\u0000"), "A value cannot contain a NUL character.");

export const envVarKeySchema = key;
export const envVarValueSchema = value;

export const envVarSchema = z.object({
  id: idSchema(idPrefixes.envVar),
  appId: idSchema(idPrefixes.app),
  kind: environmentKindSchema,
  key,
  branch: branchNameSchema.nullable().describe("The git branch this variable is for. Null for a general variable. Only a preview variable has one: a preview of that branch gets this value in place of the general preview value of the same name."),
  value: value.nullable().describe("The value. Null for a secret the caller may not read: the variable exists, its value is hidden."),
  secret: z.boolean().describe("A secret is encrypted at rest and its value is returned only to an owner, a project admin, or a token with the scope `secrets:read`."),
  createdAt: timestamp,
  updatedAt: timestamp,
  updatedBy: actorSchema.describe("Who changed it last."),
}).meta({ id: "EnvVar" });
export type EnvVar = z.infer<typeof envVarSchema>;

export const envVarListSchema = z.object({ items: z.array(envVarSchema) }).meta({ id: "EnvVarList" });

/** The message for a production variable that names a branch (the route checks it: the kind is in the path). */
export const productionBranchMessage = "A variable for one branch must be a preview variable: production has no branch to pick.";

const branchInput = branchNameSchema.optional().describe("Preview only: the git branch this variable is for. Leave out for a general variable. A preview of this branch gets this value; other previews get the general one.");

export const envVarInputSchema = z.object({
  key,
  value,
  branch: branchInput,
  secret: z.boolean().optional().describe("Leave out to keep what the variable is now (a new one is plain)."),
}).meta({ id: "EnvVarInput" });
export type EnvVarInput = z.infer<typeof envVarInputSchema>;

export const setManyEnvVarsInputSchema = z.object({
  variables: z.array(envVarInputSchema).min(1).max(envVarLimits.perAppAndKind)
    .refine((vs) => new Set(vs.map((v) => `${v.branch ?? ""}\u0000${v.key}`)).size === vs.length, "A name appears twice (for the same branch)."),
}).meta({ id: "SetManyEnvVarsInput" });

/** The sentence every successful change carries: a variable reaches the app with its next deploy. */
export const envVarChangeNote = "This takes effect on the next deploy. The running version is not touched.";

export const envVarsChangedSchema = z.object({
  items: z.array(envVarSchema),
  appliesOnNextDeploy: z.literal(true),
  note: z.string().describe("The sentence to show: the change takes effect on the next deploy."),
}).meta({ id: "EnvVarsChanged" });

export const envVarDeletedSchema = z.object({
  id: idSchema(idPrefixes.envVar),
  key: z.string(),
  branch: branchNameSchema.nullable(),
  kind: environmentKindSchema,
  deleted: z.literal(true),
  appliesOnNextDeploy: z.literal(true),
  note: z.string(),
}).meta({ id: "DeletedEnvVar" });
