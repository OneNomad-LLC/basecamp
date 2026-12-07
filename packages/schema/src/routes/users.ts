import { z } from "zod";
import { idSchema } from "../entities/common.ts";
import { userListItemSchema } from "../entities/user.ts";
import { idPrefixes } from "../ids.ts";
import { access, defineRoute, deleted } from "./define.ts";

// The owner's view of everyone with a login. Removing a user ends everything of theirs at once.
const userParams = z.object({ user: idSchema(idPrefixes.user).describe("User id.") });

export const list = defineRoute({
  operationId: "usersList",
  method: "GET",
  path: "/v1/users",
  summary: "List everyone with a login, each with their projects and roles. Owner only. A token needs the elevated scope `members:manage` and no project list.",
  access: access.scope("members:manage"),
  response: z.object({ items: z.array(userListItemSchema) }).meta({ id: "UserList" }),
});

export const remove = defineRoute({
  operationId: "usersRemove",
  method: "DELETE",
  path: "/v1/users/{user}",
  summary: "Remove a user: their sessions and tokens stop working at once, their memberships go, and the invites they made that are still waiting stop working. Their audit history stays. The owner cannot be removed. Owner only. A token needs the elevated scope `members:manage` and no project list.",
  access: access.scope("members:manage"),
  params: userParams,
  response: deleted(idPrefixes.user, "DeletedUser"),
  errors: ["conflict"], // the owner
});

export const twoFactorReset = defineRoute({
  operationId: "usersTwoFactorReset",
  method: "POST",
  path: "/v1/users/{user}/two-factor/reset",
  summary: "Turn off another person's two-factor sign-in, for someone who lost their authenticator app and recovery codes. Their browser sessions end; their tokens keep working. Owner only, and only in the browser: a token cannot do it. Not for your own account (use the Account screen).",
  access: access.session,
  params: userParams,
  response: z.object({ id: idSchema(idPrefixes.user), reset: z.literal(true) }).meta({ id: "TwoFactorReset" }),
  errors: ["conflict"], // own_account, two_factor_off
});
