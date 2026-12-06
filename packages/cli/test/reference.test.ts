import { readFileSync } from "node:fs";
import type { Command } from "commander";
import { describe, expect, it } from "vitest";
import { cliCommands } from "@onenomad/schema/cli-commands";
import { routeList } from "@onenomad/schema/routes/registry";
import { generateReference, referencePath } from "../scripts/reference.ts";
import { run } from "../src/main.ts";

// The API reference names the `camp` command that calls each route (packages/schema/src/cli-commands.ts, read from this package's source). Each name must be a real command.
it("only names commands that exist, for routes that exist", async () => {
  let program: Command | undefined;
  const sink = { write: () => true, isTTY: false };
  await run([], { stdout: sink, stderr: sink, env: {}, inspect: (p) => void (program = p) });
  const known = new Set<string>();
  const walk = (c: Command, path: string) => c.commands.forEach((s) => { known.add(`${path} ${s.name()}`); walk(s, `${path} ${s.name()}`); });
  walk(program!, "camp");
  const ids = new Set<string>(routeList.map((r) => r.operationId));
  for (const [id, commands] of Object.entries(cliCommands)) {
    expect(ids.has(id), id).toBe(true);
    for (const c of commands) expect(known.has(c), `${id}: ${c}`).toBe(true);
  }
});

// docs/cli/reference.md is generated from the commands. When a command, flag or help text changes, regenerate it.

describe("the CLI reference", () => {
  it("is current: regenerating it changes nothing", async () => {
    const generated = await generateReference();
    const checkedIn = readFileSync(referencePath, "utf8").replace(/\r\n/g, "\n");
    expect(checkedIn === generated, "docs/cli/reference.md is out of date: run `pnpm --filter @onenomad/cli reference` to update it").toBe(true);
  });

  it("covers the commands, grouped by area, with a table of contents", async () => {
    const text = await generateReference();
    expect(text).toContain("## Contents");
    for (const heading of ["## Deploying", "## Data", "### `camp deploy`", "#### `camp env set`", "#### `camp db create`", "### `camp agent-guide`"]) {
      expect(text, heading).toContain(heading);
    }
    expect(text).toContain("`--preview <branch>`");
    expect(text).toContain("(default: `15m`)");
    expect(text).not.toContain("## Other");
  });
});
