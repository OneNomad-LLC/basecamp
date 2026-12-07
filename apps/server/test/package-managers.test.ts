import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect } from "vitest";
import { DEFAULT_BUILDER_NETWORK, runRailpack } from "../src/build/railpack.ts";
import { docker } from "../src/docker/client.ts";
import { removeImage } from "../src/docker/images.ts";
import { ensureNetwork } from "../src/docker/networks.ts";
import { slowIt } from "./slow.ts";

// An app with no Dockerfile builds and runs whichever package manager its lockfile names: npm, pnpm, yarn or bun.
// Each fixture (e2e/fixtures/pm-*) has one dependency and a build script that writes the user agent of the package manager
// running it; the running app answers with that and a value from the dependency. None sets `packageManager`, as many repositories don't.

const fixtures = resolve(import.meta.dirname, "../../../e2e/fixtures");
const id = randomBytes(3).toString("hex");
const sh = (args: string[]) => spawnSync("docker", args, { encoding: "utf8" });
const hasDocker = sh(["info"]).status === 0;
const managers = ["npm", "pnpm", "yarn", "bun"] as const;
const images: string[] = [];
const containers: string[] = [];

describe.skipIf(!hasDocker)("package managers", () => {
  beforeAll(async () => { await ensureNetwork(DEFAULT_BUILDER_NETWORK); }, 60_000);

  afterAll(async () => {
    for (const c of containers) sh(["rm", "-f", c]);
    for (const i of images) await removeImage(i, { force: true }).catch(() => undefined);
    for (const m of managers) await docker().getVolume(`nomad-buildcache-app_pm${m}${id}`).remove().catch(() => undefined);
  }, 60_000);

  for (const manager of managers) {
    slowIt(`builds and runs an app whose lockfile is ${manager}'s`, async () => {
      const tag = `nd-test/pm-${manager}-${id}:1`;
      images.push(tag);
      const lines: string[] = [];
      await runRailpack({
        contextDir: resolve(fixtures, `pm-${manager}`), tag, owner: { appId: `app_pm${manager}${id}`, deploymentId: `dep_pm${manager}${id}` },
        limits: { cpus: 2, memoryBytes: 2 * 1024 ** 3 }, commands: {}, onOutput: (l) => lines.push(l),
      }).catch((e: unknown) => { throw new Error(`${String(e)}\n${lines.slice(-30).join("\n")}`); });

      const name = `nd-test-pm-${manager}-${id}`;
      containers.push(name);
      expect(sh(["run", "-d", "--name", name, "-e", "PORT=3000", "-p", "127.0.0.1::3000", tag]).status).toBe(0);
      const port = sh(["port", name, "3000"]).stdout.trim().split(":").pop();
      let body = "";
      for (let i = 0; i < 60 && !body; i++) {
        body = await fetch(`http://127.0.0.1:${port}/`).then((r) => (r.ok ? r.text() : ""), () => "");
        if (!body) await new Promise((r) => setTimeout(r, 500));
      }
      expect(body.startsWith(`${manager}/`), `the build ran under: ${body.split("\n")[0] || "(no answer)"}\n${sh(["logs", name]).stderr}`).toBe(true);
      expect(body).toContain("ms 1m");
    }, 600_000);
  }
});
