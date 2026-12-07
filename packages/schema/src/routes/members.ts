import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { memberSchema, setProjectMemberRoleInputSchema } from "../entities/project-member.ts";
import { access, defineRoute, deleted } from "./define.ts";
import { projectParams } from "./projects.ts";

// A project's members. Any member may see who else is in the project; changing a role or removing someone needs a project admin or the owner.
// An admin manages developers and viewers; changing or removing an admin, or making one, is the owner's.
export const memberParams = projectParams.extend({ user: z.string().min(1).max(254).describe("The member's user id, or their email.") });

const base = "/v1/projects/{project}/members";

export const list = defineRoute({
  operationId: "membersList",
  method: "GET",
  path: base,
  summary: "List the project's members with their role. Any member of the project may read it. The owner can reach every project, listed or not.",
  access: access.authenticated,
  params: projectParams,
  response: z.object({ items: z.array(memberSchema) }).meta({ id: "MemberList" }),
});

export const set = defineRoute({
  operationId: "membersSet",
  method: "PATCH",
  path: `${base}/{user}`,
  summary: "Change a member's role. It applies from their next request. A project admin may set developer or viewer on a developer or viewer; anything involving the admin role is the owner's. Someone who stops being an admin loses the invites they made for the project that are still waiting. A token needs the elevated scope `members:manage`.",
  access: access.scope("members:manage"),
  params: memberParams,
  body: setProjectMemberRoleInputSchema,
  response: memberSchema,
});

export const remove = defineRoute({
  operationId: "membersRemove",
  method: "DELETE",
  path: `${base}/{user}`,
  summary: "Remove a member from the project. From their next request they cannot see it, a token of theirs limited to this project grants nothing, and the invites they made for it that are still waiting stop working; their sessions and their access to other projects are untouched. Removing a project admin is the owner's. A token needs the elevated scope `members:manage`.",
  access: access.scope("members:manage"),
  params: memberParams,
  response: deleted(idPrefixes.user, "DeletedMember"),
});
