import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { routeList } from "../src/routes/registry.ts";
import { cliCommandMap, cliCommandsPath, referencePath, renderCliCommands, renderReference } from "../scripts/reference.ts";

// docs/api/reference.md and src/cli-commands.ts are generated from the route registry and the CLI's source. When a route, its words or a command changes, regenerate them.
const stale = "run `pnpm --filter @onenomad/schema reference` to update it";
const lf = (path: string) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");

describe("the API reference", () => {
  it("is current: regenerating it changes nothing", () => {
    expect(lf(referencePath) === renderReference(), `docs/api/reference.md is out of date: ${stale}`).toBe(true);
  });

  it("has every route, with its access, its errors, an example, and the command and tool that call it", () => {
    const text = renderReference();
    for (const r of routeList) expect(text, r.operationId).toContain(`#### \`${r.method} ${r.path}\``);
    expect(text.match(/^#### /gm)).toHaveLength(routeList.length);
    expect(text).toContain("Role: `developer` on the project or higher");
    expect(text).toContain("Takes `?dryRun=true`");
    expect(text).toContain("`auth_required` (401)");
    expect(text).toContain("curl -X POST \"$SERVER_URL/v1/projects/<project>/apps\"");
    expect(text).toContain("CLI: `camp apps create`. MCP: `create_app`.");
  });
});

describe("the map of CLI commands to routes", () => {
  it("is current: scanning the CLI again changes nothing", () => {
    expect(lf(cliCommandsPath) === renderCliCommands(cliCommandMap()), `packages/schema/src/cli-commands.ts is out of date: ${stale}`).toBe(true);
  });
});
