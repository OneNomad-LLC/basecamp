import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The real CLI as a child process whose stdout is closed before it writes, as in `camp --help | head -1` when
// `head` has exited. It must end quietly: no stack trace, and the conventional status for a closed pipe.

const bin = fileURLToPath(new URL("../bin/camp.js", import.meta.url));

function runWithClosedStdout(args: string[]): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CAMP_CONFIG_DIR: process.cwd() } });
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });
    child.stdout.destroy(); // the reader has gone away before the first byte arrives
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

describe("a closed stdout", () => {
  it("ends `camp --help` quietly, with status 141 (128 + SIGPIPE) and no stack trace", async () => {
    const r = await runWithClosedStdout(["--help"]);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(141);
  });

  it("does the same for a command that prints a result", async () => {
    const r = await runWithClosedStdout(["version"]);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(141);
  });
});
