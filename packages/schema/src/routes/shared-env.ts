import { z } from "zod";
import { setManySharedEnvVarsInputSchema, sharedEnvVarDeletedSchema, sharedEnvVarInputSchema, sharedEnvVarListSchema, sharedEnvVarsChangedSchema } from "../entities/shared-env-var.ts";
import { access, defineRoute } from "./define.ts";

// Account-level variables (Q-23): set once, linked to projects. An app's own variable of the same name wins at deploy.
const base = "/v1/env/shared";

export const list = defineRoute({
  operationId: "envSharedList",
  method: "GET",
  path: base,
  summary: "List the account's shared variables, by name. The owner sees all of them; anyone else sees those linked to a project they may see (and only those projects). A plain value is shown; a secret's `value` is always null.",
  access: access.authenticated,
  response: sharedEnvVarListSchema,
});

export const set = defineRoute({
  operationId: "envSharedSet",
  method: "POST",
  path: base,
  summary: "Set one shared variable: create it, or replace the one with that name, with the environments it applies to and the projects it is linked to (which replace the current links). Owner only; a token needs the `deploy` scope and no project list. Takes effect on the next deploy of each linked app.",
  access: access.scope("deploy"),
  body: sharedEnvVarInputSchema,
  response: sharedEnvVarsChangedSchema,
  errors: ["not_found"], // a project that does not exist
});

export const setMany = defineRoute({
  operationId: "envSharedSetMany",
  method: "PATCH",
  path: base,
  summary: "Set several shared variables in one call, all or none (for importing a `.env` file). Variables not listed are kept. Same rules as envSharedSet.",
  access: access.scope("deploy"),
  body: setManySharedEnvVarsInputSchema,
  response: sharedEnvVarsChangedSchema,
  errors: ["not_found"],
});

export const remove = defineRoute({
  operationId: "envSharedDelete",
  method: "DELETE",
  path: `${base}/{key}`,
  summary: "Delete a shared variable and its links. Owner only. Apps keep it until their next deploy.",
  access: access.scope("deploy"),
  params: z.object({ key: z.string().min(1).max(256).describe("The variable's name.") }),
  response: sharedEnvVarDeletedSchema,
  errors: ["not_found"],
});
