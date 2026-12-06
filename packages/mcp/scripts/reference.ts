import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fieldLines, jsonSchema } from "../../schema/scripts/reference.ts";
import { routeOf } from "../src/kit.ts";
import { createTools } from "../src/tools.ts";

// Generates docs/mcp/reference.md from the tool definitions: every tool, what it does, its inputs and the routes it calls.
// Run it with `pnpm --filter @onenomad/mcp reference`. A test regenerates it in memory and fails when the checked-in file differs.

export const referencePath = resolve(dirname(fileURLToPath(import.meta.url)), "../../../docs/mcp/reference.md");

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();

/** The whole reference as markdown. `deploy_folder` is in it: it exists only in local mode (`camp mcp`). */
export function renderReference(): string {
  const tools = createTools({ local: { deployFolder: async () => { throw new Error("not called"); } } });
  const out = [
    "# MCP tool reference",
    "",
    "<!-- Generated from the tool definitions by `pnpm --filter @onenomad/mcp reference`. Do not edit by hand: a test fails when this file is out of date. -->",
    "",
    `Every tool of the MCP server (${tools.length} in all, counting \`deploy_folder\`, which only \`camp mcp\` offers). Each is one or two calls of the API, so a token's scopes, project list and the person's role apply: a refused call answers \`isError\` with the code \`missing_scope\` or \`forbidden\`. Every tool that changes something also takes \`dry_run: true\`, which answers with a plan and changes nothing. How to connect a client is in [agents/MCP.md](../agents/MCP.md); the routes are in the [API reference](../api/reference.md).`,
    "",
    "## Tools",
    "",
    ...tools.map((t) => `- [\`${t.name}\`](#${t.name}): ${t.title}`),
    "",
  ];
  for (const t of tools) {
    const a = t.annotations;
    const kind = a.readOnlyHint ? "reads" : a.destructiveHint ? "changes state, destructive (dry-run it first)" : "changes state";
    out.push(`### ${t.name}`, "", oneLine(t.description), "", `Kind: ${kind}.`, "");
    const root = jsonSchema(t.input, "input");
    const lines = fieldLines(root, root);
    out.push("Inputs:", "", ...(lines.length ? lines : ["- none"]), "");
    out.push(`Calls: ${t.ops.map((op) => { const r = routeOf(op); return `\`${r.method} ${r.path}\``; }).join(", ")}${t.ops.length > 1 ? " (the first does the work, the rest are lookups)" : ""}.`, "");
  }
  return `${out.join("\n").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  mkdirSync(dirname(referencePath), { recursive: true });
  writeFileSync(referencePath, renderReference(), "utf8");
  console.log(`wrote ${referencePath}`);
}
