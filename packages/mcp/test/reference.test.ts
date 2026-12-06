import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createTools } from "../src/tools.ts";
import { referencePath, renderReference } from "../scripts/reference.ts";

// docs/mcp/reference.md is generated from the tool definitions. When a tool, its inputs or its words change, regenerate it.
describe("the MCP tool reference", () => {
  it("is current: regenerating it changes nothing", () => {
    const checkedIn = readFileSync(referencePath, "utf8").replace(/\r\n/g, "\n");
    expect(checkedIn === renderReference(), "docs/mcp/reference.md is out of date: run `pnpm --filter @onenomad/mcp reference` to update it").toBe(true);
  });

  it("has every tool, with its inputs and the route it calls", () => {
    const text = renderReference();
    const tools = createTools({ local: { deployFolder: async () => { throw new Error("not called"); } } });
    for (const t of tools) expect(text, t.name).toContain(`### ${t.name}\n`);
    expect(text.match(/^### /gm)).toHaveLength(tools.length);
    expect(text).toContain("Calls: `POST /v1/projects/{project}/apps`");
    expect(text).toMatch(/- `dry_run` \(boolean\)/);
  });
});
