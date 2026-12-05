import type { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Command } from "commander";
import { run } from "../src/main.ts";

// Generates docs/cli/reference.md from the real program: every command, its arguments, options and help text. Run it with
// `pnpm --filter @onenomad/cli reference`. A test regenerates it in memory and fails when the checked-in file differs.

export const referencePath = resolve(dirname(fileURLToPath(import.meta.url)), "../../../docs/cli/reference.md");

/** Which top-level commands belong to which area, in the order the reference shows them. A command not listed lands in "Other". */
const areas: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["Getting started", ["login", "logout", "whoami", "version", "agent-guide"]],
  ["Deploying", ["deploy", "deployments", "rollback", "logs", "previews"]],
  ["Projects and apps", ["projects", "apps", "env", "domains", "cron", "flags", "protection", "firewall", "rollout"]],
  ["Data", ["db", "buckets", "backups"]],
  ["People and access", ["users", "members", "invites", "tokens", "audit"]],
  ["Integrations", ["github", "mcp", "notify", "drains", "dns"]],
  ["Operations", ["usage", "metrics", "insights", "analytics", "server"]],
];

const anchor = (text: string): string => text.toLowerCase().replace(/[^a-z0-9 -]/g, "").trim().replace(/ /g, "-");
const code = (s: string): string => `\`${s}\``;

/** The text `addHelpText("after", ...)` adds, as commander would print it (the listeners are the only place it is kept). */
function afterHelp(cmd: Command): string {
  let text = "";
  (cmd as unknown as EventEmitter).emit("afterHelp", { error: false, command: cmd, write: (s: string) => void (text += s) });
  return text.replace(/\r/g, "").trim();
}

const fence = (body: string): string[] => ["````text", body, "````"];

function commandSection(cmd: Command, path: string[], level: number): string[] {
  const help = cmd.createHelp();
  const full = path.join(" ");
  const lines = [`${"#".repeat(level)} ${code(full)}`, "", cmd.description(), "", `Usage: ${code(`${full} ${cmd.usage()}`.trim())}`, ""];

  const args = cmd.registeredArguments;
  if (args.length) {
    lines.push("Arguments:", "");
    for (const a of args) {
      const name = `${a.name()}${a.variadic ? "..." : ""}`;
      lines.push(`- ${code(a.required ? `<${name}>` : `[${name}]`)}: ${a.description || "(no description)"}${a.defaultValue !== undefined ? ` (default: ${code(String(a.defaultValue))})` : ""}`);
    }
    lines.push("");
  }

  const options = help.visibleOptions(cmd).filter((o) => o.long !== "--help");
  if (options.length) {
    lines.push("Options:", "");
    for (const o of options) {
      const def = o.defaultValueDescription ?? (o.defaultValue !== undefined && o.defaultValue !== false ? String(o.defaultValue) : undefined);
      lines.push(`- ${code(o.flags)}: ${o.description}${o.mandatory ? " (required)" : ""}${def !== undefined ? ` (default: ${code(def)})` : ""}`);
    }
    lines.push("");
  }

  const after = afterHelp(cmd);
  if (after) lines.push(...fence(after), "");

  for (const sub of help.visibleCommands(cmd).filter((c) => c.name() !== "help")) lines.push(...commandSection(sub, [...path, sub.name()], level + 1));
  return lines;
}

/** The whole reference as markdown, from a program with every command registered. */
export function renderReference(program: Command): string {
  const name = program.name();
  const top = new Map(program.createHelp().visibleCommands(program).filter((c) => c.name() !== "help").map((c) => [c.name(), c]));
  const groups: Array<[string, Command[]]> = [];
  for (const [area, names] of areas) {
    const found = names.flatMap((n) => top.get(n) ?? []);
    for (const c of found) top.delete(c.name());
    if (found.length) groups.push([area, found]);
  }
  if (top.size) groups.push(["Other", [...top.values()]]);

  const out = [
    `# ${name} command reference`,
    "",
    "<!-- Generated from the commands by `pnpm --filter @onenomad/cli reference`. Do not edit by hand: a test fails when this file is out of date. -->",
    "",
    program.description(),
    "",
    "## Contents",
    "",
    "- [Global options and environment](#global-options-and-environment)",
    ...groups.flatMap(([area, cmds]) => [`- [${area}](#${anchor(area)}): ${cmds.map((c) => code(`${name} ${c.name()}`)).join(", ")}`]),
    "",
    "## Global options and environment",
    "",
    "Options before or after any command:",
    "",
    ...program.createHelp().visibleOptions(program).filter((o) => o.long !== "--help").map((o) => `- ${code(o.flags)}: ${o.description}`),
    "",
    ...fence(afterHelp(program)),
    "",
  ];
  for (const [area, cmds] of groups) {
    out.push(`## ${area}`, "");
    for (const c of cmds) out.push(...commandSection(c, [name, c.name()], 3));
  }
  return `${out.join("\n").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
}

/** Load the real CLI and render its reference. */
export async function generateReference(): Promise<string> {
  let result = "";
  const sink = { write: () => true, isTTY: false };
  const exit = await run([], { stdout: sink, stderr: sink, env: {}, inspect: (p) => void (result = renderReference(p)) });
  if (exit !== 0 || !result) throw new Error("could not load the CLI program");
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  mkdirSync(dirname(referencePath), { recursive: true });
  writeFileSync(referencePath, await generateReference(), "utf8");
  console.log(`wrote ${referencePath}`);
}
