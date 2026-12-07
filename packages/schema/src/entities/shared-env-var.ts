import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { actorSchema } from "./actor.ts";
import { idSchema, slug, timestamp } from "./common.ts";
import { envVarKeySchema, envVarLimits, envVarValueSchema } from "./env-var.ts";
import { environmentKindSchema } from "./environment.ts";

/** A variable set once for the account and linked to projects: every app of a linked project gets it at deploy, unless the app has its own of the same name. */
export const sharedEnvVarLimits = { perAccount: 500 } as const;

const environments = z.array(environmentKindSchema).min(1, "Choose production, preview or both.")
  .refine((e) => new Set(e).size === e.length, "An environment appears twice.");

export const sharedEnvVarSchema = z.object({
  id: idSchema(idPrefixes.sharedEnvVar),
  key: envVarKeySchema,
  value: envVarValueSchema.nullable().describe("The value of a plain variable. Always null for a secret: a shared secret's value is never returned."),
  secret: z.boolean().describe("A secret is encrypted at rest and never shown again, to anyone."),
  environments: environments.describe("Where it applies: `production`, `preview` (every preview), or both."),
  projects: z.array(z.object({ id: idSchema(idPrefixes.project), slug, name: z.string() })).describe("The projects it is linked to. A caller who is not the owner sees only the ones they may see."),
  createdAt: timestamp,
  updatedAt: timestamp,
  updatedBy: actorSchema.describe("Who changed it last."),
}).meta({ id: "SharedEnvVar" });
export type SharedEnvVar = z.infer<typeof sharedEnvVarSchema>;

export const sharedEnvVarListSchema = z.object({ items: z.array(sharedEnvVarSchema) }).meta({ id: "SharedEnvVarList" });

export const sharedEnvVarInputSchema = z.object({
  key: envVarKeySchema,
  value: envVarValueSchema.optional().describe("Leave out to keep the value of an existing variable (to change only where it applies). Required for a new one."),
  secret: z.boolean().optional().describe("Leave out to keep what the variable is now (a new one is plain)."),
  environments,
  projects: z.array(z.string().min(1)).max(1000).describe("The projects to link it to, by slug or id. Replaces the current links; an empty list unlinks it from every project."),
}).meta({ id: "SharedEnvVarInput" });
export type SharedEnvVarInput = z.infer<typeof sharedEnvVarInputSchema>;

export const setManySharedEnvVarsInputSchema = z.object({
  variables: z.array(sharedEnvVarInputSchema).min(1).max(envVarLimits.perAppAndKind)
    .refine((vs) => new Set(vs.map((v) => v.key)).size === vs.length, "A name appears twice."),
}).meta({ id: "SetManySharedEnvVarsInput" });

export const sharedEnvVarsChangedSchema = z.object({
  items: z.array(sharedEnvVarSchema),
  appliesOnNextDeploy: z.literal(true),
  note: z.string().describe("The sentence to show: the change takes effect on the next deploy of each app."),
}).meta({ id: "SharedEnvVarsChanged" });

export const sharedEnvVarDeletedSchema = z.object({
  id: idSchema(idPrefixes.sharedEnvVar),
  key: z.string(),
  deleted: z.literal(true),
  appliesOnNextDeploy: z.literal(true),
  note: z.string(),
}).meta({ id: "DeletedSharedEnvVar" });
