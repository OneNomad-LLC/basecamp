import type { Command } from "commander";
import { confirmByName, needsPrompt } from "../confirm.ts";
import { exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import type { Context } from "../main.ts";
import { renderTable } from "../output.ts";

// Everyone with a login (F2). Owner only. A token needs members:manage and no project list.

const standing = "Owner only. A token needs the elevated scope members:manage and must not be limited to projects.";

export default function register(program: Command, ctx: Context): void {
  const users = program.command("users").description("Everyone with a login (owner only): list them, remove one");

  const list = users.command("list").description("List everyone with a login, with their projects and roles")
    .action(async () => {
      const res = await ctx.client().usersList({ signal: ctx.signal });
      ctx.out.result(res, renderTable(
        ["EMAIL", "ID", "PROJECTS"],
        res.items.map((u) => [u.isOwner ? `${u.email} (owner)` : u.email, u.id, u.projects.map((p) => `${p.project.slug}:${p.role}`).join(",") || "-"]),
        ctx.out.style,
      ));
    });
  helpAfter(list, [`${nd} users list`, `${nd} users list --json`], [exitCodes.forbidden], standing);

  const rm = users.command("rm").description("Remove a user: their sessions and tokens stop working at once and their memberships go")
    .argument("<user>", "their email or user id")
    .option("--yes", "do not ask first (a terminal asks you to type the email; with no terminal it never asks)")
    .action(async (ref: string, opts: { yes?: boolean }) => {
      const client = ctx.client();
      const { items } = await client.usersList({ signal: ctx.signal });
      const wanted = ref.trim().toLowerCase();
      const found = items.find((u) => u.id === ref.trim() || u.email === wanted);
      if (!found) throw usageError(`There is no user "${ref}".`, `\`${nd} users list\` shows everyone.`);
      const params = { user: found.id };
      if (ctx.dryRun) return ctx.out.plan(await client.usersRemove({ params, dryRun: true, signal: ctx.signal }));
      if (needsPrompt(ctx, { yes: opts.yes, what: `the user ${found.email}`, command: `users rm ${found.email}`, verb: "Removing" })) {
        await confirmByName(ctx, { prompt: `Remove ${found.email}? Everything of theirs stops working at once. Type their email to confirm:`, accept: [found.email], unchanged: "nobody was removed" });
      }
      const res = await client.usersRemove({ params, signal: ctx.signal });
      ctx.out.result({ ...res, email: found.email }, `Removed ${found.email}. Their sessions and tokens are gone and their memberships removed. Their audit history stays.`);
    });
  ctx.supportsDryRun(rm);
  helpAfter(rm, [`${nd} users rm alice@example.com --yes`, `${nd} users rm alice@example.com --dry-run`], [exitCodes.usage, exitCodes.forbidden, exitCodes.conflict], `The owner cannot be removed (exit 11). With no terminal, or with --json, it never asks and needs --yes.\n${standing}`);
}
