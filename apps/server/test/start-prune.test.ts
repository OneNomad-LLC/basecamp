import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildImage, ensureImagePulled, removeImage } from "../src/docker/images.ts";
import { readSettings, SettingsError } from "../src/http/env.ts";
import { withTestDb } from "./db.ts";

// B19: the start-up clear of unused image layers is daemon-wide. Where the daemon is shared (a developer machine, a
// CI runner, a test stack) it can take a layer out from under another build, which then fails with "lease does not
// exist", "CreateDiff: NotFound" or "unable to find image". CAMP_PRUNE_IMAGE_LAYERS=false turns it off.

const base = { CAMP_DATABASE_URL: "postgres://x", CAMP_DATA_DIR: "/d", CAMP_PUBLIC_BASE_URL: "http://203.0.113.5" };

describe("CAMP_PRUNE_IMAGE_LAYERS", () => {
  it("is on unless it says false, and a typo is refused by name", () => {
    expect(readSettings(base).pruneImageLayers).toBe(true);
    expect(readSettings({ ...base, CAMP_PRUNE_IMAGE_LAYERS: "true" }).pruneImageLayers).toBe(true);
    expect(readSettings({ ...base, CAMP_PRUNE_IMAGE_LAYERS: "false" }).pruneImageLayers).toBe(false);
    expect(() => readSettings({ ...base, CAMP_PRUNE_IMAGE_LAYERS: "off" })).toThrow(SettingsError);
    expect(() => readSettings({ ...base, CAMP_PRUNE_IMAGE_LAYERS: "off" })).toThrow(/CAMP_PRUNE_IMAGE_LAYERS/);
  });
});

const t = withTestDb();
const tmps: string[] = [];
const tags: string[] = [];
const children: ChildProcess[] = [];
afterAll(async () => {
  for (const c of children) c.kill();
  for (const tag of tags) await removeImage(tag, { force: true }).catch(() => undefined);
  for (const d of tmps) await rm(d, { recursive: true, force: true });
});

const freePort = () => new Promise<number>((res, rej) => {
  const s = createServer();
  s.once("error", rej);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address() as { port: number }; s.close(() => res(port)); });
});

/** The real main.ts, as a process, with the clear turned off. Resolves with what it printed once it answers its health route. */
async function startServer(dataDir: string, port: number) {
  const entry = resolve(import.meta.dirname, "../src/main.ts");
  const out: string[] = [];
  const child = spawn(process.execPath, [entry], {
    cwd: resolve(import.meta.dirname, ".."),
    env: {
      ...process.env, CAMP_DATABASE_URL: t.url, CAMP_DATA_DIR: dataDir, CAMP_PUBLIC_BASE_URL: `http://127.0.0.1:${port}`,
      CAMP_HOST: "127.0.0.1", CAMP_PORT: String(port), CAMP_PRUNE_IMAGE_LAYERS: "false", CAMP_CADDY_ADMIN_URL: "http://127.0.0.1:1",
    },
  });
  children.push(child);
  child.stdout.on("data", (d: Buffer) => out.push(d.toString()));
  child.stderr.on("data", (d: Buffer) => out.push(d.toString()));
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`the server exited: ${out.join("")}`);
    if (await fetch(`http://127.0.0.1:${port}/v1/health`).then((r) => r.status > 0, () => false)) return { child, out };
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`the server never answered: ${out.join("")}`);
}

describe("starting and restarting a real server beside a running build", () => {
  it("does not clear image layers, and the build is not disturbed", async () => {
    await ensureImagePulled("busybox:1.36");
    const dir = await mkdtemp(join(tmpdir(), "nd-prune-"));
    tmps.push(dir);
    const dataDir = await mkdtemp(join(tmpdir(), "nd-prune-data-"));
    tmps.push(dataDir);
    await writeFile(join(dir, "Dockerfile"), `FROM busybox:1.36\nRUN echo one > /one && sleep 4\nRUN echo two > /two && sleep 4\nCMD ["true"]\n`);
    const tag = `nd-test/prune-${randomBytes(4).toString("hex")}:1`;
    tags.push(tag);
    const build = buildImage({ contextDir: dir, tag, owner: { appId: `app_prune${randomBytes(3).toString("hex")}` } });

    const port = await freePort();
    for (let round = 0; round < 2; round++) {
      const { child, out } = await startServer(dataDir, port);
      expect(out.join("")).toMatch(/Not clearing unused image layers/);
      child.kill();
      await new Promise((r) => child.once("exit", r));
    }
    await expect(build).resolves.toMatch(/^sha256:/);
  }, 120_000);
});
