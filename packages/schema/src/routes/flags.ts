import { z } from "zod";
import {
  createFlagInputSchema, evaluateFlagsInputSchema, evaluateFlagsSchema, flagDefinitionsSchema, flagListSchema, flagSchema, flagsTokenQuerySchema, flagsTokenSchema,
  updateFlagEnvironmentInputSchema, updateFlagInputSchema,
} from "../entities/flag.ts";
import { environmentKindSchema } from "../entities/environment.ts";
import { access, defineRoute, queryBoolean } from "./define.ts";
import { appParams } from "./apps.ts";
import { projectParams } from "./projects.ts";

// Feature flags (task 8.5). A flag belongs to a project and has settings in `production` and in `preview`. Apps read the definitions with their own flags token
// (`flagsDefinitions`) and evaluate locally with the evaluator in `flags/evaluate.ts`; `flagsEvaluate` answers the same question on the server.

export const flagParams = projectParams.extend({ flag: z.string().min(1).max(100).describe("The flag's slug or id (`flg_...`).") });
const flagEnvironmentParams = flagParams.extend({ environment: environmentKindSchema.describe("`production` or `preview`.") });
const base = "/v1/projects/{project}/flags";

export const list = defineRoute({
  operationId: "flagsList",
  method: "GET",
  path: base,
  summary: "List a project's flags with their settings in each environment. Archived flags are left out unless asked for. A viewer may read; a token needs `flags:read`.",
  access: access.scope("flags:read"),
  params: projectParams,
  query: z.object({ archived: queryBoolean("Also list archived flags.").optional() }),
  response: flagListSchema,
});

export const create = defineRoute({
  operationId: "flagsCreate",
  method: "POST",
  path: base,
  summary: "Create a flag, off in both environments. A boolean flag gets the variants `off` (false) and `on` (true); the other types need their variants. Needs the developer role and a token with `flags:write`. At most 200 per project.",
  access: access.scope("flags:write"),
  params: projectParams,
  body: createFlagInputSchema,
  successStatus: 201,
  response: flagSchema,
  errors: ["conflict"],
});

export const get = defineRoute({
  operationId: "flagsGet",
  method: "GET",
  path: `${base}/{flag}`,
  summary: "One flag by slug or id, with its variants and its settings in each environment. A viewer may read; a token needs `flags:read`.",
  access: access.scope("flags:read"),
  params: flagParams,
  response: flagSchema,
});

export const update = defineRoute({
  operationId: "flagsUpdate",
  method: "PATCH",
  path: `${base}/{flag}`,
  summary: "Change a flag's description or replace its variants. The type and the slug do not change. A variant still used by an off value, a fallthrough, a rule or a rollout cannot be dropped. Needs the developer role and `flags:write`.",
  access: access.scope("flags:write"),
  params: flagParams,
  body: updateFlagInputSchema,
  response: flagSchema,
  errors: ["conflict"],
});

export const archive = defineRoute({
  operationId: "flagsArchive",
  method: "POST",
  path: `${base}/{flag}/archive`,
  summary: "Archive a flag: apps stop receiving it at once (their code falls back to its default) and it can no longer be changed. Its slug stays taken. Needs the developer role and `flags:write`.",
  access: access.scope("flags:write"),
  params: flagParams,
  response: flagSchema,
});

export const unarchive = defineRoute({
  operationId: "flagsUnarchive",
  method: "POST",
  path: `${base}/{flag}/unarchive`,
  summary: "Bring an archived flag back with the settings it had. Needs the developer role and `flags:write`.",
  access: access.scope("flags:write"),
  params: flagParams,
  response: flagSchema,
});

export const environmentUpdate = defineRoute({
  operationId: "flagsEnvironmentUpdate",
  method: "PATCH",
  path: `${base}/{flag}/environments/{environment}`,
  summary: "Change a flag in one environment: turn it on or off, set the off value and the fallthrough, replace the ordered rules or the percentage rollout. Fields left out are kept. Apps see the change within seconds, with no redeploy. Needs the developer role and `flags:write`.",
  access: access.scope("flags:write"),
  params: flagEnvironmentParams,
  body: updateFlagEnvironmentInputSchema,
  response: flagSchema,
  errors: ["conflict"],
});

export const evaluate = defineRoute({
  operationId: "flagsEvaluate",
  method: "POST",
  path: "/v1/flags/evaluate",
  summary: "Say what each flag (or the ones named) serves for a context in an environment, and why: the same answer an app's SDK gets from the definitions. Changes nothing. A viewer may call it; a token needs `flags:read`.",
  access: access.scope("flags:read"),
  body: evaluateFlagsInputSchema,
  response: evaluateFlagsSchema,
});

export const definitions = defineRoute({
  operationId: "flagsDefinitions",
  method: "GET",
  path: "/v1/flags/definitions",
  summary: "Every flag of the app's project in one environment, as the app evaluates it. Authenticated by the app's flags token (`Authorization: Bearer <CAMP_FLAGS_TOKEN>`), which is for one app and one environment and reads nothing else. The answer has an `ETag`; send it back as `If-None-Match` and an unchanged set answers 304 with no body. Archived flags are left out.",
  access: access.public,
  query: z.object({ environment: environmentKindSchema.describe("Must be the environment the token is for.") }),
  response: flagDefinitionsSchema,
  errors: ["auth_required", "token_invalid"],
});

const tokenPath = "/v1/projects/{project}/apps/{app}/flags/token";

export const tokenGet = defineRoute({
  operationId: "flagsTokenGet",
  method: "GET",
  path: tokenPath,
  summary: "Show the app's flags token for an environment (made on first use). It reaches the app as `CAMP_FLAGS_TOKEN` with its next deploy. Needs a project admin, the owner, or a token with `secrets:read`. Recorded in the audit log.",
  access: access.scope("secrets:read"),
  params: appParams,
  query: flagsTokenQuerySchema,
  response: flagsTokenSchema,
});

export const tokenRotate = defineRoute({
  operationId: "flagsTokenRotate",
  method: "POST",
  path: `${tokenPath}/rotate`,
  summary: "Make a new flags token for an environment. The old one stops working at once, so the running app keeps its last definitions until it is deployed again with the new token. Needs a project admin, the owner, or a token with `secrets:read`.",
  access: access.scope("secrets:read"),
  params: appParams,
  query: flagsTokenQuerySchema,
  response: flagsTokenSchema,
});
