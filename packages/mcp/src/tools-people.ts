import { idSchema } from "@onenomad/schema/entities/common";
import { projectRoles } from "@onenomad/schema/entities/project-role";
import { idPrefixes } from "@onenomad/schema/ids";
import { z } from "zod";
import { project, tool, written, read, dry, plural, type ToolDef } from "./kit.ts";

// A project's settings, who is in it (members, invites) and everyone with a login (users).
const role = z.enum(projectRoles).describe("`admin`, `developer` or `viewer`.");
const member = z.string().min(1).describe("The member's user id (`usr_...`) or email.");
const inviteId = idSchema(idPrefixes.invite).describe("Invite id (`inv_...`), from list_invites.");

export const peopleTools: ToolDef[] = [
  tool({
    name: "get_project", title: "Get a project", ops: ["projectsGet"], input: z.object({ project }),
    description: "One project: its id, name, slug and when it was made. list_projects gives every project with its apps in one call.",
    run: async (a, { client, signal }) => {
      const p = await client.projectsGet({ params: { project: a.project }, signal });
      return read(p, `${p.name} (${p.slug}, ${p.id}), made ${p.createdAt}.`);
    },
  }),
  tool({
    name: "update_project", title: "Rename a project", ops: ["projectsUpdate"], idempotent: true,
    input: z.object({ project, name: z.string().min(1).max(100).describe("The new name. The slug never changes.") }),
    description: "Rename a project. Its slug, which addresses and commands use, is stable. Needs the `deploy` scope and a project admin (or the owner).",
    run: async (a, { client, signal }) => written(await client.projectsUpdate({ params: { project: a.project }, body: { name: a.name }, dryRun: dry(a), signal }), (p) => `Renamed ${p.slug} to "${p.name}".`),
  }),
  tool({
    name: "list_members", title: "List a project's members", ops: ["membersList"], input: z.object({ project }),
    description: "List the people in a project with their role (`admin`, `developer`, `viewer`). Any member of the project may read it. Returns `{ items }`.",
    run: async (a, { client, signal }) => {
      const l = await client.membersList({ params: { project: a.project }, signal });
      return read(l, `${plural(l.items.length, "member")}.${l.items.map((m) => `\n${m.user.email} (${m.user.id}): ${m.role}`).join("")}`);
    },
  }),
  tool({
    name: "set_member_role", title: "Change a member's role", ops: ["membersSet"], idempotent: true,
    input: z.object({ project, user: member, role }),
    description: "Change a member's role on a project; it applies from their next request. A project admin may set developer or viewer on a developer or viewer; anything that involves the admin role is the owner's. Needs the elevated `members:manage` scope.",
    run: async (a, { client, signal }) => written(await client.membersSet({ params: { project: a.project, user: a.user }, body: { role: a.role }, dryRun: dry(a), signal }), (m) => `${m.user.email} is now ${m.role} on ${a.project}.`),
  }),
  tool({
    name: "remove_member", title: "Remove a member from a project", ops: ["membersRemove"], destructive: true, idempotent: true,
    input: z.object({ project, user: member }),
    description: "Take a person out of a project: from their next request they cannot see it, a token of theirs limited to it grants nothing, and the invites they made for it that are still waiting stop working. Their login and their other projects are untouched. Removing an admin is the owner's. Needs the elevated `members:manage` scope. Call with `dry_run: true` first.",
    run: async (a, { client, signal }) => written(await client.membersRemove({ params: { project: a.project, user: a.user }, dryRun: dry(a), signal }), (r) => `Removed ${r.id} from ${a.project}.`),
  }),
  tool({
    name: "create_invite", title: "Invite someone", ops: ["invitesCreate"],
    input: z.object({
      email: z.string().min(1).max(254).describe("Who to invite."),
      projects: z.array(z.object({ project, role })).min(1).max(20).describe("The projects to join and the role on each."),
    }),
    description: "Invite someone by email with a role on each of one or more projects. No email is sent: the answer's `link` (valid seven days, single use) is shown once, and only in the structured result, never in the text; hand it to the person. The owner may invite to any project as any role; an admin only to their own projects as developer or viewer. Needs the elevated `members:manage` scope.",
    run: async (a, { client, signal }) => written(
      await client.invitesCreate({ body: { email: a.email, projects: a.projects }, dryRun: dry(a), signal }),
      (i) => `Invited ${i.email} (${i.id}) to ${i.projects.map((p) => `${p.project.slug} as ${p.role}`).join(", ")}, until ${i.expiresAt}. The link is in \`link\` of the structured result, shown once.`),
  }),
  tool({
    name: "list_invites", title: "List pending invites", ops: ["invitesList"], input: z.object({}),
    description: "List the invites still waiting (not used, revoked or expired) that you may manage: all for the owner, those that name only projects you administer for an admin. The links are not shown again. Needs the elevated `members:manage` scope. Returns `{ items }`.",
    run: async (_a, { client, signal }) => {
      const l = await client.invitesList({ signal });
      return read(l, `${plural(l.items.length, "pending invite")}.${l.items.map((i) => `\n${i.id} ${i.email}: ${i.projects.map((p) => `${p.project.slug} ${p.role}`).join(", ")}, expires ${i.expiresAt}`).join("")}`);
    },
  }),
  tool({
    name: "revoke_invite", title: "Revoke an invite", ops: ["invitesRevoke"], destructive: true, idempotent: true,
    input: z.object({ invite: inviteId }),
    description: "Revoke an invite that has not been used: its link stops working at once. Needs the elevated `members:manage` scope. Call with `dry_run: true` first.",
    run: async (a, { client, signal }) => written(await client.invitesRevoke({ params: { invite: a.invite }, dryRun: dry(a), signal }), (r) => `Revoked ${r.id}.`),
  }),
  tool({
    name: "list_users", title: "List everyone with a login", ops: ["usersList"], input: z.object({}),
    description: "List everyone with a login, each with their projects and roles. Owner only, and the token needs the elevated `members:manage` scope and no project list. Returns `{ items }`.",
    run: async (_a, { client, signal }) => {
      const l = await client.usersList({ signal });
      return read(l, `${plural(l.items.length, "user")}.${l.items.map((u) => `\n${u.email} (${u.id})${u.isOwner ? " owner" : ""}${u.twoFactorEnabled ? ", two-factor on" : ""}: ${u.projects.map((p) => `${p.project.slug} ${p.role}`).join(", ") || "no projects"}`).join("")}`);
    },
  }),
  tool({
    name: "remove_user", title: "Remove a user", ops: ["usersRemove"], destructive: true, idempotent: true,
    input: z.object({ user: idSchema(idPrefixes.user).describe("User id (`usr_...`), from list_users.") }),
    description: "Remove a person's login: their sessions and tokens stop working at once, their memberships go and the invites they made that are still waiting stop working; the audit history stays. The owner cannot be removed. Owner only, and the token needs the elevated `members:manage` scope and no project list. Call with `dry_run: true` first.",
    run: async (a, { client, signal }) => written(await client.usersRemove({ params: { user: a.user }, dryRun: dry(a), signal }), (r) => `Removed ${r.id}.`),
  }),
];
