import { z } from "zod";
import { branchNameSchema } from "../entities/common.ts";
import { envVarDeletedSchema, envVarInputSchema, envVarListSchema, envVarsChangedSchema, setManyEnvVarsInputSchema } from "../entities/env-var.ts";
import { environmentKindSchema } from "../entities/environment.ts";
import { access, defineRoute } from "./define.ts";
import { appParams } from "./apps.ts";

export const envParams = appParams.extend({ kind: environmentKindSchema.describe("`production`, or `preview` (applies to every preview of the app).") });
export const envKeyParams = envParams.extend({ key: z.string().min(1).max(256).describe("The variable's name.") });

const base = "/v1/projects/{project}/apps/{app}/env/{kind}";

export const list = defineRoute({
  operationId: "envList",
  method: "GET",
  path: base,
  summary: "List an app's variables for one environment kind, by name (a preview list can hold a general variable and a branch's variable of the same name; `branch` tells them apart). Needs at least the developer role. A plain value is shown to anyone who may list. A secret's `value` is null unless the caller is an owner, a project admin, or holds `secrets:read`.",
  access: access.scope("deploy"),
  params: envParams,
  response: envVarListSchema,
});

export const set = defineRoute({
  operationId: "envSet",
  method: "POST",
  path: base,
  summary: "Set one variable: create it, or replace the one with that name (and `branch`: a preview variable may be for one git branch, which wins over the general preview variable of the same name for that branch's preview). Developers may create and replace variables, secrets too: replacing a secret never shows its old value, and it stays secret unless `secret: false` is sent. Takes effect on the next deploy (see appliesOnNextDeploy).",
  access: access.scope("deploy"),
  params: envParams,
  body: envVarInputSchema,
  response: envVarsChangedSchema,
});

export const setMany = defineRoute({
  operationId: "envSetMany",
  method: "PATCH",
  path: base,
  summary: "Set several variables in one call, all or none (for importing a `.env` file). Variables not listed are kept. Same rules as envSet. Takes effect on the next deploy.",
  access: access.scope("deploy"),
  params: envParams,
  body: setManyEnvVarsInputSchema,
  response: envVarsChangedSchema,
});

export const remove = defineRoute({
  operationId: "envDelete",
  method: "DELETE",
  path: `${base}/{key}`,
  summary: "Delete one variable, the general one or (with `branch`) the one for that git branch. Deleting a secret needs a project admin, the owner, or a token with `secrets:read`. Takes effect on the next deploy.",
  access: access.scope("deploy"),
  params: envKeyParams,
  query: z.object({ branch: branchNameSchema.optional().describe("Delete the variable for this git branch. Leave out for the general variable of that name.") }),
  response: envVarDeletedSchema,
});
