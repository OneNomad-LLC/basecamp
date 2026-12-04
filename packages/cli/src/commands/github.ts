import type { GithubRepository } from "@onenomad/schema/entities/git-connection";
import type { Command } from "commander";
import { ago } from "../deployment-view.ts";
import { exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import type { Context } from "../main.ts";
import { addPageFlags, loadPages, showPage, type PageFlags } from "../listing.ts";

// What this server's GitHub connection can see. Connecting is done by the owner in the dashboard (the browser steps); these only read.

export default function register(program: Command, ctx: Context): void {
  const github = program.command("github").description("See whether GitHub is connected and which repositories this server can import");

  helpAfter(
    github.command("status").description("Whether GitHub is connected, and where its app is installed").action(async () => {
      const s = await ctx.client().githubStatus({ signal: ctx.signal });
      const lines = s.connection
        ? [
          `GitHub is connected: app ${s.connection.slug} (${s.connection.htmlUrl}).`,
          ...(s.installations.length
            ? ["Installed on:", ...s.installations.map((i) => `  ${i.account.login} (${i.account.type}), ${i.repositorySelection === "all" ? "all repositories" : "selected repositories"}`)]
            : [`Not installed anywhere yet: install it at ${s.connection.installUrl}`]),
        ]
        : [`GitHub is not connected.${s.needsHttps ? " This server needs a public https address first: GitHub only sends events to https." : " The owner connects it from the dashboard."}`];
      ctx.out.result(s, lines.join("\n"));
    }),
    [`${nd} github status`, `${nd} github status --json`],
    [exitCodes.usage],
    "Never shows a key or secret. Any signed-in person or token can read it.",
  );

  const columns = [
    { header: "REPOSITORY", value: (r: GithubRepository) => r.fullName },
    { header: "DEFAULT BRANCH", value: (r: GithubRepository) => r.defaultBranch },
    { header: "VISIBILITY", value: (r: GithubRepository) => (r.private ? "private" : "public") },
    { header: "LAST PUSH", value: (r: GithubRepository) => (r.pushedAt ? `${ago(r.pushedAt, ctx.now())} ago` : "never") },
  ];
  helpAfter(
    addPageFlags(github.command("repos").description("List the repositories this server's GitHub app can see, newest push first: the ones `apps import` accepts"))
      .option("--search <text>", "only repositories whose name contains this text (any case)")
      .option("--account <login>", "only the repositories of this GitHub account (see `github status`)")
      .action(async (opts: PageFlags & { search?: string; account?: string }) => {
        const client = ctx.client();
        let installation: number | undefined;
        if (opts.account !== undefined) {
          const found = (await client.githubStatus({ signal: ctx.signal })).installations.find((i) => i.account.login.toLowerCase() === opts.account!.toLowerCase());
          if (!found) throw usageError(`GitHub is not installed on an account called "${opts.account}".`, `\`${nd} github status\` lists the accounts.`);
          installation = found.installationId;
        }
        const page = await loadPages(opts, (query) => client.githubRepositories({ query: { ...query, ...(opts.search !== undefined && { q: opts.search }), ...(installation !== undefined && { installation }) }, signal: ctx.signal }));
        showPage(ctx, page, columns, {
          empty: opts.search !== undefined || opts.account !== undefined ? "No repository matches." : `No repositories are visible. Install the GitHub app on an account or repository first (\`${nd} github status\` says where).`,
          command: `github repos${opts.search !== undefined ? ` --search ${opts.search}` : ""}${opts.account !== undefined ? ` --account ${opts.account}` : ""}`,
        });
      }),
    [`${nd} github repos`, `${nd} github repos --search shop --account acme`, `${nd} github repos --all --json`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound],
    "Needs the owner or a project admin (exit 4 otherwise), and a GitHub connection (exit 5 when there is none). The newest push is first. --json is the API's page: `items` (each with `owner`, `pushedAt`, `installationId`) and `nextCursor`.",
  );
}
