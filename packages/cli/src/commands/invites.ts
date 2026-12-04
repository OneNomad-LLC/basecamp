import { projectRoles, type ProjectRole } from "@onenomad/schema/entities/project-role";
import { idPrefixes, isId } from "@onenomad/schema/ids";
import type { Command } from "commander";
import { exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import type { Context } from "../main.ts";
import { renderTable } from "../output.ts";
import { resolveProject } from "../resolve.ts";

// Invite links (F2). Nothing is emailed: the link is printed once, for the inviter to pass on.

const standing =
  "The owner may invite to any project as any role; a project admin only to their own projects, as developer or viewer. A token needs the elevated scope members:manage (off by default). A link works once and expires in 7 days.";

const collect = (value: string, previous: string[] = []): string[] => [...previous, value];

const roleOf = (raw: string, where: string): ProjectRole => {
  const role = raw.trim().toLowerCase();
  if (!(projectRoles as readonly string[]).includes(role)) throw usageError(`"${raw}" is not a role (${where}).`, `The roles are ${projectRoles.join(", ")}.`);
  return role as ProjectRole;
};

/** `shop=developer` pairs, and --role for the --project (or CAMP_PROJECT) project. */
async function projectRoleList(ctx: Context, opts: { on?: string[]; role?: string }): Promise<{ project: string; role: ProjectRole }[]> {
  const out = (opts.on ?? []).map((pair) => {
    const [project, role, ...rest] = pair.split("=");
    if (!project?.trim() || role === undefined || rest.length) throw usageError(`"${pair}" is not project=role.`, `Write the project and the role together, for example --on shop=developer.`);
    return { project: project.trim(), role: roleOf(role, `in "${pair}"`) };
  });
  if (opts.role !== undefined) out.push({ project: await resolveProject(ctx), role: roleOf(opts.role, "--role") });
  if (out.length === 0) {
    throw usageError("There is no project and role to invite to.", `Give --project <slug> --role <role>, or --on <project>=<role> (repeat it for several projects).`);
  }
  return out;
}

export default function register(program: Command, ctx: Context): void {
  const invites = program.command("invites").description("Invite people: make an invite link, list the ones waiting, revoke one");

  const create = invites
    .command("create")
    .description("Invite someone by email, with a role on one or more projects. Prints the link once")
    .argument("<email>", "who to invite")
    .option("--role <role>", `their role on the --project project: ${projectRoles.join(", ")}`)
    .option("--on <project=role>", "a project and the role on it, for example shop=developer; repeat for several projects", collect)
    .action(async (email: string, opts: { role?: string; on?: string[] }) => {
      const projects = await projectRoleList(ctx, opts);
      const res = await ctx.client().invitesCreate({ body: { email: email.trim(), projects }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.info("The link below is shown only this once. Nothing is emailed: send it to the person yourself.");
      ctx.out.result(
        { ...res, linkShownOnce: true },
        [
          `Invited ${res.email} to ${res.projects.map((p) => `${p.project.slug} as ${p.role}`).join(", ")}.`,
          `  expires: ${res.expiresAt} (the link works once)`,
          "",
          "Link (shown once, send it to them now):",
          `  ${res.link}`,
          "",
          `Revoke it with \`${nd} invites revoke ${res.id}\`.`,
        ].join("\n"),
      );
    });
  ctx.supportsDryRun(create);
  helpAfter(
    create,
    [`${nd} invites create alice@example.com --project shop --role developer`, `${nd} invites create bob@example.com --on shop=viewer --on blog=developer --json`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation],
    `${standing}\nThe link is in the output once (in --json, the \`link\` field). If the email already has a login here, opening the link asks for that login's password and adds the projects to it.`,
  );

  const list = invites.command("list").description("List the invites still waiting that you may manage. Their links are not shown again")
    .action(async () => {
      const res = await ctx.client().invitesList({ signal: ctx.signal });
      if (res.items.length === 0) return ctx.out.result(res, `No invites are waiting. Make one: \`${nd} invites create <email> --project <slug> --role <role>\``);
      ctx.out.result(res, renderTable(
        ["EMAIL", "PROJECTS", "ID", "EXPIRES", "BY"],
        res.items.map((i) => [i.email, i.projects.map((p) => `${p.project.slug}:${p.role}`).join(","), i.id, i.expiresAt, i.createdBy?.email ?? "-"]),
        ctx.out.style,
      ));
    });
  helpAfter(list, [`${nd} invites list`, `${nd} invites list --json`], [exitCodes.forbidden], `The owner sees every invite; a project admin sees those that name only projects they administer. ${standing}`);

  const revoke = invites.command("revoke").description("Revoke an invite that has not been used: its link stops working at once")
    .argument("<invite-id>", `the invite's id (starts with ${idPrefixes.invite}_); \`${nd} invites list\` shows them`)
    .action(async (id: string) => {
      if (!isId(id, idPrefixes.invite)) throw usageError(`"${id}" is not an invite id.`, `An invite id starts with ${idPrefixes.invite}_. \`${nd} invites list\` shows them.`);
      const res = await ctx.client().invitesRevoke({ params: { invite: id }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, `Revoked invite ${res.id}. Its link no longer works.`);
    });
  ctx.supportsDryRun(revoke);
  helpAfter(revoke, [`${nd} invites revoke ${idPrefixes.invite}_0123456789abcdefghjkmnpqrs --dry-run`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound], standing);
}
