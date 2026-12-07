import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";
import type { BuildSettings } from "@onenomad/schema/entities/app";
import { DockerError } from "../docker/errors.ts";
import { buildImage } from "../docker/images.ts";
import type { Owner } from "../docker/labels.ts";
import { type BuildLimits, RailpackFailure, runRailpack } from "./railpack.ts";

export type { BuildLimits } from "./railpack.ts";

/** What planBuild decided. Plain data: safe to store, send and log. */
export interface BuildPlan {
  method: "dockerfile" | "automatic";
  /** Directory inside the upload that is the build context ("." for the upload itself). */
  rootDirectory: string;
  /** Dockerfile path relative to the root directory, for the dockerfile method. */
  dockerfile?: string;
  /** The detected stack, when known. `source` says where the version came from. */
  stack?: { name: string; version?: string; source?: string };
  /** Set when `next` is a dependency of the build root's package.json, for either build method (task 5.2). The deploy job reads it from the deployment's config snapshot. */
  framework?: "nextjs";
  /** The port the app is expected to listen on, if it could be detected. */
  port?: number;
  /** Commands the user set. null means "use what the builder detected". */
  commands: { install: string | null; build: string | null; start: string | null };
  warnings: string[];
  /** One line for the top of the build log, e.g. "Next.js 16.2.1 from package.json (automatic build)". */
  summary: string;
}

/** The files the automatic builder recognises, in the order they are checked. Shown in the "nothing detected" hint. */
const DETECTED_FILES = [
  "package.json (Node.js)",
  "requirements.txt, pyproject.toml or Pipfile (Python)",
  "go.mod (Go)",
  "Gemfile (Ruby)",
  "composer.json (PHP)",
  "Cargo.toml (Rust)",
  "deno.json (Deno)",
  "pom.xml or build.gradle (Java)",
  "mix.exs (Elixir)",
  "index.html (static site)",
];

const LOCKFILES = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"];

const NODE_FRAMEWORKS: { dep: string; name: string; port?: number }[] = [
  { dep: "next", name: "Next.js", port: 3000 },
  { dep: "nuxt", name: "Nuxt", port: 3000 },
  { dep: "@sveltejs/kit", name: "SvelteKit" },
  { dep: "astro", name: "Astro" },
  { dep: "@remix-run/node", name: "Remix" },
  { dep: "vite", name: "Vite" },
];

const exists = (path: string) => stat(path).then(() => true, () => false);

/** The folder could not be turned into a build plan. Not an API error: it happens in the build job, which records it as the deployment's failure (step "detect"). */
export class BuildPlanError extends Error {
  readonly hint: string;
  readonly detail: Record<string, string>;
  constructor(message: string, hint: string, detail: Record<string, string> = {}) {
    super(message);
    this.hint = hint;
    this.detail = detail;
  }
}

function buildFailed(message: string, hint: string, detail: Record<string, string> = {}): BuildPlanError {
  return new BuildPlanError(message, hint, detail);
}

/** Strip range operators so "^16.2.1" reads "16.2.1". Ranges with spaces or tags are returned as written. */
const cleanVersion = (range: string) => range.replace(/^[\^~>=v\s]+/, "");

function portFromScript(script: unknown): number | undefined {
  if (typeof script !== "string") return undefined;
  const m = /(?:--port[ =]|-p |PORT=)(\d{2,5})\b/.exec(script);
  return m?.[1] ? Number(m[1]) : undefined;
}

interface PackageJson {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
  engines?: { node?: string };
  main?: string;
}

async function detectNode(root: string, plan: BuildPlan): Promise<void> {
  let pkg: PackageJson = {};
  try {
    pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as PackageJson;
  } catch {
    plan.warnings.push("package.json could not be read as JSON, so the stack and version are unknown.");
  }
  const deps = { ...pkg.devDependencies, ...pkg.dependencies };
  if (deps["next"]) plan.framework = "nextjs";
  const framework = NODE_FRAMEWORKS.find((f) => deps[f.dep]);
  const frameworkVersion = framework ? deps[framework.dep] : undefined;
  if (framework && frameworkVersion) {
    plan.stack = { name: framework.name, version: cleanVersion(frameworkVersion), source: "package.json" };
  } else {
    const engine = pkg.engines?.node;
    plan.stack = engine
      ? { name: "Node.js", version: cleanVersion(engine), source: "package.json engines" }
      : { name: "Node.js" };
  }
  const port = portFromScript(pkg.scripts?.start) ?? framework?.port;
  if (port) plan.port = port;

  const lock = await Promise.all(LOCKFILES.map((f) => exists(join(root, f))));
  if (!lock.some(Boolean)) {
    plan.warnings.push("No lockfile found: dependency versions are not pinned, so two builds of the same code can differ.");
  }
  if (!pkg.scripts?.start && !plan.commands.start && !pkg.main && !(await exists(join(root, "index.js")))) {
    plan.warnings.push('package.json has no "start" script, so the builder has to guess how to start the app. Add one or set a start command.');
  }
}

/** A Dockerfile app is a Next.js app when the package.json next to the Dockerfile lists `next`. */
async function isNextApp(root: string): Promise<boolean> {
  try {
    const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as PackageJson;
    return !!{ ...pkg.devDependencies, ...pkg.dependencies }["next"];
  } catch {
    return false;
  }
}

async function detectOther(root: string, plan: BuildPlan): Promise<boolean> {
  const has = async (...files: string[]) => (await Promise.all(files.map((f) => exists(join(root, f))))).some(Boolean);
  if (await has("requirements.txt", "pyproject.toml", "Pipfile")) plan.stack = { name: "Python" };
  else if (await has("go.mod")) {
    const version = /^go\s+(\S+)/m.exec(await readFile(join(root, "go.mod"), "utf8").catch(() => ""))?.[1];
    plan.stack = version ? { name: "Go", version, source: "go.mod" } : { name: "Go" };
  } else if (await has("Gemfile")) plan.stack = { name: "Ruby" };
  else if (await has("composer.json")) plan.stack = { name: "PHP" };
  else if (await has("Cargo.toml")) plan.stack = { name: "Rust" };
  else if (await has("deno.json", "deno.jsonc")) plan.stack = { name: "Deno" };
  else if (await has("pom.xml", "build.gradle", "build.gradle.kts")) plan.stack = { name: "Java" };
  else if (await has("mix.exs")) plan.stack = { name: "Elixir" };
  else if (await has("index.html", "Staticfile")) plan.stack = { name: "Static site", source: "index.html" };
  else return false;
  return true;
}

function dockerfilePort(text: string): number | undefined {
  const m = /^\s*EXPOSE\s+(\d{1,5})/im.exec(text);
  return m?.[1] ? Number(m[1]) : undefined;
}

function summarise(plan: BuildPlan): string {
  if (plan.method === "dockerfile") return `Dockerfile at ${plan.rootDirectory === "." ? "the root" : plan.rootDirectory}: building it as written`;
  const s = plan.stack;
  const what = s ? `${s.name}${s.version ? ` ${s.version}` : ""}${s.source ? ` from ${s.source}` : ""}` : "unknown stack";
  return `${what} (automatic build)`;
}

/**
 * Inspect a source directory and decide how to build it. Reads files only; nothing is run.
 * A Dockerfile in the root directory always wins. Throws a BuildPlanError (with a hint) when there is
 * no Dockerfile and nothing the automatic builder recognises, or when the settings point at nothing.
 */
export async function planBuild(dir: string, buildSettings: Partial<BuildSettings> = {}): Promise<BuildPlan> {
  const rootDirectory = normalize(buildSettings.rootDirectory?.trim() || ".").split("\\").join("/").replace(/\/$/, "") || ".";
  if (isAbsolute(rootDirectory) || rootDirectory === ".." || rootDirectory.startsWith("../") || /^[a-zA-Z]:/.test(rootDirectory)) {
    throw buildFailed(
      `The root directory "${rootDirectory}" is outside the upload.`,
      'Set the root directory to a folder inside your project, such as "apps/web", or leave it as ".".',
    );
  }
  const root = join(dir, rootDirectory);
  if (!(await stat(root).then((s) => s.isDirectory(), () => false))) {
    throw buildFailed(
      `The root directory "${rootDirectory}" does not exist in the upload.`,
      'Fix the root directory in the app settings so it names a folder in your project, or leave it as ".".',
    );
  }

  const plan: BuildPlan = {
    method: "automatic",
    rootDirectory,
    commands: {
      install: buildSettings.installCommand ?? null,
      build: buildSettings.buildCommand ?? null,
      start: buildSettings.startCommand ?? null,
    },
    warnings: [],
    summary: "",
  };
  const where = rootDirectory === "." ? "the root of the project" : `"${rootDirectory}"`;

  const dockerfileText = await readFile(join(root, "Dockerfile"), "utf8").catch(() => undefined);
  if (dockerfileText !== undefined) {
    plan.method = "dockerfile";
    plan.dockerfile = "Dockerfile";
    const port = dockerfilePort(dockerfileText);
    if (port) plan.port = port;
    if (await isNextApp(root)) plan.framework = "nextjs";
    if (plan.commands.install || plan.commands.build || plan.commands.start) {
      plan.warnings.push("The install, build and start commands are ignored because a Dockerfile is used.");
    }
  } else if (buildSettings.builder === "dockerfile") {
    throw buildFailed(
      `The app is set to build from a Dockerfile, but there is none in ${where}.`,
      "Add a file named Dockerfile there, or switch the build method to automatic in the app settings.",
    );
  } else if (await exists(join(root, "package.json"))) {
    await detectNode(root, plan);
  } else if (!(await detectOther(root, plan))) {
    throw buildFailed(
      `Nothing in ${where} says how to build this app.`,
      `Add a Dockerfile to ${where}, or add one of the files the automatic builder looks for: ${DETECTED_FILES.join("; ")}. If your app is in a subfolder, set the root directory.`,
    );
  }
  plan.summary = summarise(plan);
  return plan;
}

export interface ExecutePlanOptions {
  /** The directory planBuild was given. The plan's rootDirectory is applied inside it. */
  contextDir: string;
  /** Image tag, e.g. "nomad/app_123:dep_456". */
  tag: string;
  owner: Owner;
  /** Applies to both methods. */
  limits: BuildLimits;
  /** Called with each line of output, in order. The first line is plan.summary. */
  onOutput?: (line: string) => void;
  signal?: AbortSignal;
  /**
   * The app's environment variables, secrets included, for the build (task 2.3; `hash` is envVarsFor's). Railpack gets them as its build
   * environment, a Dockerfile build as build args. As on Vercel, a secret is therefore visible to the whole build and may be baked into image
   * layers if the app's build copies it (writes it to a file, bundles it into client code, `RUN echo $X > file`). The caller masks secret values in the log.
   */
  env?: { vars: Record<string, string>; hash: string };
}

/** The names a Dockerfile declares with ARG (`ARG A`, `ARG A=1`, `ARG A B`). Docker ignores a build arg that is not declared, and warns. */
export function declaredArgs(dockerfile: string): Set<string> {
  const names = new Set<string>();
  for (const m of dockerfile.matchAll(/^\s*ARG\s+(.+)$/gim)) {
    for (const part of m[1]!.trim().split(/\s+/)) names.add(part.split("=")[0]!);
  }
  return names;
}

/**
 * A build failed. `step` names where ("Step 3/5 : RUN npm ci", "[railpack] build", "analyse", ...),
 * `logTail` has the last lines of output, and `cause` is the DockerError or RailpackFailure underneath.
 */
export class BuildStepError extends Error {
  step: string;
  method: BuildPlan["method"];
  logTail: string[];
  constructor(method: BuildPlan["method"], step: string, message: string, logTail: string[], cause: unknown) {
    super(message, { cause });
    this.name = "BuildStepError";
    this.method = method;
    this.step = step;
    this.logTail = logTail;
  }
}

/** Build the image the plan describes. Resolves with the image id. Throws BuildStepError. */
export async function executePlan(plan: BuildPlan, options: ExecutePlanOptions): Promise<string> {
  const { tag, owner, limits, signal } = options;
  const tail: string[] = [];
  const onOutput = (line: string) => {
    tail.push(line);
    if (tail.length > 60) tail.shift();
    options.onOutput?.(line);
  };
  const contextDir = join(options.contextDir, plan.rootDirectory);
  if (signal?.aborted) throw new BuildStepError(plan.method, "cancelled", "The build was cancelled.", [], signal.reason);
  onOutput(plan.summary);
  try {
    if (plan.method === "dockerfile") {
      const dockerfile = plan.dockerfile ?? "Dockerfile";
      // Only declared ARGs: Docker's warning for the rest ("build-args were not consumed") would list names, and there is no use sending values nobody reads.
      const declared = declaredArgs(await readFile(join(contextDir, dockerfile), "utf8").catch(() => ""));
      const buildArgs = Object.fromEntries(Object.entries(options.env?.vars ?? {}).filter(([k]) => declared.has(k)));
      return await buildImage({
        contextDir,
        tag,
        owner,
        dockerfile,
        ...(Object.keys(buildArgs).length ? { buildArgs } : {}),
        memoryBytes: limits.memoryBytes,
        cpus: limits.cpus,
        onOutput,
        ...(signal ? { signal } : {}),
      });
    }
    return await runRailpack({
      contextDir,
      tag,
      owner,
      limits,
      commands: plan.commands,
      ...(options.env ? { env: options.env } : {}),
      onOutput,
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    if (err instanceof RailpackFailure) throw new BuildStepError(plan.method, err.step, err.message, err.logTail, err);
    if (err instanceof DockerError) {
      throw new BuildStepError(plan.method, err.step ?? "build", err.message, tail.slice(), err);
    }
    throw new BuildStepError(plan.method, "build", (err as Error).message, tail.slice(), err);
  }
}
