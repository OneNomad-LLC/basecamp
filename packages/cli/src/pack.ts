import { createReadStream } from "node:fs";
import { existsSync, realpathSync } from "node:fs";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { brand } from "@onenomad/schema/brand";
import ignore, { type Ignore } from "ignore";
import { create, WriteEntry } from "tar";
import { configFileSchema } from "./config.ts";
import { CliError, exitCodes } from "./errors.ts";

// Packs a folder into the archive the server accepts (apps/server/src/build/upload.ts): a gzipped tar of
// regular files, with plain relative `/` paths. Not in `commands/`: the loader treats every file there as a command.
//
// What is sent is decided in two steps so a dry run shows exactly what a real run sends:
//   planPack   walks the folder and decides, per entry, send / leave out (with the rule) / skip (with the reason).
//   writeArchive streams the planned files into a .tar.gz on disk; nothing is held in memory, whatever the size.
//
// The rules, in the order they are applied to each entry (first match wins):
//   1. Always left out: any entry named `.git`, `node_modules` or the tool's own folder (`.camp`), at any depth.
//   2. This tool's own saved login, NEVER sent (not even with --include-secrets): the config folder wherever it is
//      (`configDir`), and any small .json file with the shape of the tool's config file (`isSavedLogin`).
//   3. Files that may hold secrets (`secretByName`, `secretByContent`) unless `includeSecrets`: an uploaded secret is a leaked
//      secret. `.env.example`, `.env.sample`, `.env.template` and `.env.dist` are allowed, because they hold no values by convention.
//   4. Ignore files: `.gitignore` and `.campignore` in the root and in every sub-folder that is not itself left out. A file
//      applies to its own folder and below, deeper files override shallower ones, `.campignore` overrides `.gitignore` in
//      the same folder (so it can re-include with `!pattern`), and patterns follow git's rules (the `ignore` package),
//      case-sensitively on Linux and not on Windows and macOS, as git's defaults are. When the folder is inside a repository
//      (a `.git` above it), the ignore files of the folders from the repository root down to its parent apply first, as in git;
//      a rule that ignores the folder itself is not applied to what is inside it (naming the folder says you want it).
//      Not read: `.git/info/exclude` and the global git ignore file.
//   5. Anything that is not a regular file or a folder is skipped: symbolic links (never followed, never sent), sockets,
//      FIFOs, devices. Skipped entries are reported, never an error.
// Empty folders are not sent (git does not keep them either).

const nd = brand.cliCommand;

/** The tool's own folder in a project: the app link lives here. Never uploaded. */
export const toolFolder = `.${nd}`;
/** Ignore files, in order of precedence (later wins within one folder). */
export const ignoreFileNames = [".gitignore", `.${nd}ignore`] as const;
const alwaysLeftOut: ReadonlyMap<string, string> = new Map([
  [".git", "built in: .git is never uploaded"],
  ["node_modules", "built in: node_modules is never uploaded (the server installs dependencies)"],
  [toolFolder, `built in: ${toolFolder} is this tool's own folder`],
  // shortcut: the folder's name before the rename to Nomad Basecamp, still left out; drop it once old links are gone.
  [".nd", "built in: .nd is this tool's folder under its old name"],
]);
const envExamples = new Set([".env.example", ".env.sample", ".env.template", ".env.dist"]);
export const secretsFlag = "--include-secrets";
const secretRule = (why: string) => `possible secret (${why}): not uploaded (${secretsFlag} sends it)`;
const isEnvName = (name: string) => name === ".env" || (name.startsWith(".env.") && !envExamples.has(name));

// Names that hold secrets by convention, each with the reason shown to the person. Matched on the lower-cased name.
const secretFileNames: ReadonlyMap<string, string> = new Map([
  [".envrc", "direnv file: it exports environment variables, usually secrets"],
  [".pypirc", "Python package index login"],
  [".netrc", "login for command line tools"],
  ["_netrc", "login for command line tools (the Windows name of .netrc)"],
  [".pgpass", "Postgres passwords"],
  [".git-credentials", "git passwords"],
  [".dockercfg", "container registry login"],
  [".htpasswd", "web server passwords"],
  ["credentials.json", "a credentials file"],
  ["secrets.json", "a secrets file"],
  ["secrets.yml", "a secrets file"],
  ["secrets.yaml", "a secrets file"],
  ["serviceaccountkey.json", "a cloud service account key"],
  ["terraform.tfstate", "Terraform state: it holds resource secrets in clear"],
  ["terraform.tfstate.backup", "Terraform state: it holds resource secrets in clear"],
]);
/** Folders that hold logins or keys, left out whole at any depth. */
const secretFolderNames: ReadonlyMap<string, string> = new Map([
  [".aws", "AWS credentials"],
  [".ssh", "SSH keys"],
  [".gnupg", "GPG keys"],
  [".kube", "cluster credentials"],
  [".docker", "container registry login"],
  [".azure", "Azure login"],
]);
const secretFilePatterns: ReadonlyArray<readonly [RegExp, string]> = [
  [/\.(key|p12|pfx|jks|keystore|ppk)$/i, "private key or key store"],
  [/^id_(rsa|dsa|ecdsa|ed25519)(?!.*\.pub$)/i, "SSH private key"],
  [/^(service-account|client_secret).*\.json$/i, "a cloud service account or OAuth secret"],
];
const secretByName = (name: string, isDir: boolean): string | null => {
  const lower = name.toLowerCase();
  if (isDir) return secretFolderNames.get(lower) ?? null;
  if (isEnvName(name)) return "env file: it may hold secrets";
  return secretFileNames.get(lower) ?? secretFilePatterns.find(([re]) => re.test(name))?.[1] ?? null;
};

/** The most a file is read for a content check. A larger one is not a settings file or a certificate, so it counts as secret. */
const CHECK_BYTES = 64 * 1024;
// A registry login in .npmrc: `_auth`, `_authToken` or `_password`, bare or for one registry. A value that is only `${VARIABLE}` holds nothing.
const npmrcCredential = /^\s*(?:\/\/[^=\s]*:)?_(?:auth|authToken|password)\s*=\s*(?!\$\{[^}]*\}\s*$)\S/im;

/**
 * Files whose name alone does not decide. `.npmrc` is often only registry settings that a build needs, so it is sent unless it
 * holds a credential. A `.pem` is a certificate (public, often needed) or a private key: sent only when it says it is a certificate.
 */
async function secretByContent(abs: string, name: string, size: number): Promise<string | null> {
  const lower = name.toLowerCase();
  if (lower !== ".npmrc" && !lower.endsWith(".pem")) return null;
  if (size > CHECK_BYTES) return `${lower === ".npmrc" ? "an .npmrc" : "a .pem"} too large to check`;
  const text = await readFile(abs, "utf8").catch(() => "");
  if (lower === ".npmrc") return npmrcCredential.test(text) ? "an .npmrc that holds a registry credential" : null;
  return /BEGIN (CERTIFICATE|PUBLIC KEY)/.test(text) && !/PRIVATE KEY/.test(text) ? null : "a .pem that is not a plain certificate (a private key, or unreadable)";
}

/** A small .json file with the shape of this tool's own config file: a saved login, whatever it is called or wherever it was copied. */
async function isSavedLogin(abs: string, name: string, size: number): Promise<boolean> {
  if (size > CHECK_BYTES || !(/\.json$/i.test(name) || name.startsWith("config.json"))) return false;
  try {
    const text = await readFile(abs, "utf8");
    return text.includes('"servers"') && configFileSchema.safeParse(JSON.parse(text)).success;
  } catch {
    return false;
  }
}
const loginRule = (what: string) => `${what} holds a saved login of this tool: never uploaded, with or without ${secretsFlag}`;
const sameFolder = (a: string, b: string) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

/**
 * What the server refuses to unpack. These are the server's fixed defaults (`defaultUnpackLimits` in
 * apps/server/src/build/upload.ts; a test keeps the two equal). The size of the upload itself is a server setting
 * the client cannot know: that refusal arrives as the server's own `upload_too_large` error.
 */
export const packLimits = { maxFiles: 50_000, maxTotalBytes: 2 * 1024 ** 3, maxFileBytes: 256 * 1024 ** 2 } as const;

export interface PackedFile {
  /** Relative, `/` separated. */
  path: string;
  size: number;
  executable: boolean;
}
export interface LeftOut {
  path: string;
  /** Why, in words: a built-in rule, or `<ignore file>: <pattern>`. */
  rule: string;
  kind: "file" | "directory";
  /** Left out because it may hold a secret: `--include-secrets` sends it. (A saved login is never sent and is not marked.) */
  secret?: boolean;
}
export interface Skipped {
  path: string;
  why: string;
}
export interface PackPlan {
  root: string;
  files: PackedFile[];
  leftOut: LeftOut[];
  skipped: Skipped[];
  totalBytes: number;
  /** The ignore files that were read, relative to the root. */
  ignoreFilesRead: string[];
  /** What the server would refuse, if anything. Empty when the folder fits. */
  problems: string[];
}

interface Layer {
  /** A path relative to the packed root, as the path relative to the folder this layer's ignore files sit in (patterns are relative to it). */
  local(rel: string): string;
  /** .gitignore then .campignore of that folder, as one rule list, so a later rule overrides an earlier one (`!pattern` re-includes). */
  ig: Ignore;
}

const unreadableIgnoreFile = (file: string, why: string) =>
  new CliError({
    code: "validation_failed",
    message: `The ignore file ${file} cannot be used: ${why}. Nothing was uploaded, because what it lists would be sent.`,
    hint: `Make ${file} a regular file the current user can read (or remove it), then run it again.`,
    exitCode: exitCodes.validation,
    detail: { file },
  });

const byName =(a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/**
 * The verdict of the layered ignore files for one path, as `<ignore file>: <pattern>`, or null when none of them ignores it.
 * Git's rule: of the layers (one per folder, root first) the deepest one that matches decides. Within a folder
 * the rules of both files form one list. A folder's files are only read after the folder itself was kept, so no layer
 * ever has to judge a folder that a deeper layer re-includes.
 */
function ignoredBy(layers: readonly Layer[], rel: string, isDir: boolean): string | null {
  let rule: string | null = null;
  for (const layer of layers) {
    const local = layer.local(rel);
    const r = layer.ig.test(isDir ? `${local}/` : local);
    if (r.ignored) rule = `${r.rule?.mark ?? "ignore file"}: ${r.rule?.pattern ?? "(a parent folder is ignored)"}`;
    else if (r.unignored) rule = null;
  }
  return rule;
}

export interface PlanOptions {
  /** Send the files that may hold secrets too. Never the tool's own saved login. */
  includeSecrets?: boolean;
  /** The folder this tool keeps its saved login in. Never sent, wherever it is. */
  configDir?: string;
  /** Match ignore patterns case-insensitively. Default: as git's defaults are, yes on Windows and macOS, no elsewhere. */
  ignoreCase?: boolean;
  /** Ctrl-C: the walk stops (the promise rejects with the signal's reason). */
  signal?: AbortSignal;
}

/** The repository root above `root` (the nearest folder with a `.git`), or null when there is none or `root` is itself the root. */
function repositoryAbove(root: string): string | null {
  const start = resolve(root);
  for (let dir = start; ; ) {
    if (existsSync(join(dir, ".git"))) return dir === start ? null : dir;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

export async function planPack(root: string, options: PlanOptions = {}): Promise<PackPlan> {
  const plan: PackPlan = { root, files: [], leftOut: [], skipped: [], totalBytes: 0, ignoreFilesRead: [], problems: [] };
  const configFolders = new Set<string>();
  if (options.configDir) {
    configFolders.add(resolve(options.configDir));
    try { configFolders.add(realpathSync(options.configDir)); } catch { /* the folder does not exist, so nothing is in it */ }
  }
  const isConfigFolder = (abs: string) => [...configFolders].some((c) => sameFolder(resolve(abs), c));

  const ignoreCase = options.ignoreCase ?? (process.platform === "win32" || process.platform === "darwin");

  /** The ignore files of one folder as one rule list, or null when it has none. `label` names a file in the plan (its path relative to the packed root). */
  async function readIgnoreFiles(abs: string, label: (name: string) => string): Promise<{ ig: Ignore; rules: Array<{ pattern: string; mark: string }> } | null> {
    const rules: Array<{ pattern: string; mark: string }> = [];
    let read = false;
    for (const name of ignoreFileNames) {
      const file = label(name);
      // Only "there is no such file" means nothing to apply. Anything else would silently upload what the file lists, so it is an error.
      let st;
      try {
        st = await lstat(join(abs, name));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw unreadableIgnoreFile(file, e instanceof Error ? e.message : String(e));
      }
      if (!st.isFile()) throw unreadableIgnoreFile(file, st.isSymbolicLink() ? "it is a symbolic link, which git does not follow either" : "it is not a regular file");
      let text: string;
      try {
        text = await readFile(join(abs, name), "utf8");
      } catch (e) {
        throw unreadableIgnoreFile(file, e instanceof Error ? e.message : String(e));
      }
      // A byte-order mark is not part of a pattern (git skips it). The `ignore` package strips one only at the start of a whole list.
      rules.push(...text.replace(/^\uFEFF/, "").split(/\r?\n/).map((pattern) => ({ pattern, mark: file })));
      plan.ignoreFilesRead.push(file);
      read = true;
    }
    return read ? { ig: ignore({ ignorecase: ignoreCase }).add(rules), rules } : null;
  }

  async function walk(abs: string, rel: string, inherited: readonly Layer[]): Promise<void> {
    const read = await readIgnoreFiles(abs, (name) => (rel ? `${rel}/${name}` : name));
    const layers = read ? [...inherited, { local: (p: string) => (rel ? p.slice(rel.length + 1) : p), ig: read.ig }] : inherited;

    for (const ent of (await readdir(abs, { withFileTypes: true })).sort(byName)) {
      options.signal?.throwIfAborted();
      const path = rel ? `${rel}/${ent.name}` : ent.name;
      const isDir = ent.isDirectory();
      const kind = isDir ? "directory" : "file";

      const builtIn = alwaysLeftOut.get(ent.name) ?? (isDir && isConfigFolder(join(abs, ent.name)) ? loginRule("this folder") : null);
      if (builtIn) { plan.leftOut.push({ path, rule: builtIn, kind }); continue; }
      const why = options.includeSecrets ? null : secretByName(ent.name, isDir);
      if (why) { plan.leftOut.push({ path, rule: secretRule(why), kind, secret: true }); continue; }
      const rule = ignoredBy(layers, path, isDir);
      if (rule) { plan.leftOut.push({ path, rule, kind }); continue; }

      if (isDir) { await walk(join(abs, ent.name), path, layers); continue; }
      if (ent.isSymbolicLink()) { plan.skipped.push({ path, why: "symbolic link (never followed or uploaded)" }); continue; }
      if (!ent.isFile()) { plan.skipped.push({ path, why: "not a regular file (socket, FIFO or device)" }); continue; }
      if (ent.name.includes("\\")) { plan.skipped.push({ path, why: "the name contains a backslash, which the server refuses" }); continue; }

      const st = await lstat(join(abs, ent.name));
      if (await isSavedLogin(join(abs, ent.name), ent.name, st.size)) { plan.leftOut.push({ path, rule: loginRule("this file"), kind }); continue; }
      const content = options.includeSecrets ? null : await secretByContent(join(abs, ent.name), ent.name, st.size);
      if (content) { plan.leftOut.push({ path, rule: secretRule(content), kind, secret: true }); continue; }
      plan.files.push({ path, size: st.size, executable: (st.mode & 0o111) !== 0 });
      plan.totalBytes += st.size;
      if (st.size > packLimits.maxFileBytes) {
        plan.problems.push(`${path} is ${size(st.size)}; the server refuses a single file over ${size(packLimits.maxFileBytes)}. Add it to ${ignoreFileNames[1]} or remove it.`);
      }
    }
  }

  // The folders above, when this folder is inside a repository: root-most first, so a deeper file overrides a shallower one.
  const above: Layer[] = [];
  const top = repositoryAbove(root);
  if (top) {
    const chain: string[] = [];
    for (let dir = dirname(resolve(root)); ; dir = dirname(dir)) {
      chain.unshift(dir);
      if (dir === top) break;
    }
    for (const dir of chain) {
      const toRoot = relative(dir, resolve(root)).split(sep).join("/");
      const read = await readIgnoreFiles(dir, (name) => relative(resolve(root), join(dir, name)).split(sep).join("/"));
      if (!read) continue;
      // A rule that ignores the packed folder itself (`dist/` when you deploy ./dist) is left out; the rest of the file still applies.
      const self = read.ig.test(`${toRoot}/`);
      const ig = self.ignored && self.rule ? ignore({ ignorecase: ignoreCase }).add(read.rules.filter((r) => r.pattern !== self.rule!.pattern || r.mark !== self.rule!.mark)) : read.ig;
      above.push({ local: (p) => `${toRoot}/${p}`, ig });
    }
  }
  await walk(root, "", above);
  if (plan.files.length > packLimits.maxFiles) {
    plan.problems.push(`${plan.files.length} files; the server refuses more than ${packLimits.maxFiles}. Add folders such as build output or caches to ${ignoreFileNames[1]}.`);
  }
  if (plan.totalBytes > packLimits.maxTotalBytes) {
    plan.problems.push(`${size(plan.totalBytes)} in total; the server refuses more than ${size(packLimits.maxTotalBytes)} unpacked. Add large folders to ${ignoreFileNames[1]}.`);
  }
  return plan;
}

/** `3.2 MB`, `812 B`. */
export function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let n = bytes;
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < units.length - 1);
  return `${n.toFixed(n < 10 ? 1 : 0)} ${units[i]}`;
}

/** A validation error (exit 6) when the server would refuse the folder, naming what to change. */
export function assertFits(plan: PackPlan): void {
  if (plan.problems.length) {
    throw new CliError({
      code: "validation_failed",
      message: `This folder is too big for the server to accept: ${plan.problems.join(" ")}`,
      hint: `Leave the big things out with a ${ignoreFileNames[1]} file (same patterns as .gitignore), then run it again. \`${nd} deploy --dry-run\` lists what would be sent.`,
      exitCode: exitCodes.validation,
      detail: { problems: plan.problems },
    });
  }
  if (plan.files.length === 0) {
    throw new CliError({
      code: "validation_failed",
      message: "There is nothing to upload: every file in this folder is left out or skipped.",
      hint: `Run \`${nd} deploy --dry-run --verbose\` to see what was left out and by which rule, or deploy another folder.`,
      exitCode: exitCodes.validation,
    });
  }
}

// A fixed time on every entry: the same files give the same archive bytes, whenever and wherever they are packed.
const archiveTime = new Date("2020-01-01T00:00:00Z");

/** Stream the planned files into a gzipped tar at `dest`. Files are read one at a time; nothing is buffered whole. */
export async function writeArchive(plan: PackPlan, dest: string, signal?: AbortSignal): Promise<{ sizeBytes: number }> {
  async function* entries() {
    for (const f of plan.files) {
      signal?.throwIfAborted();
      yield new WriteEntry({ path: f.path, mode: f.executable ? 0o755 : 0o644, mtime: archiveTime, size: f.size }, createReadStream(join(plan.root, f.path)));
    }
  }
  try {
    await create({ file: dest, gzip: true, portable: true }, [entries()]);
  } catch (e) {
    if (signal?.aborted) throw e; // Ctrl-C, not a pack failure
    throw new CliError({
      code: "operation_failed",
      message: `The folder could not be packed: ${e instanceof Error ? e.message : String(e)}`,
      hint: "A file may have been changed or removed while it was read, or cannot be read by this user. Fix that and run it again.",
      exitCode: exitCodes.operationFailed,
    });
  }
  return { sizeBytes: (await stat(dest)).size };
}
