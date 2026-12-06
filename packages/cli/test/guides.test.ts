import { cpSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { brand } from "@onenomad/schema/brand";
import { apiError } from "@onenomad/schema/errors";
import { cleanTempDirs, makeTempDir, runCli, sendJson, startFakeServer } from "../src/testing.ts";
import { campCommandsIn, guideArgv, incompleteUsage, wrongUsage } from "./guide-commands.ts";

// Every `camp` command written in docs/guides/*.md and docs/agents/*.md, in a code fence or in backticks, goes through the real CLI's
// parser, as the install guide's commands do (install-guide.test.ts). A command the CLI would call unknown, or short of an argument, fails here.

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const sampleDir = join(root, "e2e/fixtures/sample-app");
const files = ["docs/guides", "docs/agents"].flatMap((dir) => readdirSync(join(root, dir)).filter((f) => f.endsWith(".md")).map((f) => `${dir}/${f}`));

afterAll(cleanTempDirs);

describe("the commands in the guides", () => {
  it("covers every guide", () => {
    const onDisk = ["docs/guides", "docs/agents"].reduce((n, dir) => n + readdirSync(join(root, dir)).filter((f) => f.endsWith(".md")).length, 0);
    expect(files.length).toBe(onDisk);
    expect(onDisk).toBeGreaterThan(0);
  });

  for (const file of files) {
    const commands = campCommandsIn(readFileSync(join(root, file), "utf8"));
    it(`${file}: every camp command parses with the real CLI`, { timeout: 30_000 }, async () => {
      const fake = await startFakeServer((_req, res) => sendJson(res, 404, apiError("not_found")));
      const sample = makeTempDir("nd-sample-");
      cpSync(sampleDir, sample, { recursive: true });
      const bad: string[] = [];
      try {
        for (const { command, inline } of commands) {
          const argv = guideArgv(command, fake.url);
          if (argv.length === 0 || argv[0] === "mcp") continue; // `camp ...` in prose; `camp mcp` serves until stdin closes (mcp-guide.test.ts checks it)
          if (argv[0] === "deploy") argv.splice(1, 0, sample); // never pack the working folder
          const r = await runCli(argv, { env: { CAMP_SERVER: fake.url, CAMP_TOKEN: `${brand.tokenPrefix}x`.padEnd(24, "x") }, stdinText: "token" });
          const usage = r.code === 2 && (wrongUsage.test(r.stderr) || (!inline && incompleteUsage.test(r.stderr)));
          if (usage) bad.push(`${command}\n  ${r.stderr.trim()}`);
        }
      } finally {
        await fake.close();
      }
      expect(bad, file).toEqual([]);
    });
  }
});
