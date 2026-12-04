import { z } from "zod";
import { createInviteInputSchema, inviteCreatedSchema, invitePreviewSchema, inviteSchema } from "../entities/invite.ts";
import { idSchema } from "../entities/common.ts";
import { idPrefixes } from "../ids.ts";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, twoFactorCodeSchema, userResultSchema } from "./auth.ts";
import { access, defineRoute, deleted } from "./define.ts";

// Invites: a single-use link (seven days) that creates a login, or adds an existing login to projects. No email is sent: the link is in
// the answer to the person who makes it, who passes it on. The owner may invite to any project as any role; a project admin only to
// their own projects, as developer or viewer. Whoever may make an invite may list and revoke it.
const inviteParams = z.object({ invite: idSchema(idPrefixes.invite).describe("Invite id.") });
const inviteToken = z.string().min(1).max(200).describe("The secret after `#` in the invite link.");

export const create = defineRoute({
  operationId: "invitesCreate",
  method: "POST",
  path: "/v1/invites",
  summary: "Invite someone by email, with a role on each of one or more projects. The answer holds the link, shown once. The owner may invite to any project as any role; a project admin only to a project they administer, as developer or viewer. A token needs the elevated scope `members:manage`.",
  access: access.scope("members:manage"),
  body: createInviteInputSchema,
  successStatus: 201,
  response: inviteCreatedSchema,
  errors: ["not_found"], // a project you cannot see
});

export const list = defineRoute({
  operationId: "invitesList",
  method: "GET",
  path: "/v1/invites",
  summary: "List the invites still waiting (not used, not revoked, not expired) that you may manage: all of them for the owner, those that name only projects you administer for a project admin. The links are not shown again.",
  access: access.scope("members:manage"),
  response: z.object({ items: z.array(inviteSchema) }).meta({ id: "InviteList" }),
});

export const revoke = defineRoute({
  operationId: "invitesRevoke",
  method: "DELETE",
  path: "/v1/invites/{invite}",
  summary: "Revoke an invite that has not been used: its link stops working at once. Needs the same standing as making it.",
  access: access.scope("members:manage"),
  params: inviteParams,
  response: deleted(idPrefixes.invite, "DeletedInvite"),
});

export const preview = defineRoute({
  operationId: "invitesPreview",
  method: "POST",
  path: "/v1/invites/preview",
  summary: "What an invite link offers: the email, the projects and roles, and whether that email already has a login. For the invite page; changes nothing. The secret goes in the body, never in the address.",
  access: access.public,
  body: z.object({ token: inviteToken }),
  response: invitePreviewSchema,
  errors: ["invite_invalid"],
});

export const accept = defineRoute({
  operationId: "invitesAccept",
  method: "POST",
  path: "/v1/invites/accept",
  summary: `Use an invite link. For a new email this creates the login with the password given (${PASSWORD_MIN_LENGTH} to ${PASSWORD_MAX_LENGTH} characters). For an email that already has a login, the password must be that login's: it joins the projects. Either way the person is signed in. A project they already belong to keeps its role.`,
  access: access.public,
  body: z.object({ token: inviteToken, password: z.string().min(1).max(PASSWORD_MAX_LENGTH), code: twoFactorCodeSchema.optional().describe("For an account with two-factor sign-in on: the code from the authenticator app, or a recovery code. Without it the answer is `two_factor_required`.") }),
  successStatus: 201,
  response: userResultSchema,
  errors: ["invite_invalid", "invalid_credentials", "two_factor_required", "two_factor_invalid", "two_factor_locked"],
});
