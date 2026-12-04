import { z } from "zod";
import { flagOperators, flagTypes, ROLLOUT_KEY_DEFAULT } from "../flags/evaluate.ts";
import { idPrefixes } from "../ids.ts";
import { openEnum } from "../open-enum.ts";
import { idSchema, timestamp } from "./common.ts";
import { environmentKindSchema } from "./environment.ts";

/** What the API holds flags to. */
export const flagLimits = { flagsPerProject: 200, variants: 20, rules: 50, valuesPerRule: 100, slugMax: 64, descriptionMax: 500 } as const;

/** The variables Basecamp puts into an app at deploy (task 8.6) so the SDK finds the server and the token. */
export const FLAGS_URL_ENV = "CAMP_FLAGS_URL";
export const FLAGS_TOKEN_ENV = "CAMP_FLAGS_TOKEN";

export const flagSlugSchema = z.string().min(1).max(flagLimits.slugMax)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, "Use lowercase letters, digits, dashes and underscores, starting with a letter or digit.")
  .describe("What the app asks for, for example `new-checkout`. Lowercase letters, digits, dashes and underscores. Unique in the project.");
const variantNameSchema = z.string().min(1).max(40).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, "A variant name is letters, digits, dashes and underscores.");
const scalar = z.union([z.string().max(200), z.number(), z.boolean()]);

export const flagVariantSchema = z.object({
  name: variantNameSchema.describe("What rules and rollouts call this value, for example `on`."),
  value: z.unknown().describe("The value the app gets: a boolean, string or number as the flag's type says, or any JSON for a `json` flag."),
}).meta({ id: "FlagVariant" });

export const flagRuleSchema = z.object({
  id: z.string().min(1).max(40).describe("Names the rule in answers (`ruleId`). Made by the server when left out."),
  attribute: z.string().min(1).max(100).describe("The context attribute to look at, for example `plan`."),
  operator: z.enum(flagOperators).describe("`is`, `is_not` (one value), `one_of`, `contains`, `starts_with` (any of the values), `greater_than`, `less_than` (a number), `semver_equal`, `semver_greater`, `semver_less` (a version such as 1.4.0). Values are compared as text, so `true` and \"true\" are equal. An attribute the context lacks matches nothing, except under `is_not`."),
  values: z.array(scalar).min(1).max(flagLimits.valuesPerRule),
  variant: variantNameSchema.describe("The variant served when the rule matches."),
}).meta({ id: "FlagRule" });
export const flagRuleInputSchema = flagRuleSchema.extend({ id: flagRuleSchema.shape.id.optional() }).meta({ id: "FlagRuleInput" });

export const flagRolloutSchema = z.object({
  by: z.string().min(1).max(100).default(ROLLOUT_KEY_DEFAULT).describe("The context attribute that decides which share a caller is in; the same value always lands in the same share. Default `userId`."),
  split: z.array(z.object({ variant: variantNameSchema, percent: z.number().min(0).max(100) })).min(1).max(flagLimits.variants).describe("A percentage for each variant; they add up to 100."),
}).meta({ id: "FlagRollout" });

const envSettingsShape = {
  enabled: z.boolean().describe("Off serves `offVariant` to everyone and ignores the rules and the rollout."),
  offVariant: variantNameSchema.describe("The variant served while the flag is off."),
  fallthrough: variantNameSchema.describe("The variant served when the flag is on and no rule matched and there is no rollout (or the context lacks the rollout's key)."),
  rules: z.array(flagRuleSchema).max(flagLimits.rules).describe("Tried in order; the first that matches decides."),
  rollout: flagRolloutSchema.nullable().describe("After the rules: the share of callers that get each variant."),
};
export const flagEnvironmentSchema = z.object({
  environment: environmentKindSchema,
  ...envSettingsShape,
  updatedAt: timestamp,
}).meta({ id: "FlagEnvironment" });
export type FlagEnvironment = z.infer<typeof flagEnvironmentSchema>;

export const flagSchema = z.object({
  id: idSchema(idPrefixes.flag),
  organisationId: idSchema(idPrefixes.organisation),
  projectId: idSchema(idPrefixes.project),
  slug: flagSlugSchema,
  description: z.string().max(flagLimits.descriptionMax),
  type: openEnum(flagTypes),
  variants: z.array(flagVariantSchema).min(1).max(flagLimits.variants),
  environments: z.array(flagEnvironmentSchema).describe("The settings in `production` and in `preview`."),
  archivedAt: timestamp.nullable().describe("When it was archived (UTC with milliseconds); null while it is not. An archived flag is no longer served to apps."),
  createdAt: timestamp,
  updatedAt: timestamp,
}).meta({ id: "Flag" });
export type Flag = z.infer<typeof flagSchema>;

export const flagListSchema = z.object({ items: z.array(flagSchema), limit: z.number().int() }).meta({ id: "FlagList" });

export const createFlagInputSchema = z.object({
  slug: flagSlugSchema,
  description: z.string().max(flagLimits.descriptionMax).default(""),
  type: z.enum(flagTypes),
  variants: z.array(flagVariantSchema).min(1).max(flagLimits.variants).optional().describe("Left out for a boolean flag: `off` (false) and `on` (true). Needed for the other types."),
  offVariant: variantNameSchema.optional().describe("What each environment serves while off. Default: the first variant."),
  fallthrough: variantNameSchema.optional().describe("What each environment serves when on, before any rule is added. Default: the second variant, or the only one."),
}).meta({ id: "CreateFlagInput" });

export const updateFlagInputSchema = z.object({
  description: z.string().max(flagLimits.descriptionMax).optional(),
  variants: z.array(flagVariantSchema).min(1).max(flagLimits.variants).optional().describe("The whole list, replacing the old. A variant that a rule, rollout, off value or fallthrough uses cannot be left out."),
}).meta({ id: "UpdateFlagInput" });

export const updateFlagEnvironmentInputSchema = z.object({
  enabled: envSettingsShape.enabled.optional(),
  offVariant: envSettingsShape.offVariant.optional(),
  fallthrough: envSettingsShape.fallthrough.optional(),
  rules: z.array(flagRuleInputSchema).max(flagLimits.rules).optional().describe("The whole ordered list, replacing the old."),
  rollout: flagRolloutSchema.nullable().optional().describe("Null removes the rollout."),
}).meta({ id: "UpdateFlagEnvironmentInput" });

const contextSchema = z.record(z.string(), z.union([scalar, z.null()])).default({}).describe("Flat attributes of whoever is asking, for example `{ \"userId\": \"u_1\", \"plan\": \"pro\" }`.");

export const evaluationSchema = z.object({
  slug: z.string(),
  value: z.unknown().describe("The value for this context; null when `reason` is `error`."),
  variant: z.string().nullable(),
  reason: openEnum(["off", "rule", "rollout", "fallthrough", "error"] as const).describe("`off` (the flag is off), `rule` (a rule matched: see `ruleId`), `rollout`, `fallthrough`, or `error` (the definition names a variant it does not have: see `error`)."),
  ruleId: z.string().optional(),
  error: z.string().optional(),
}).meta({ id: "FlagEvaluation" });

export const evaluateFlagsInputSchema = z.object({
  project: z.string().min(1).max(100).describe("Project id or slug."),
  environment: environmentKindSchema,
  context: contextSchema,
  flags: z.array(flagSlugSchema).max(flagLimits.flagsPerProject).optional().describe("Only these flags. Default: every flag that is not archived."),
}).meta({ id: "EvaluateFlagsInput" });
export const evaluateFlagsSchema = z.object({ environment: environmentKindSchema, results: z.array(evaluationSchema) }).meta({ id: "EvaluateFlags" });

/** One flag as an app evaluates it, in one environment: the shared evaluator's own input. */
export const flagDefinitionSchema = z.object({
  slug: flagSlugSchema,
  type: z.enum(flagTypes),
  variants: z.array(flagVariantSchema),
  ...envSettingsShape,
}).meta({ id: "FlagDefinition" });

export const flagDefinitionsSchema = z.object({
  environment: environmentKindSchema,
  version: z.string().describe("Changes whenever any definition does. The same value is the response's `ETag`; send it back as `If-None-Match` to get a 304 when nothing changed."),
  flags: z.array(flagDefinitionSchema),
}).meta({ id: "FlagDefinitions" });
export type FlagDefinitions = z.infer<typeof flagDefinitionsSchema>;

export const flagsTokenSchema = z.object({
  environment: environmentKindSchema,
  token: z.string().describe("The app's read-only flags token for this environment: it reads the definitions and nothing else. It reaches the app as `CAMP_FLAGS_TOKEN` with its next deploy."),
  rotatedAt: timestamp.nullable(),
  note: z.string(),
}).meta({ id: "FlagsToken" });

export const flagsTokenQuerySchema = z.object({ environment: environmentKindSchema.default("production").describe("`production` (the default) or `preview`.") });
