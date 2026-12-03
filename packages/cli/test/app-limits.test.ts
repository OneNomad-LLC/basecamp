import { afterAll, afterEach, describe, expect, it } from "vitest";
import { brand } from "@nomad-deploy/schema/brand";
import { appLimits } from "@nomad-deploy/schema/entities/app";
import { exitCodes } from "../src/errors.ts";
import { cleanTempDirs, runCli, sendJson, startFakeServer } from "../src/testing.ts";

// C17: the CLI checks an app's settings against the limits the schema exports, before it sends anything, so it and the API cannot disagree.

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

const TOKEN = `${brand.tokenPrefix}applimitstesttokenxxxxxxxxxx1`;
async function cli(argv: string[]) {
  const s = await startFakeServer((_req, res) => sendJson(res, 500, { code: "internal", message: "no", hint: "no", status: 500 }));
  closers.push(s.close);
  const r = await runCli(argv, { env: { ND_SERVER: s.url, ND_TOKEN: TOKEN, ND_PROJECT: "site" } });
  return { r, sent: s.requests.length };
}

describe("apps set / create", () => {
  it.each([
    [["--root-dir", "../x"], /must stay inside/],
    [["--root-dir", "/etc"], /relative/],
    [["--root-dir", "a\\b"], /backslash/],
    [["--memory", String(appLimits.memoryLimitMb.max + 1)], new RegExp(`${appLimits.memoryLimitMb.min} to ${appLimits.memoryLimitMb.max}`)],
    [["--memory", String(appLimits.memoryLimitMb.min - 1)], /whole number from/],
    [["--cpu", String(appLimits.cpuLimit.min / 10)], new RegExp(`from ${appLimits.cpuLimit.min} to ${appLimits.cpuLimit.max}`)],
    [["--health-path", "/a b"], /spaces/],
    [["--health-path", "health"], /start with \//],
    [["--start-command", "x".repeat(appLimits.commandMaxLength + 1)], new RegExp(`limit is ${appLimits.commandMaxLength}`)],
  ])("%j is refused as a usage error before anything is sent", async (flags, message) => {
    for (const argv of [["apps", "set", "web", ...flags], ["apps", "create", "web", ...flags]]) {
      const { r, sent } = await cli(argv);
      expect(r.code, argv.join(" ").slice(0, 60)).toBe(exitCodes.usage);
      expect(r.stderr).toMatch(message);
      expect(sent).toBe(0);
    }
  });

  it("names the schema's limits in its help, so they cannot drift", async () => {
    const help = (await runCli(["apps", "set", "--help"])).stdout.replace(/\s+/g, " "); // the help wraps its lines
    expect(help).toContain(`${appLimits.memoryLimitMb.min} to ${appLimits.memoryLimitMb.max}`);
    expect(help).toContain(`${appLimits.cpuLimit.min} to ${appLimits.cpuLimit.max}`);
    expect(help).toContain(`at most ${appLimits.commandMaxLength} characters`);
  });
});
