import { protectionSchema, updateProtectionInputSchema } from "../entities/protection.ts";
import { access, defineRoute } from "./define.ts";
import { projectParams } from "./projects.ts";

// Deployment protection (task 10.2). The pages visitors see (the sign-in hop, the password page) are not part of this contract: they are in the reserved `/_basecamp/protection/*` folder of each app's address.
const base = "/v1/projects/{project}/protection";

export const get = defineRoute({
  operationId: "protectionGet",
  method: "GET",
  path: base,
  summary: "A project's deployment protection: what it covers (`off`, `previews`, or `all` = previews and production, custom domains included), how a visitor gets in (`signin`: a member of the project signs in to Basecamp; `password`: one shared password), whether a password is saved (never shown) and whether this server can enforce it. A member may read.",
  access: access.authenticated,
  params: projectParams,
  response: protectionSchema,
});

export const update = defineRoute({
  operationId: "protectionSet",
  method: "PATCH",
  path: base,
  summary: "Change a project's deployment protection. Fields left out are kept. `mode` is `off`, `previews` or `all`; `method` is `signin` (members of the project) or `password` (the shared `password`, which `password` sets or replaces and which is stored hashed). The `password` method needs a password saved before protection is on. Changing the method or the password signs everyone out of the protected addresses. Turning protection on needs a server that can enforce it (`available` in the answer). Needs a project admin and the `deploy` scope.",
  access: access.scope("deploy"),
  params: projectParams,
  body: updateProtectionInputSchema,
  response: protectionSchema,
  errors: ["conflict"],
});
