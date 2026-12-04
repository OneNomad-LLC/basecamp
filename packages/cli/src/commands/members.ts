import { projectRoles } from "@onenomad/schema/entities/project-role";
import type { Command } from "commander";
import { confirmByName, needsPrompt } from "../confirm.ts";
import { exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import type { Context } from "../main.ts";
import { renderTable } from "../output.ts";
import { resolveProject } from "../resolve.ts";

// A project's members (F2). The project comes from --project, then CAMP_PROJECT.

const standing =
  "Any member may list. Changing a role or removing someone needs a project admin or the owner, and an admin manages developers and viewers only (making, changing or removing an admin is the owner's). A token needs the elevated scope members:manage. The change applies from the person's next request; their sessions and other projects are not touched.";

export default function register(program: Command, ctx: Context): void {
  const members = program.command("members").description("A project's members: list who is in it, change a role, remove someone");

  const list = members.command("list").description("List the project's members with their role")
    .action(async () => {
      const project = await resolveProject(ctx);
      const res = await ctx.client().membersList({ params: { project }, signal: ctx.signal });
      if (res.items.length === 0) return ctx.out.result(res, `No members yet. Invite someone: \`${nd} invites create <email> --project ${project} --role <role>\``);
      ctx.out.result(res, renderTable(["EMAIL", "ROLE", "ID", "SINCE"], res.items.map((m) => [m.user.email, m.role, m.user.id, m.createdAt]), ctx.out.style));
    });
  helpAfter(list, [`${nd} members list --project shop`, `${nd} members list --json`], [exitCodes.notFound], standing);

  const set = members.command("set").description("Change a member's role on the project")
    .argument("<user>", "the member's email or user id")
    .argument("<role>", projectRoles.join(", "))
    .action(async (user: string, rawRole: string) => {
      const role = rawRole.trim().toLowerCase();
      if (!(projectRoles as readonly string[]).includes(role)) throw usageError(`"${rawRole}" is not a role.`, `The roles are ${projectRoles.join(", ")}.`);
      const project = await resolveProject(ctx);
      const res = await ctx.client().membersSet({ params: { project, user }, body: { role: role as (typeof projectRoles)[number] }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, `${res.user.email} is ${res.role} on ${project}. It applies from their next request.`);
    });
  ctx.supportsDryRun(set);
  helpAfter(set, [`${nd} members set alice@example.com viewer --project shop`, `${nd} members set alice@example.com admin --project shop --dry-run`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound], standing);

  const rm = members.command("rm").description("Remove a member from the project: they lose it from their next request")
    .argument("<user>", "the member's email or user id")
    .option("--yes", "do not ask first (a terminal asks you to type the email; with no terminal it never asks)")
    .action(async (user: string, opts: { yes?: boolean }) => {
      const project = await resolveProject(ctx);
      const params = { project, user };
      const client = ctx.client();
      if (ctx.dryRun) return ctx.out.plan(await client.membersRemove({ params, dryRun: true, signal: ctx.signal }));
      if (needsPrompt(ctx, { yes: opts.yes, what: `${user} from ${project}`, command: `members rm ${user}`, verb: "Removing" })) {
        await confirmByName(ctx, { prompt: `Remove ${user} from ${project}? They lose access at once. Type what you gave to confirm:`, accept: [user], unchanged: "nobody was removed" });
      }
      const res = await client.membersRemove({ params, signal: ctx.signal });
      ctx.out.result(res, `Removed ${user} from ${project}. Tokens of theirs limited to this project are revoked; their other projects are unchanged.`);
    });
  ctx.supportsDryRun(rm);
  helpAfter(rm, [`${nd} members rm alice@example.com --project shop --yes`, `${nd} members rm alice@example.com --project shop --dry-run`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound], `With no terminal, or with --json, it never asks and needs --yes (without it: usage error, exit 2).\n${standing}`);
}
