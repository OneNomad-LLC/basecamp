import type { GithubRepository } from "@onenomad/schema/entities/git-connection";
import type { Command } from "commander";
import { exitCodes } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import type { Context } from "../main.ts";
import { renderTable } from "../output.ts";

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

  helpAfter(
    github.command("repos").description("List the repositories this server's GitHub app can see: the ones `apps import` accepts").action(async () => {
      const { items } = await ctx.client().githubRepositories({ signal: ctx.signal });
      if (!items.length) return ctx.out.result({ items }, `No repositories are visible. Install the GitHub app on an account or repository first (\`${nd} github status\` says where).`);
      ctx.out.result({ items }, renderTable(["REPOSITORY", "DEFAULT BRANCH", "VISIBILITY"], items.map((r: GithubRepository) => [r.fullName, r.defaultBranch, r.private ? "private" : "public"]), ctx.out.style));
    }),
    [`${nd} github repos`, `${nd} github repos --json`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound],
    "Needs the owner or a project admin (exit 4 otherwise), and a GitHub connection (exit 5 when there is none).",
  );
}
