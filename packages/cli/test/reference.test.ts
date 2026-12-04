import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { generateReference, referencePath } from "../scripts/reference.ts";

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
