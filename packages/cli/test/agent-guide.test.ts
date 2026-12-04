import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { brand } from "@onenomad/schema/brand";
import { apiError } from "@onenomad/schema/errors";
import { defaultTokenScopes } from "@onenomad/schema/entities/token";
import { exitCodes } from "../src/errors.ts";
import { cleanTempDirs, makeTempDir, runCli, sendJson, startFakeServer } from "../src/testing.ts";

// Keeps packages/cli/agent-guide.md true: `camp agent-guide` prints it, it stays short, and every `camp` command in it
// (in a code fence or in backticks) is accepted by the real CLI.

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const guide = readFileSync(join(root, "packages/cli/agent-guide.md"), "utf8").replace(/\r\n/g, "\n");

afterAll(cleanTempDirs);

function words(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? "");
}

const fenced = [...guide.matchAll(/^```sh\n([\s\S]*?)^```/gm)].flatMap((m) => m[1]!.split("\n")).map((l) => l.trim()).filter(Boolean);
const inline = [...guide.matchAll(/`(camp [^`]+)`/g)].map((m) => m[1]!);
const commands = [...fenced, ...inline]
  .flatMap((l) => l.split(/&&|\|\||;|\|/))
  .map((s) => s.trim())
  .filter((s) => s.startsWith("camp ") && !s.includes("<command>"));

describe("camp agent-guide", () => {
  it("prints the guide", async () => {
    const r = await runCli(["agent-guide"]);
    expect(r.code).toBe(0);
    expect(r.stdout.trimEnd()).toBe(guide.trimEnd());
    expect(r.stderr).toBe("");
  });

  it("prints { guide } with --json, and needs no server or login", async () => {
    const r = await runCli(["agent-guide", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json<{ guide: string }>()).toEqual({ guide });
  });

  it("is short", () => {
    expect(guide.split("\n").length).toBeLessThan(150);
  });
});

describe("the agent guide: what it says", () => {
  it("names the real environment variables, scopes and exit codes", () => {
    expect(guide).toContain("CAMP_SERVER");
    expect(guide).toContain("CAMP_TOKEN");
    expect(guide).toContain(defaultTokenScopes.map((s) => `\`${s}\``).slice(0, 2).join(", "));
    expect(guide).toContain("missing_scope");
    for (const [name, code] of Object.entries(exitCodes)) {
      if (code >= 2 && name !== "forbidden") expect(guide, `exit code ${code}`).toContain(`${code} `);
    }
    expect(guide).toContain(brand.cliCommand);
  });

  it("points at guides that exist", () => {
    for (const path of [...guide.matchAll(/`(docs\/[\w./-]+)`/g)].map((m) => m[1]!)) {
      expect(() => readFileSync(join(root, path)), path).not.toThrow();
    }
  });
});

describe("the agent guide: the camp commands", () => {
  it("has commands to check", () => {
    expect(commands.length).toBeGreaterThanOrEqual(15);
  });

  it("are accepted by the real CLI (no unknown command or option)", async () => {
    const fake = await startFakeServer((_req, res) => sendJson(res, 404, apiError("not_found")));
    try {
      for (const command of commands) {
        const argv = words(
          command
            .replace(/<[^>\s][^>]*>/g, "x")
            .replace(/\s\d?>\s*\S+/g, "")
            .replace(/\s<\s*\S+/g, "")
            .replace(/"?\$CAMP_SERVER"?/g, fake.url)
            .replace(/"?\$\{?[A-Z_]+\}?"?/g, "x"),
        ).slice(1);
        if (argv[0] === "mcp") argv.push("--help"); // the real one would serve until its input ends
        const r = await runCli(argv, {
          cwd: makeTempDir("nd-agent-guide-"),
          env: { CAMP_SERVER: fake.url, CAMP_TOKEN: `${brand.tokenPrefix}x`.padEnd(24, "x"), CAMP_CONFIG_DIR: makeTempDir("nd-agent-guide-") },
          stdinText: "token",
        });
        const usage = r.code === 2 && /unknown (option|command)|missing required argument|too many arguments|argument missing|required option|invalid argument|excess arguments/i.test(r.stderr);
        expect(usage, `${command}\n${r.stderr}`).toBe(false);
      }
    } finally {
      await fake.close();
    }
  });
});
