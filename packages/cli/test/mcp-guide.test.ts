import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { createTools } from "@onenomad/mcp/tools";
import { brand } from "@onenomad/schema/brand";
import { apiError } from "@onenomad/schema/errors";
import { defaultTokenScopes, tokenScopes } from "@onenomad/schema/entities/token";
import { routeList } from "@onenomad/schema/routes/registry";
import { cleanTempDirs, makeTempDir, runCli, sendJson, startFakeServer } from "../src/testing.ts";

// Keeps docs/agents/MCP.md true, as install-guide.test.ts does for INSTALL.md: the tool table is the real tool list with the real
// scopes, every `camp` command parses with the real CLI, and the client snippets that come from `camp mcp --help` match it.
// Conventions are the same: a `sh` fence holds commands, and anything a person cannot have run is marked UNVERIFIED.

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const guide = readFileSync(join(root, "docs/agents/MCP.md"), "utf8");
const install = readFileSync(join(root, "docs/agents/INSTALL.md"), "utf8");

afterAll(cleanTempDirs);

const fences = [...guide.matchAll(/^```(\S*)\n([\s\S]*?)^```/gm)].map((m) => ({ kind: m[1]!, body: m[2]! }));
const shLines = fences.filter((f) => f.kind === "sh").flatMap((f) => f.body.split("\n")).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));

/** The text under a heading, up to the next heading. */
function section(heading: string): string {
  const i = guide.indexOf(heading);
  expect(i, `heading ${heading}`).toBeGreaterThanOrEqual(0);
  const rest = guide.slice(i + heading.length);
  const next = rest.search(/^#{2,4} /m);
  return next === -1 ? rest : rest.slice(0, next);
}

function words(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? "");
}

const tools = createTools({ local: { deployFolder: async () => { throw new Error("not called"); } } });
const remoteTools = createTools();

/** The rows of the tool table: tool name, scope cell, description cell. */
const toolRows = [...section("## 1. What the server offers").matchAll(/^\| `([a-z_]+)` \| (`[a-z:]+`|none) \| (.+) \|$/gm)].map((m) => ({ name: m[1]!, scope: m[2]!.replaceAll("`", ""), what: m[3]! }));

describe("the MCP guide: the tool table", () => {
  it("lists every tool of the server, and only those", () => {
    expect(toolRows.map((r) => r.name).sort()).toEqual(tools.map((t) => t.name).sort());
  });

  it("names the scope each tool's route needs, and `none` for the ones any valid token may call", () => {
    for (const t of tools) {
      const route = routeList.find((r) => r.operationId === t.ops[0])!;
      const expected = route.access.kind === "scope" ? route.access.scope : "none";
      expect(toolRows.find((r) => r.name === t.name)!.scope, t.name).toBe(expected);
    }
  });

  it("says deploy_folder is local only, and the remote endpoint has no such tool", () => {
    expect(toolRows.find((r) => r.name === "deploy_folder")!.what).toMatch(/Local mode only/);
    expect(remoteTools.map((t) => t.name)).not.toContain("deploy_folder");
    expect(tools.length - remoteTools.length).toBe(1);
  });

  it("names exactly the destructive tools as the ones to dry-run first, and every changing tool takes dry_run", () => {
    const sentence = /Tools that remove or replace something \(([^)]+)\)/.exec(guide)![1]!;
    const named = [...sentence.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]!);
    expect(named.sort()).toEqual(tools.filter((t) => t.annotations.destructiveHint).map((t) => t.name).sort());
    for (const t of tools.filter((x) => x.changes)) expect(Object.keys(t.input.shape), t.name).toContain("dry_run");
  });

  it("only names tools that exist when it writes a tool's name in a story or a sentence", () => {
    const known = new Set(tools.map((t) => t.name));
    const verbs = /^(get|list|set|add|remove|delete|update|create|verify|cancel|sync|redeploy|rollback|whoami|deploy|attach|detach|restart|run|restore)(_[a-z]+)*$/;
    const inputs = new Set(tools.flatMap((t) => Object.keys(t.input.shape)));
    for (const m of guide.matchAll(/`([a-z]+(?:_[a-z]+)*)`/g)) {
      const word = m[1]!;
      if (verbs.test(word) && !inputs.has(word) && !(tokenScopes as readonly string[]).includes(word)) expect(known.has(word), word).toBe(true);
    }
  });
});

describe("the MCP guide: scopes and tokens", () => {
  it("only names scopes the server has, and keeps the elevated ones separate", () => {
    for (const m of guide.matchAll(/--scope ([a-z:]+)/g)) expect(tokenScopes as readonly string[], m[1]).toContain(m[1]);
    for (const s of ["domains", "secrets:read", "audit:read", "delete", "tokens:manage"]) expect(guide).toContain(`\`${s}\``);
    expect(guide).toContain(defaultTokenScopes.map((s) => `\`${s}\``).join(", ")); // the story's whoami line
    expect(section("## 2. Make a token")).toContain("the three default scopes");
    expect(defaultTokenScopes).toHaveLength(3);
  });

  it("says what camp-admin gives, as the install guide does", () => {
    expect(install).toContain("sudo camp-admin token create --name \"install-agent\" --json");
    expect(guide).toContain("sudo camp-admin token create --name \"mcp-agent\" --json");
  });
});

describe("the MCP guide: the camp commands", () => {
  const commands = shLines
    .flatMap((l) => l.split(/&&|\|\||;|\|/))
    .map((s) => s.trim())
    .filter((s) => s.startsWith("camp "));

  it("has commands to check", () => {
    expect(commands.length).toBeGreaterThanOrEqual(3);
  });

  it("is accepted by the real CLI (no unknown command or option)", async () => {
    const fake = await startFakeServer((_req, res) => sendJson(res, 404, apiError("not_found")));
    try {
      for (const command of commands) {
        const argv = words(
          command
            .replace(/\s\d?>\s*\S+/g, "")
            .replace(/\s<\s*\S+/g, "")
            .replace(/"?\$CAMP_SERVER"?/g, fake.url)
            .replace(/"?\$\{?[A-Z_]+\}?"?/g, "x")
            .replace(/<[^>]*>/g, "x"),
        ).slice(1);
        if (argv[0] === "mcp") argv.push("--help"); // the real one would serve until its input ends
        const r = await runCli(argv, { env: { CAMP_SERVER: fake.url, CAMP_TOKEN: `${brand.tokenPrefix}x`.padEnd(24, "x"), CAMP_CONFIG_DIR: makeTempDir("nd-mcp-guide-") }, stdinText: "token" });
        const usage = r.code === 2 && /unknown (option|command)|missing required argument|too many arguments|argument missing|required option|invalid argument|excess arguments/i.test(r.stderr);
        expect(usage, `${command}\n${r.stderr}`).toBe(false);
      }
    } finally {
      await fake.close();
    }
  });

  it("shows the local client snippets that `camp mcp --help` shows", async () => {
    const help = (await runCli(["mcp", "--help"])).stdout;
    const section = help.slice(help.indexOf("CLIENT CONFIGURATION"));
    expect(section).toContain("claude mcp add basecamp -- camp mcp");
    expect(guide).toContain("claude mcp add basecamp -- camp mcp");
    // The command and arguments of the JSON snippets, and the two environment names of the optional env block.
    expect(section).toContain('"command": "camp", "args": ["mcp"]');
    expect(guide).toMatch(/"command": "camp", "args": \["mcp"\]/);
    expect(section).toContain('"type": "stdio"');
    expect(guide).toContain('"type": "stdio"');
    for (const name of ["CAMP_SERVER", "CAMP_TOKEN"]) {
      expect(section).toContain(name);
      expect(section).toContain(name);
    }
    expect(guide).toContain('"env": { "CAMP_SERVER": "https://basecamp.example.com", "CAMP_TOKEN": "<the token>" }');
  });
});

describe("the MCP guide: honesty", () => {
  it("keeps every JSON snippet valid JSON", () => {
    for (const f of fences.filter((x) => x.kind === "json")) expect(() => JSON.parse(f.body), f.body).not.toThrow();
  });

  it("marks every client's configuration UNVERIFIED, since no agent product was run", () => {
    for (const heading of ["### Claude Code", "### Claude Desktop and claude.ai", "### Cursor", "### VS Code", "### Codex"]) {
      expect(section(heading), heading).toContain("UNVERIFIED");
    }
    expect(guide).toContain("**No agent product was run.**");
  });

  it("gives a source for each remote client", () => {
    for (const url of ["https://code.claude.com/docs/en/mcp", "https://claude.com/docs/connectors/custom/remote-mcp", "https://docs.grok.com/build/agents-window/mcp", "https://code.visualstudio.com/docs/agents/reference/mcp-configuration", "https://learn.chatgpt.com/docs/extend/mcp?surface=cli"]) {
      expect(guide, url).toContain(url);
    }
  });

  it("uses no placeholder that is not a real address, and never puts a real-looking token in a snippet", () => {
    expect(guide).not.toMatch(/<[A-Z][A-Z-]+>/);
    expect(guide).not.toMatch(new RegExp(`${brand.tokenPrefix}[A-Za-z0-9_-]{16,}`));
  });

  it("is linked from the install guide, which points back to nothing it lacks", () => {
    expect(install).toContain("[MCP.md](MCP.md)");
  });
});
