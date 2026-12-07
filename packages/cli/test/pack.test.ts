import { createHash } from "node:crypto";
import { chmodSync, createReadStream, createWriteStream, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { defaultUnpackLimits, extractUpload } from "../../../apps/server/src/build/upload.ts";
import { createConfigStore } from "../src/config.ts";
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
      "keep.txt": "k", ".git/config": "c", "node_modules/x/index.js": "i", ".camp/link.json": "{}", ".nd/link.json": "{}",
      "pkg/node_modules/y.js": "y", "pkg/.git": "gitdir: elsewhere", "pkg/ok.js": "ok", "pkg/.camp/link.json": "{}",
    });
    const plan = await planPack(root);
    expect(paths(plan)).toEqual(["keep.txt", "pkg/ok.js"]);
    expect(Object.keys(leftOut(plan)).sort()).toEqual([".camp", ".git", ".nd", "node_modules", "pkg/.camp", "pkg/.git", "pkg/node_modules"]);
    expect(leftOut(plan)[".git"]).toMatch(/built in/);
  });

  it("leaves out .env and .env.* (a leaked secret) but keeps the example files, and --include-secrets sends them", async () => {
    const root = folder({
      ".env": "SECRET=1", ".env.local": "S=2", ".env.production": "S=3", "api/.env": "S=4",
      ".env.example": "S=", ".env.sample": "S=", ".env.template": "S=", ".environment": "not an env file", "app.js": "x",
    });
    const plan = await planPack(root);
    expect(paths(plan)).toEqual([".env.example", ".env.sample", ".env.template", ".environment", "app.js"]);
    expect(Object.keys(leftOut(plan)).sort()).toEqual([".env", ".env.local", ".env.production", "api/.env"]);
    expect(leftOut(plan)[".env"]).toMatch(/--include-secrets/);
    const sent = await planPack(root, { includeSecrets: true });
    expect(paths(sent)).toContain(".env");
    expect(paths(sent)).toContain("api/.env");
    expect(sent.leftOut).toEqual([]);
  });

  it("does not let an ignore file re-include a built-in exclusion", async () => {
    const root = folder({ ".gitignore": "!.env\n!node_modules\n", ".env": "S=1", "node_modules/a.js": "a", "ok.txt": "ok" });
    expect(paths(await planPack(root))).toEqual([".gitignore", "ok.txt"]);
  });
});

describe("secret files (C12)", () => {
  const secretNames = {
    ".envrc": "export T=1", ".pypirc": "[pypi]\npassword = p", ".netrc": "machine x password y", "_netrc": "machine x password y",
    "deploy.pem": "-----BEGIN RSA PRIVATE KEY-----\nx", "tls/server.key": "k", "id_rsa": "k", "keys/id_ed25519": "k", "id_ecdsa": "k", "id_rsa_work": "k",
    ".aws/credentials": "[default]", ".ssh/config": "Host x", "sub/.ssh/known_hosts": "h", "credentials.json": "{}", "secrets.json": "{}",
    "store.p12": "p", "store.jks": "j", ".git-credentials": "https://u:p@h", ".pgpass": "h:1:d:u:p", "terraform.tfstate": "{}", ".docker/config.json": "{}",
    ".npmrc": "//registry.npmjs.org/:_authToken=npm_abcdef\n",
  };
  const harmless = { "id_rsa.pub": "ssh-rsa AAA", "keyboard.js": "k", "monkey.txt": "m", "app.js": "a", "ca.pem": "-----BEGIN CERTIFICATE-----\nx" };
  const dirs = [".aws", ".ssh", "sub/.ssh", ".docker"];

  it("leaves out common secret files and folders by default, each with a rule that names the flag; look-alikes are sent", async () => {
    const root = folder({ ...secretNames, ...harmless });
    const plan = await planPack(root);
    const expected = [...Object.keys(secretNames).filter((p) => !dirs.some((d) => p.startsWith(`${d}/`))), ...dirs].sort();
    expect(Object.keys(leftOut(plan)).sort()).toEqual(expected);
    expect(paths(plan)).toEqual(Object.keys(harmless).sort());
    for (const l of plan.leftOut) { expect(l.secret, l.path).toBe(true); expect(l.rule, l.path).toMatch(/--include-secrets/); }
  });

  it("--include-secrets sends them all", async () => {
    const sent = await planPack(folder({ ...secretNames, ...harmless }), { includeSecrets: true });
    expect(sent.leftOut).toEqual([]);
    expect(paths(sent)).toEqual(expect.arrayContaining([".npmrc", ".aws/credentials", "id_rsa"]));
  });

  it(".npmrc: registry settings are sent (a build needs them); one that holds a credential is left out; an environment reference is not a credential", async () => {
    expect(paths(await planPack(folder({ ".npmrc": "registry=https://registry.example.test/\nsave-exact=true\n", "a.js": "a" })))).toEqual([".npmrc", "a.js"]);
    expect(paths(await planPack(folder({ ".npmrc": "//registry.example.test/:_authToken=${NPM_TOKEN}\n", "a.js": "a" })))).toEqual([".npmrc", "a.js"]);
    for (const text of ["//r.test/:_authToken=abc\n", "_auth=dXNlcjpwYXNz\n", "//r.test/:_password=cGFzcw==\n", "always-auth=true\n_authToken = abc"]) {
      const plan = await planPack(folder({ ".npmrc": text, "a.js": "a" }));
      expect(paths(plan), text).toEqual(["a.js"]);
      expect(leftOut(plan)[".npmrc"]).toMatch(/credential.*--include-secrets/);
    }
  });

  it(".pem: a certificate is sent, a private key (or anything unreadable as a certificate) is not", async () => {
    const plan = await planPack(folder({ "ca.pem": "-----BEGIN CERTIFICATE-----\nx", "k.pem": "-----BEGIN PRIVATE KEY-----\nx", "odd.pem": "" }));
    expect(paths(plan)).toEqual(["ca.pem"]);
    expect(Object.keys(leftOut(plan)).sort()).toEqual(["k.pem", "odd.pem"]);
  });

  it("never sends the CLI's own config folder, wherever it is, even with --include-secrets", async () => {
    const root = folder({ "app.js": "a", "state/other.txt": "o" });
    const dir = join(root, "state", "nd-config");
    createConfigStore(dir).saveServer("https://deploy.example.test", "tokensecretvalue123456789");
    for (const includeSecrets of [false, true]) {
      const plan = await planPack(root, { includeSecrets, configDir: dir });
      expect(paths(plan)).toEqual(["app.js", "state/other.txt"]);
      expect(leftOut(plan)["state/nd-config"]).toMatch(/saved login/);
    }
  });

  it("never sends a file that is a saved login of this CLI, whatever its name or place, even with --include-secrets", async () => {
    const root = folder({ "app.js": "a", "data.json": '{"hello":"world"}' });
    const saved = join(root, "backup");
    createConfigStore(saved).saveServer("https://deploy.example.test", "tokensecretvalue123456789");
    const copy = readFileSync(join(saved, "config.json"), "utf8");
    rmSync(saved, { recursive: true });
    writeFileSync(join(root, "notes.json"), copy);
    writeFileSync(join(root, "config.json.123.456.tmp"), copy);
    for (const includeSecrets of [false, true]) {
      const plan = await planPack(root, { includeSecrets }); // no config folder known at all
      expect(paths(plan)).toEqual(["app.js", "data.json"]);
      expect(leftOut(plan)["notes.json"]).toMatch(/saved login/);
      expect(leftOut(plan)["config.json.123.456.tmp"]).toMatch(/saved login/);
    }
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

  it("reads .campignore too, and it overrides .gitignore in the same folder", async () => {
    const root = folder({
      ".gitignore": "dist/\n*.map\n", ".campignore": "!dist/\nlarge-assets/\n",
      "dist/app.js": "built, needed on the server", "dist/app.js.map": "map", "large-assets/a.bin": "b", "src/x.js": "x",
    });
    const plan = await planPack(root);
    expect(paths(plan)).toEqual([".campignore", ".gitignore", "dist/app.js", "src/x.js"]);
    expect(leftOut(plan)["large-assets"]).toBe(".campignore: large-assets/");
    expect(leftOut(plan)["dist/app.js.map"]).toBe(".gitignore: *.map");
    expect(plan.ignoreFilesRead).toEqual([".gitignore", ".campignore"]);
  });
});

describe("where the packer differs from git, each verified (C21)", () => {
  it("case: matches the way git does on the platform (git on Linux is case-sensitive; on Windows and macOS it is not); both can be asked for", async () => {
    const root = folder({ ".gitignore": "Build/\n*.LOG\n", "build/x.js": "x", "a.log": "l", "keep.js": "k" });
    expect(paths(await planPack(root, { ignoreCase: false }))).toEqual([".gitignore", "a.log", "build/x.js", "keep.js"]);
    expect(paths(await planPack(root, { ignoreCase: true }))).toEqual([".gitignore", "keep.js"]);
    const byPlatform = paths(await planPack(root));
    expect(byPlatform).toEqual(process.platform === "win32" || process.platform === "darwin" ? [".gitignore", "keep.js"] : [".gitignore", "a.log", "build/x.js", "keep.js"]);
  });

  it("a UTF-8 byte-order mark at the start of an ignore file does not break its first pattern (git skips it)", async () => {
    const root = folder({ ".gitignore": "\uFEFFdist/\nnotes.txt\n", ".campignore": "\uFEFFextra.txt\n", "dist/a.js": "a", "notes.txt": "n", "extra.txt": "e", "keep.js": "k" });
    expect(paths(await planPack(root))).toEqual([".campignore", ".gitignore", "keep.js"]);
  });

  describe("ignore files in the folders above, when the folder is inside a repository", () => {
    const repo = (extra: Record<string, string> = {}) =>
      folder({ ".git/HEAD": "ref: x", ".gitignore": "*.log\ndist/\n/apps/web/generated/\n", "apps/.gitignore": "*.tmp\n", "apps/web/src/x.js": "x", "apps/web/a.log": "l", "apps/web/b.tmp": "t", "apps/web/generated/g.js": "g", "apps/web/dist/o.js": "o", "apps/other/a.log": "outside", ...extra });

    it("applies them from the repository root down to the packed folder, anchored at the folder each file is in", async () => {
      const root = repo();
      const plan = await planPack(join(root, "apps", "web"));
      expect(paths(plan)).toEqual(["src/x.js"]);
      expect(leftOut(plan)["a.log"]).toBe("../../.gitignore: *.log");
      expect(leftOut(plan)["b.tmp"]).toBe("../.gitignore: *.tmp");
      expect(leftOut(plan)["generated"]).toBe("../../.gitignore: /apps/web/generated/");
      expect(plan.ignoreFilesRead).toEqual(["../../.gitignore", "../.gitignore"]);
    });

    it("lets the packed folder's own ignore file override them, as a deeper file does in git", async () => {
      const root = repo({ "apps/web/.gitignore": "!a.log\n" });
      expect(paths(await planPack(join(root, "apps", "web")))).toEqual([".gitignore", "a.log", "src/x.js"]);
    });

    it("does nothing when there is no repository above (the same as before)", async () => {
      const root = repo();
      rmSync(join(root, ".git"), { recursive: true });
      expect(paths(await planPack(join(root, "apps", "web"))).sort()).toEqual(["a.log", "b.tmp", "dist/o.js", "generated/g.js", "src/x.js"]);
    });

    it("still packs a folder that a parent ignore file ignores (you chose it by naming it), and uses the rest of that file", async () => {
      const root = repo({ "dist/a.js": "a", "dist/b.log": "l", "dist/keep.js": "k" });
      expect(paths(await planPack(join(root, "dist"))).sort()).toEqual(["a.js", "keep.js"]);
    });

    it("an unreadable ignore file above is an error too", async () => {
      const root = repo();
      rmSync(join(root, "apps", ".gitignore"));
      mkdirSync(join(root, "apps", ".gitignore"));
      await expect(planPack(join(root, "apps", "web"))).rejects.toMatchObject({ code: "validation_failed" });
    });
  });

  it("the executable bit: kept where the file system has one; Windows has none, so nothing is executable there (documented in the help)", async () => {
    const root = folder({ "run.sh": "#!/bin/sh\n", "plain.txt": "p" });
    chmodSync(join(root, "run.sh"), 0o755);
    const plan = await planPack(root);
    expect(plan.files.find((f) => f.path === "run.sh")!.executable).toBe(process.platform !== "win32");
    expect(plan.files.find((f) => f.path === "plain.txt")!.executable).toBe(false);
  });
});

describe("an ignore file that cannot be read (C10)", () => {
  it("is an error that names the file, not a silent drop that uploads everything it listed", async () => {
    const root = folder({ "app.js": "a", "sub/x.js": "x" });
    mkdirSync(join(root, "sub", ".gitignore")); // present, but not a file we can read as patterns
    await expect(planPack(root)).rejects.toMatchObject({ code: "validation_failed", exitCode: 6, message: expect.stringContaining("sub/.gitignore") });
  });

  it.skipIf(!(() => { const d = temp(); try { symlinkSync("x", join(d, "l")); return true; } catch { return false; } })())("refuses a symbolic link, as git does", async () => {
    const root = folder({ "real-ignore": "secret.txt\n", "secret.txt": "s" });
    symlinkSync(join(root, "real-ignore"), join(root, ".gitignore"));
    await expect(planPack(root)).rejects.toMatchObject({ code: "validation_failed", message: expect.stringMatching(/\.gitignore.*symbolic link/) });
  });

  it("still treats a missing ignore file as nothing to apply", async () => {
    expect(paths(await planPack(folder({ "a.txt": "a" })))).toEqual(["a.txt"]);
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
