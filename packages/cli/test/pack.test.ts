import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { idPrefixes, newId } from "@nomad-deploy/schema/ids";
import { defaultUnpackLimits, extractUpload } from "../../../apps/server/src/build/upload.ts";
import { assertFits, packLimits, planPack, writeArchive, type PackPlan } from "../src/pack.ts";

// The packer against real folders, and the archive against the SERVER's own unpacker.

const dirs: string[] = [];
const temp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "nd-pack-test-"));
  dirs.push(d);
  return d;
};
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** Write `{ "a/b.txt": "content" }` under a fresh folder. */
function folder(files: Record<string, string>): string {
  const root = temp();
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const paths = (plan: PackPlan) => plan.files.map((f) => f.path);
const leftOut = (plan: PackPlan) => Object.fromEntries(plan.leftOut.map((l) => [l.path, l.rule]));

/** Pack, then unpack with the server's extractUpload; returns every extracted file as path -> text. */
async function roundTrip(plan: PackPlan): Promise<Record<string, string>> {
  const data = temp();
  const uploadId = newId(idPrefixes.sourceUpload);
  mkdirSync(join(data, "uploads"));
  await writeArchive(plan, join(data, "uploads", `${uploadId}.tar.gz`));
  const dest = join(data, "out");
  mkdirSync(dest);
  await extractUpload({ dataDir: data, uploadId, destDir: dest });
  const found: Record<string, string> = {};
  const walk = (rel: string) => {
    for (const e of readdirSync(join(dest, rel), { withFileTypes: true })) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p);
      else found[p] = readFileSync(join(dest, p), "utf8");
    }
  };
  walk("");
  return found;
}

describe("what is sent", () => {
  it("sends every file in a deterministic order and the server's own unpacker accepts the archive", async () => {
    const root = folder({ "b.txt": "b", "a/z.txt": "z", "a/y.txt": "y", "C.txt": "c", "src/deep/er/file.js": "x" });
    const plan = await planPack(root);
    expect(paths(plan)).toEqual(["C.txt", "a/y.txt", "a/z.txt", "b.txt", "src/deep/er/file.js"]);
    expect(plan.totalBytes).toBe(5);
    expect(await roundTrip(plan)).toEqual({ "C.txt": "c", "a/y.txt": "y", "a/z.txt": "z", "b.txt": "b", "src/deep/er/file.js": "x" });
  });

  it("makes the same archive bytes for the same files, wherever and whenever they are packed", async () => {
    const files = { "a.txt": "one", "dir/b.txt": "two" };
    const sums: string[] = [];
    for (let i = 0; i < 2; i++) {
      const plan = await planPack(folder(files));
      const out = join(temp(), "x.tar.gz");
      await writeArchive(plan, out);
      sums.push(createHash("sha256").update(readFileSync(out)).digest("hex"));
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(sums[0]).toBe(sums[1]);
  });

  it("handles long paths, unicode names and hard links (the server refuses hard link entries)", async () => {
    const long = `${"d".repeat(60)}/${"e".repeat(60)}/${"f".repeat(60)}.txt`;
    const root = folder({ [long]: "long", "café/über.txt": "uni", "orig.txt": "same" });
    linkSync(join(root, "orig.txt"), join(root, "hard.txt"));
    const plan = await planPack(root);
    expect(await roundTrip(plan)).toEqual({ [long]: "long", "café/über.txt": "uni", "orig.txt": "same", "hard.txt": "same" });
  });

  it.skipIf(process.platform === "win32")("keeps the execute bit and nothing else of the mode", async () => {
    const root = folder({ "run.sh": "#!/bin/sh\n", "plain.txt": "x" });
    (await import("node:fs")).chmodSync(join(root, "run.sh"), 0o755);
    const plan = await planPack(root);
    expect(plan.files.find((f) => f.path === "run.sh")?.executable).toBe(true);
    expect(plan.files.find((f) => f.path === "plain.txt")?.executable).toBe(false);
  });
});

describe("what is always left out", () => {
  it("leaves out .git, node_modules and the tool's own folder at any depth, each with its rule", async () => {
    const root = folder({
      "keep.txt": "k", ".git/config": "c", "node_modules/x/index.js": "i", ".nd/link.json": "{}",
      "pkg/node_modules/y.js": "y", "pkg/.git": "gitdir: elsewhere", "pkg/ok.js": "ok", "pkg/.nd/link.json": "{}",
    });
    const plan = await planPack(root);
    expect(paths(plan)).toEqual(["keep.txt", "pkg/ok.js"]);
    expect(Object.keys(leftOut(plan)).sort()).toEqual([".git", ".nd", "node_modules", "pkg/.git", "pkg/.nd", "pkg/node_modules"]);
    expect(leftOut(plan)[".git"]).toMatch(/built in/);
  });

  it("leaves out .env and .env.* (a leaked secret) but keeps the example files, and --include-env sends them", async () => {
    const root = folder({
      ".env": "SECRET=1", ".env.local": "S=2", ".env.production": "S=3", "api/.env": "S=4",
      ".env.example": "S=", ".env.sample": "S=", ".env.template": "S=", ".environment": "not an env file", "app.js": "x",
    });
    const plan = await planPack(root);
    expect(paths(plan)).toEqual([".env.example", ".env.sample", ".env.template", ".environment", "app.js"]);
    expect(Object.keys(leftOut(plan)).sort()).toEqual([".env", ".env.local", ".env.production", "api/.env"]);
    expect(leftOut(plan)[".env"]).toMatch(/--include-env/);
    const sent = await planPack(root, { includeEnv: true });
    expect(paths(sent)).toContain(".env");
    expect(paths(sent)).toContain("api/.env");
    expect(sent.leftOut).toEqual([]);
  });

  it("does not let an ignore file re-include a built-in exclusion", async () => {
    const root = folder({ ".gitignore": "!.env\n!node_modules\n", ".env": "S=1", "node_modules/a.js": "a", "ok.txt": "ok" });
    expect(paths(await planPack(root))).toEqual([".gitignore", "ok.txt"]);
  });
});

describe("ignore files", () => {
  it("applies .gitignore patterns, the way git does", async () => {
    const root = folder({
      ".gitignore": "dist/\n*.log\n/secret.txt\n# a comment\ntmp*\n",
      "dist/out.js": "o", "a.log": "l", "sub/b.log": "l", "secret.txt": "s", "sub/secret.txt": "kept: the slash anchors it to the root",
      "tmp1": "t", "src/main.js": "m",
    });
    const plan = await planPack(root);
    expect(paths(plan)).toEqual([".gitignore", "src/main.js", "sub/secret.txt"]);
    expect(leftOut(plan)).toEqual({ "a.log": ".gitignore: *.log", dist: ".gitignore: dist/", "secret.txt": ".gitignore: /secret.txt", "sub/b.log": ".gitignore: *.log", tmp1: ".gitignore: tmp*" });
    expect(plan.ignoreFilesRead).toEqual([".gitignore"]);
  });

  it("applies nested ignore files to their own folder only, and a deeper file overrides a shallower one", async () => {
    const root = folder({
      ".gitignore": "*.gen.js\n",
      "a.gen.js": "g", "a.js": "j",
      "pkg/.gitignore": "local.txt\n!keep.gen.js\n",
      "pkg/local.txt": "no", "pkg/keep.gen.js": "yes (re-included by the deeper file)", "pkg/drop.gen.js": "no", "pkg/sub/local.txt": "no",
      "other/local.txt": "yes: pkg/.gitignore does not reach here",
    });
    const plan = await planPack(root);
    expect(paths(plan)).toEqual([".gitignore", "a.js", "other/local.txt", "pkg/.gitignore", "pkg/keep.gen.js"]);
    expect(leftOut(plan)["pkg/local.txt"]).toBe("pkg/.gitignore: local.txt");
    expect(leftOut(plan)["pkg/sub/local.txt"]).toBe("pkg/.gitignore: local.txt");
  });

  it("applies negated patterns, and cannot re-include a file inside an ignored folder (as in git)", async () => {
    const root = folder({ ".gitignore": "*.txt\n!keep.txt\nbuild/\n!build/index.js\n", "a.txt": "a", "keep.txt": "k", "build/index.js": "i", "x.js": "x" });
    expect(paths(await planPack(root))).toEqual([".gitignore", "keep.txt", "x.js"]);
  });

  it("reads .ndignore too, and it overrides .gitignore in the same folder", async () => {
    const root = folder({
      ".gitignore": "dist/\n*.map\n", ".ndignore": "!dist/\nlarge-assets/\n",
      "dist/app.js": "built, needed on the server", "dist/app.js.map": "map", "large-assets/a.bin": "b", "src/x.js": "x",
    });
    const plan = await planPack(root);
    expect(paths(plan)).toEqual([".gitignore", ".ndignore", "dist/app.js", "src/x.js"]);
    expect(leftOut(plan)["large-assets"]).toBe(".ndignore: large-assets/");
    expect(leftOut(plan)["dist/app.js.map"]).toBe(".gitignore: *.map");
    expect(plan.ignoreFilesRead).toEqual([".gitignore", ".ndignore"]);
  });
});

describe("links and special files", () => {
  const canLink = (() => {
    const d = temp();
    try { symlinkSync("x", join(d, "l")); return true; } catch { return false; }
  })();

  it.skipIf(!canLink)("never follows or sends a symbolic link, skips it with a reason, and the archive is still accepted", async () => {
    const outside = folder({ "private.txt": "must not be uploaded" });
    const root = folder({ "real.txt": "r", "dir/inner.txt": "i" });
    symlinkSync(join(outside, "private.txt"), join(root, "leak.txt"));
    symlinkSync(outside, join(root, "leakdir"), "junction");
    symlinkSync("real.txt", join(root, "alias.txt"));
    const plan = await planPack(root);
    expect(paths(plan)).toEqual(["dir/inner.txt", "real.txt"]);
    expect(plan.skipped.map((s) => s.path).sort()).toEqual(["alias.txt", "leak.txt", "leakdir"]);
    expect(plan.skipped[0]?.why).toMatch(/symbolic link/);
    const out = await roundTrip(plan);
    expect(Object.keys(out).sort()).toEqual(["dir/inner.txt", "real.txt"]);
    expect(JSON.stringify(out)).not.toContain("must not be uploaded");
  });

  it.skipIf(!canLink)("does not report a symbolic link that an ignore file already leaves out", async () => {
    const root = folder({ ".gitignore": "alias.txt\n", "real.txt": "r" });
    symlinkSync("real.txt", join(root, "alias.txt"));
    const plan = await planPack(root);
    expect(plan.skipped).toEqual([]);
    expect(leftOut(plan)["alias.txt"]).toBe(".gitignore: alias.txt");
  });
});

describe("limits", () => {
  it("keeps the client-side limits equal to the server's", () => {
    expect(packLimits).toEqual({ maxFiles: defaultUnpackLimits.maxEntries, maxTotalBytes: defaultUnpackLimits.maxTotalBytes, maxFileBytes: defaultUnpackLimits.maxFileBytes });
  });

  it("refuses, naming what to change, a folder the server would refuse, and an empty one", async () => {
    const big: PackPlan = { root: "x", files: [{ path: "huge.bin", size: packLimits.maxFileBytes + 1, executable: false }], leftOut: [], skipped: [], totalBytes: packLimits.maxFileBytes + 1, ignoreFilesRead: [], problems: [`huge.bin is too big`] };
    expect(() => assertFits(big)).toThrow(/too big for the server/);
    const empty = await planPack(folder({ ".env": "S=1", "node_modules/a.js": "a" }));
    expect(() => assertFits(empty)).toThrow(/nothing to upload/);
  });

  it("flags a single file over the server's per-file limit while planning, without reading it", async () => {
    const root = temp();
    const big = join(root, "big.bin");
    writeFileSync(big, "");
    (await import("node:fs")).truncateSync(big, packLimits.maxFileBytes + 1); // sparse where the file system allows it
    const plan = await planPack(root);
    expect(plan.problems).toHaveLength(1);
    expect(plan.problems[0]).toMatch(/big\.bin/);
  }, 30_000);
});

describe("streaming", () => {
  it("packs and reads back a large file without holding it in memory", async () => {
    const root = temp();
    const MB = 1024 * 1024;
    const total = 192 * MB;
    // Incompressible-ish chunks so the archive is large too, written as a stream: the test itself never holds the file.
    const chunk = Buffer.alloc(MB);
    for (let i = 0; i < chunk.length; i++) chunk[i] = (i * 2654435761) >>> 24;
    await pipeline(Readable.from((function* () { for (let i = 0; i < total / MB; i++) yield chunk; })()), createWriteStream(join(root, "big.bin")));
    writeFileSync(join(root, "small.txt"), "s");

    const plan = await planPack(root);
    const out = join(temp(), "x.tar.gz");
    let peak = 0;
    const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().arrayBuffers); }, 5);
    const before = process.memoryUsage().arrayBuffers;
    try {
      await writeArchive(plan, out);
      // And the upload side: reading the archive back the way the command does (a stream), chunk by chunk.
      let read = 0;
      for await (const part of createReadStream(out)) { read += (part as Buffer).length; peak = Math.max(peak, process.memoryUsage().arrayBuffers); }
      expect(read).toBe(statSync(out).size);
    } finally {
      clearInterval(timer);
    }
    expect(statSync(out).size).toBeGreaterThan(1024); // it really packed the file
    // The file is 192 MB; holding it (or its archive) whole would put at least that much in array buffers.
    expect(peak - before).toBeLessThan(96 * MB);
  }, 120_000);
});
