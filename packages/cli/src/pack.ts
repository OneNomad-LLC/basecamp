import { createReadStream } from "node:fs";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { brand } from "@nomad-deploy/schema/brand";
import ignore, { type Ignore } from "ignore";
import { create, WriteEntry } from "tar";
import { CliError, exitCodes } from "./errors.ts";

// Packs a folder into the archive the server accepts (apps/server/src/build/upload.ts): a gzipped tar of
// regular files, with plain relative `/` paths. Not in `commands/`: the loader treats every file there as a command.
//
// What is sent is decided in two steps so a dry run shows exactly what a real run sends:
//   planPack   walks the folder and decides, per entry, send / leave out (with the rule) / skip (with the reason).
//   writeArchive streams the planned files into a .tar.gz on disk; nothing is held in memory, whatever the size.
//
// The rules, in the order they are applied to each entry (first match wins):
//   1. Always left out: any entry named `.git`, `node_modules` or the tool's own folder (`.nd`), at any depth.
//   2. Env files: `.env` and `.env.<anything>` (an uploaded .env is a leaked secret) unless `includeEnv`;
//      `.env.example`, `.env.sample`, `.env.template` and `.env.dist` are allowed, because they hold no values by convention.
//   3. Ignore files: `.gitignore` and `.ndignore` in the root and in every sub-folder that is not itself left out. A file
//      applies to its own folder and below, deeper files override shallower ones, `.ndignore` overrides `.gitignore` in
//      the same folder (so it can re-include with `!pattern`), and patterns follow git's rules (the `ignore` package).
//      Not read: `.git/info/exclude` and the global git ignore file.
//   4. Anything that is not a regular file or a folder is skipped: symbolic links (never followed, never sent), sockets,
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
]);
const envExamples = new Set([".env.example", ".env.sample", ".env.template", ".env.dist"]);
const envRule = "env file: not uploaded because it may hold secrets (--include-env sends it)";
const isEnvName = (name: string) => name === ".env" || (name.startsWith(".env.") && !envExamples.has(name));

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
  /** The folder the ignore files sit in, relative to the root ("" for the root). Patterns are relative to it. */
  base: string;
  /** .gitignore then .ndignore of that folder, as one rule list, so a later rule overrides an earlier one (`!pattern` re-includes). */
  ig: Ignore;
}

const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/**
 * The verdict of the layered ignore files for one path, as `<ignore file>: <pattern>`, or null when none of them ignores it.
 * Git's rule: of the layers (one per folder, root first) the deepest one that matches decides. Within a folder
 * the rules of both files form one list. A folder's files are only read after the folder itself was kept, so no layer
 * ever has to judge a folder that a deeper layer re-includes.
 */
function ignoredBy(layers: readonly Layer[], rel: string, isDir: boolean): string | null {
  let rule: string | null = null;
  for (const layer of layers) {
    const local = layer.base ? rel.slice(layer.base.length + 1) : rel;
    const r = layer.ig.test(isDir ? `${local}/` : local);
    if (r.ignored) rule = `${r.rule?.mark ?? "ignore file"}: ${r.rule?.pattern ?? "(a parent folder is ignored)"}`;
    else if (r.unignored) rule = null;
  }
  return rule;
}

export interface PlanOptions {
  /** Send env files too. */
  includeEnv?: boolean;
}

export async function planPack(root: string, options: PlanOptions = {}): Promise<PackPlan> {
  const plan: PackPlan = { root, files: [], leftOut: [], skipped: [], totalBytes: 0, ignoreFilesRead: [], problems: [] };

  async function walk(abs: string, rel: string, inherited: readonly Layer[]): Promise<void> {
    const ig = ignore();
    let read = false;
    for (const name of ignoreFileNames) {
      const file = rel ? `${rel}/${name}` : name;
      try {
        if (!(await lstat(join(abs, name))).isFile()) continue;
        ig.add((await readFile(join(abs, name), "utf8")).split(/\r?\n/).map((pattern) => ({ pattern, mark: file })));
        plan.ignoreFilesRead.push(file);
        read = true;
      } catch {
        // No such ignore file here (or unreadable): nothing to apply.
      }
    }
    const layers = read ? [...inherited, { base: rel, ig }] : inherited;

    for (const ent of (await readdir(abs, { withFileTypes: true })).sort(byName)) {
      const path = rel ? `${rel}/${ent.name}` : ent.name;
      const isDir = ent.isDirectory();
      const kind = isDir ? "directory" : "file";

      const builtIn = alwaysLeftOut.get(ent.name) ?? (!options.includeEnv && isEnvName(ent.name) ? envRule : null);
      if (builtIn) { plan.leftOut.push({ path, rule: builtIn, kind }); continue; }
      const rule = ignoredBy(layers, path, isDir);
      if (rule) { plan.leftOut.push({ path, rule, kind }); continue; }

      if (isDir) { await walk(join(abs, ent.name), path, layers); continue; }
      if (ent.isSymbolicLink()) { plan.skipped.push({ path, why: "symbolic link (never followed or uploaded)" }); continue; }
      if (!ent.isFile()) { plan.skipped.push({ path, why: "not a regular file (socket, FIFO or device)" }); continue; }
      if (ent.name.includes("\\")) { plan.skipped.push({ path, why: "the name contains a backslash, which the server refuses" }); continue; }

      const st = await lstat(join(abs, ent.name));
      plan.files.push({ path, size: st.size, executable: (st.mode & 0o111) !== 0 });
      plan.totalBytes += st.size;
      if (st.size > packLimits.maxFileBytes) {
        plan.problems.push(`${path} is ${size(st.size)}; the server refuses a single file over ${size(packLimits.maxFileBytes)}. Add it to ${ignoreFileNames[1]} or remove it.`);
      }
    }
  }

  await walk(root, "", []);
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
export async function writeArchive(plan: PackPlan, dest: string): Promise<{ sizeBytes: number }> {
  async function* entries() {
    for (const f of plan.files) {
      yield new WriteEntry({ path: f.path, mode: f.executable ? 0o755 : 0o644, mtime: archiveTime, size: f.size }, createReadStream(join(plan.root, f.path)));
    }
  }
  try {
    await create({ file: dest, gzip: true, portable: true }, [entries()]);
  } catch (e) {
    throw new CliError({
      code: "operation_failed",
      message: `The folder could not be packed: ${e instanceof Error ? e.message : String(e)}`,
      hint: "A file may have been changed or removed while it was read, or cannot be read by this user. Fix that and run it again.",
      exitCode: exitCodes.operationFailed,
    });
  }
  return { sizeBytes: (await stat(dest)).size };
}
