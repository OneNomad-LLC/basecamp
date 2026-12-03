import type { Command } from "commander";
import { confirmByName, needsPrompt } from "../confirm.ts";
import { exitCodes } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import { addPageFlags, loadPages, showPage, type PageFlags } from "../listing.ts";
import type { Context } from "../main.ts";
import { resolveProject } from "../resolve.ts";

const columns = [
  { header: "NAME", value: (p: { name: string }) => p.name },
  { header: "SLUG", value: (p: { slug: string }) => p.slug },
  { header: "ID", value: (p: { id: string }) => p.id },
];

export default function register(program: Command, ctx: Context): void {
  const projects = program.command("projects").description("Create, list, rename and delete projects (a project holds apps)");

  helpAfter(
    addPageFlags(projects.command("list").description("List the projects you can reach")).action(async (opts: PageFlags) => {
      const client = ctx.client();
      const page = await loadPages(opts, (query) => client.projectsList({ query, signal: ctx.signal }));
      showPage(ctx, page, columns, { empty: `No projects yet. Create one: ${nd} projects create <name>`, command: "projects list" });
    }),
    [`${nd} projects list`, `${nd} projects list --all --json`],
    [],
  );

  const create = projects
    .command("create")
    .description("Create a project; its slug comes from the name unless you give one")
    .argument("<name>", "the project's name")
    .option("--slug <slug>", "the short name used in addresses and commands (lowercase letters, digits, dashes)")
    .action(async (name: string, opts: { slug?: string }) => {
      const body = { name, ...(opts.slug && { slug: opts.slug }) };
      const res = await ctx.client().projectsCreate({ body, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      const next = `${nd} apps create <name> --project ${res.slug}`;
      ctx.out.result({ ...res, next }, [`Created project ${res.name}.`, `  slug: ${res.slug}`, `  id:   ${res.id}`, "", `Next: add an app with \`${next}\`.`].join("\n"));
    });
  ctx.supportsDryRun(create);
  helpAfter(create, `${nd} projects create "My site" --slug my-site`, [exitCodes.forbidden, exitCodes.validation, exitCodes.conflict], "A slug that is taken is a conflict (exit 11): pick another with --slug.");

  helpAfter(
    projects
      .command("get")
      .description("Show one project (default: the project --project, CAMP_PROJECT or the only one chooses)")
      .argument("[project]", "project slug or id")
      .action(async (ref: string | undefined) => {
        const p = await ctx.client().projectsGet({ params: { project: ref ?? (await resolveProject(ctx)) }, signal: ctx.signal });
        ctx.out.result(p, [`${p.name}`, `  slug:    ${p.slug}`, `  id:      ${p.id}`, `  created: ${p.createdAt}`].join("\n"));
      }),
    `${nd} projects get my-site --json`,
    [exitCodes.notFound],
  );

  const update = projects
    .command("update")
    .description("Rename a project (its slug does not change)")
    .argument("<project>", "project slug or id")
    .requiredOption("--name <name>", "the new name")
    .action(async (ref: string, opts: { name: string }) => {
      const res = await ctx.client().projectsUpdate({ params: { project: ref }, body: { name: opts.name }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, `Renamed to ${res.name} (slug ${res.slug}, id ${res.id}).`);
    });
  ctx.supportsDryRun(update);
  helpAfter(update, `${nd} projects update my-site --name "My new site" --dry-run`, [exitCodes.forbidden, exitCodes.notFound, exitCodes.validation]);

  const del = projects
    .command("delete")
    .description("Delete a project and everything in it: its apps, deployments and logs. Cannot be undone")
    .argument("<project>", "project slug or id")
    .option("--yes", "do not ask; required when there is no terminal (an agent, CI)")
    .action(async (ref: string, opts: { yes?: boolean }) => {
      const client = ctx.client();
      if (ctx.dryRun) return ctx.out.plan(await client.projectsDelete({ params: { project: ref }, dryRun: true, signal: ctx.signal }));
      if (needsPrompt(ctx, { yes: opts.yes, what: `project ${ref}`, command: `projects delete ${ref}` })) {
        const p = await client.projectsGet({ params: { project: ref }, signal: ctx.signal });
        await confirmByName(ctx, {
          prompt: `This deletes the project ${p.name} and every app, deployment and log in it. It cannot be undone. Type its slug (${p.slug}) to confirm:`,
          accept: [p.slug],
        });
      }
      const res = await client.projectsDelete({ params: { project: ref }, signal: ctx.signal });
      ctx.out.result(res, `Deleted project ${ref} (${res.id}).`);
    });
  ctx.supportsDryRun(del);
  helpAfter(
    del,
    [`${nd} projects delete my-site --dry-run`, `${nd} projects delete my-site --yes`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound],
    "Needs the `delete` scope. Without a terminal it refuses unless --yes is given (exit 2); --dry-run lists what would be removed and never asks.",
  );

}
