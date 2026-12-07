import { readFileSync } from "node:fs";
import type { Command } from "commander";
import { helpAfter, nd } from "../help.ts";
import type { Context } from "../main.ts";

// `camp agent-guide`: the short guide for an AI agent, kept in agent-guide.md at the package root (it is in the package's `files`).
// From sources this file is src/commands/, from a built package dist/commands/: the guide is two folders up either way.
export const guidePath = new URL("../../agent-guide.md", import.meta.url);

export default function register(program: Command, ctx: Context): void {
  const cmd = program
    .command("agent-guide")
    .description("Print a short guide written for an AI agent: sign in, the deploy loop, output and exit codes, scopes, and where the full guides are")
    .action(() => {
      const guide = readFileSync(guidePath, "utf8").replace(/\r\n/g, "\n");
      ctx.out.result({ guide }, guide.trimEnd());
    });
  helpAfter(cmd, [`${nd} agent-guide`, `${nd} agent-guide --json`], []);
}
