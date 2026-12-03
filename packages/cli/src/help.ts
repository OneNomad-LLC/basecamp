import { brand } from "@nomad-deploy/schema/brand";
import type { Command } from "commander";
import { exitCodeMeanings, type ExitCode } from "./errors.ts";

// Help text every command carries: an example and the exit codes that matter, for people and for agents.

export const nd = brand.cliCommand;

/** The exit codes a command can end with besides 0 and the usual 1, 3 and 8 (see `nd --help` for the full table). */
export function helpAfter(cmd: Command, example: string | readonly string[], codes: readonly ExitCode[], extra?: string): Command {
  const examples = (typeof example === "string" ? [example] : example).map((e) => `  ${e}`);
  const exits = codes.map((c) => `  ${c}  ${exitCodeMeanings[c]}`);
  return cmd.addHelpText(
    "after",
    ["", "Examples:", ...examples, ...(extra ? ["", extra] : []), "", "Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:", ...exits, "Add --json for one JSON document on stdout; errors are `{\"error\":{code,message,hint,...}}` there too.", ""].join("\n"),
  );
}
