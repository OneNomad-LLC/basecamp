import type { GithubFramework } from "@onenomad/schema/entities/git-connection";

// What a repository (or a folder of one) is, from its file list and a few files' text: the answer of `githubInspect`, with no network and no disk
// here so it is tested over plain objects. The reading is github/inspect.ts's. What the suggestions mean follows how the build plans a folder
// (build/plan.ts): a Dockerfile in the root directory always wins, else the automatic builder (Railpack) looks for package.json, then the other
// files below. A command is suggested only where the automatic build would not find it on its own; null says "leave it empty".

/** The files of a repository: every path (relative to the repository root) and the text of those that were read. */
export interface RepoFiles {
  paths: readonly string[];
  text: Readonly<Record<string, string>>;
}

export interface Detection {
  framework: GithubFramework;
  frameworkName: string;
  hasDockerfile: boolean;
  packageManager: "npm" | "pnpm" | "yarn" | "bun" | null;
  installCommand: string | null;
  buildCommand: string | null;
  startCommand: string | null;
  port: number | null;
  notes: string[];
  /** False for a folder that is a library or a leftover (a package.json with nothing to run): not offered as a root directory. */
  isApp: boolean;
}

export const MAX_ROOT_DIRECTORIES = 20;
const MAX_DEPTH = 3;
/** What is read per folder (and so what `filesToRead` asks for). Anything bigger is skipped by the reader. */
export const MAX_FILE_BYTES = 256 * 1024;

const join = (dir: string, file: string) => (dir === "." ? file : `${dir}/${file}`);
const SKIPPED_SEGMENTS = new Set(["node_modules", "vendor", "dist", "build", "out", "target", "coverage", "__pycache__", "venv", "env", "tmp"]);
const MARKERS = ["package.json", "Dockerfile", "requirements.txt", "pyproject.toml", "Pipfile", "go.mod", "Gemfile", "composer.json"];
// A page of docs or assets is not an app: index.html alone makes a folder a static site only where nothing else lives and the name is not one of these.
const NOT_SITE_FOLDERS = new Set(["public", "static", "docs", "doc", "assets", "src", "www", "site", "examples", "example", "test", "tests", "e2e", "fixtures"]);

const dirOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".");
const baseOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** The files worth reading to detect what `dir` holds (those that exist). */
export function filesToRead(paths: readonly string[], dir: string): string[] {
  const have = new Set(paths);
  return ["package.json", "Dockerfile", "requirements.txt", "pyproject.toml", "Pipfile", "Gemfile"].map((f) => join(dir, f)).filter((p) => have.has(p));
}

/** Folders other than the top that hold something buildable: at most `MAX_ROOT_DIRECTORIES`, shallowest and then alphabetical first. */
export function candidateDirectories(paths: readonly string[]): string[] {
  const dirs = new Map<string, Set<string>>();
  for (const p of paths) {
    const dir = dirOf(p);
    if (dir === ".") continue;
    const segments = dir.split("/");
    if (segments.length > MAX_DEPTH || segments.some((s) => SKIPPED_SEGMENTS.has(s) || s.startsWith("."))) continue;
    (dirs.get(dir) ?? dirs.set(dir, new Set()).get(dir)!).add(baseOf(p));
  }
  const found: string[] = [];
  for (const [dir, files] of dirs) {
    const marked = MARKERS.some((m) => files.has(m));
    const site = !marked && files.has("index.html") && !NOT_SITE_FOLDERS.has(baseOf(dir));
    if (marked || site) found.push(dir);
  }
  return found.sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : 1)).slice(0, MAX_ROOT_DIRECTORIES);
}

interface PackageJson {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
  main?: string;
  packageManager?: string;
  workspaces?: unknown;
}

function parseJson(text: string | undefined): PackageJson | null {
  if (text === undefined) return null;
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as PackageJson) : null;
  } catch {
    return null;
  }
}

const LOCKFILES: [string, NonNullable<Detection["packageManager"]>][] = [["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["bun.lock", "bun"], ["bun.lockb", "bun"], ["package-lock.json", "npm"]];

// Named for display; the order is the order of precedence (a Next.js app that also has vite for tests is a Next.js app).
const NODE_FRAMEWORKS: { test: (d: Record<string, string>) => boolean; framework: GithubFramework; name: string }[] = [
  { test: (d) => "next" in d, framework: "nextjs", name: "Next.js" },
  { test: (d) => "nuxt" in d || "nuxt3" in d, framework: "nuxt", name: "Nuxt" },
  { test: (d) => "@sveltejs/kit" in d, framework: "sveltekit", name: "SvelteKit" },
  { test: (d) => "astro" in d, framework: "astro", name: "Astro" },
  { test: (d) => Object.keys(d).some((k) => k.startsWith("@remix-run/")), framework: "remix", name: "Remix" },
  { test: (d) => "react-scripts" in d, framework: "react", name: "Create React App" },
  { test: (d) => "vite" in d, framework: "vite", name: "Vite" },
];
const NODE_SERVERS: [string, string][] = [["express", "Express"], ["fastify", "Fastify"], ["koa", "Koa"], ["hono", "Hono"], ["@nestjs/core", "NestJS"], ["@hapi/hapi", "hapi"]];

function portFromScript(script: string | undefined): number | null {
  const m = script ? /(?:--port[ =]|-p |PORT=)(\d{2,5})\b/.exec(script) : null;
  const n = m?.[1] ? Number(m[1]) : null;
  return n !== null && n >= 1 && n <= 65535 ? n : null;
}

const PYTHON_FRAMEWORKS: Record<string, string> = { django: "Django", flask: "Flask", fastapi: "FastAPI" };
const pythonFramework = (text: string): string | null => {
  const m = /\b(django|flask|fastapi)\b/i.exec(text);
  return m ? PYTHON_FRAMEWORKS[m[1]!.toLowerCase()]! : null;
};

/** What `dir` is (`.` for the top). `files.paths` must hold the whole repository's paths, `files.text` what `filesToRead` named. */
export function detect(files: RepoFiles, dir: string): Detection {
  const have = new Set(files.paths);
  const has = (f: string) => have.has(join(dir, f));
  const text = (f: string) => files.text[join(dir, f)];
  const notes: string[] = [];
  const out: Detection = {
    framework: "other", frameworkName: "Not detected", hasDockerfile: has("Dockerfile"), packageManager: null,
    installCommand: null, buildCommand: null, startCommand: null, port: null, notes, isApp: true,
  };

  if (out.hasDockerfile) {
    const expose = /^[ \t]*EXPOSE\s+(\d{1,5})/im.exec(text("Dockerfile") ?? "")?.[1];
    return {
      ...out, framework: "docker", frameworkName: "Dockerfile", port: expose ? Number(expose) : null,
      notes: ["The build uses the Dockerfile as written; install, build and start commands are ignored.", ...(expose ? [] : ["The Dockerfile does not EXPOSE a port: set the port the app listens on."])],
    };
  }

  if (has("package.json")) {
    const pkg = parseJson(text("package.json"));
    if (!pkg) {
      notes.push("package.json could not be read as JSON, so the framework is a guess.");
    }
    const deps = { ...pkg?.devDependencies, ...pkg?.dependencies };
    const known = NODE_FRAMEWORKS.find((f) => f.test(deps));
    const server = NODE_SERVERS.find(([d]) => d in deps);
    const manager = LOCKFILES.find(([f]) => has(f))?.[1] ?? (/^(npm|pnpm|yarn|bun)@/.exec(pkg?.packageManager ?? "")?.[1] as Detection["packageManager"] | undefined) ?? null;
    out.packageManager = manager;
    if (known) { out.framework = known.framework; out.frameworkName = known.name; }
    else if (server) { out.framework = "node"; out.frameworkName = `Node.js (${server[1]})`; }
    else { out.framework = "node"; out.frameworkName = "Node.js"; }
    out.port = portFromScript(pkg?.scripts?.start);

    if (!manager) notes.push("No lockfile: dependency versions are not pinned, so two builds of the same code can differ. Commit one (package-lock.json, pnpm-lock.yaml, yarn.lock or bun.lock).");
    const staticSite = out.framework === "vite" || out.framework === "react" || (out.framework === "astro" && !("@astrojs/node" in deps));
    if (known) {
      notes.push(staticSite
        ? `The automatic build runs the "build" script and serves the files it makes as a static site: leave the commands empty.`
        : "The automatic build installs with the lockfile's package manager, runs the \"build\" script and starts the app as the framework says: leave the commands empty.");
    } else if (!pkg?.scripts?.start && !pkg?.main && !has("index.js")) {
      // Where the automatic build cannot tell what to run, say what is likely.
      const entry = ["server.js", "app.js", "main.js", "src/index.js", "server.mjs", "index.mjs"].find((f) => has(f));
      if (entry) {
        out.startCommand = `node ${entry}`;
        notes.push(`package.json has no "start" script, so the automatic build could not tell what to run: "${out.startCommand}" is suggested.`);
      } else {
        notes.push('package.json has no "start" script and no obvious entry file: add a "start" script, or set a start command.');
      }
    } else {
      notes.push("The automatic build installs with the lockfile's package manager, runs the \"build\" script if there is one and runs \"start\": leave the commands empty.");
    }
    out.isApp = Boolean(known || server || pkg?.scripts?.start || out.startCommand);
    if (dir !== "." && Object.values({ ...pkg?.dependencies, ...pkg?.devDependencies }).some((v) => typeof v === "string" && v.startsWith("workspace:"))) {
      notes.push("This folder uses other packages of the repository (workspace: dependencies). The build only sees this folder, so keep the root directory at the top of the repository and set the build and start commands for this app (for example a --filter build).");
    }
    return out;
  }

  const py = [text("requirements.txt"), text("pyproject.toml"), text("Pipfile")].filter((t): t is string => t !== undefined);
  if (py.length || has("requirements.txt") || has("pyproject.toml") || has("Pipfile")) {
    const fw = pythonFramework(py.join("\n"));
    out.framework = "python";
    out.frameworkName = fw ? `Python (${fw})` : "Python";
    notes.push(fw ? "The automatic build installs the requirements and starts the app as the framework says: leave the commands empty." : "The automatic build installs the requirements. If it cannot tell how to start the app (no Django, Flask or FastAPI in the requirements), set a start command.");
    return out;
  }
  if (has("go.mod")) { notes.push("The automatic build compiles the module and runs the binary: leave the commands empty."); return { ...out, framework: "go", frameworkName: "Go" }; }
  if (has("Gemfile")) {
    const rails = /\brails\b/i.test(text("Gemfile") ?? "");
    notes.push("The automatic build installs the gems and starts the app: leave the commands empty.");
    return { ...out, framework: "ruby", frameworkName: rails ? "Ruby on Rails" : "Ruby" };
  }
  if (has("composer.json")) { notes.push("The automatic build installs with Composer and serves the app with PHP: leave the commands empty."); return { ...out, framework: "php", frameworkName: "PHP" }; }
  const others: [string[], string][] = [[["Cargo.toml"], "Rust"], [["deno.json", "deno.jsonc"], "Deno"], [["pom.xml", "build.gradle", "build.gradle.kts"], "Java"], [["mix.exs"], "Elixir"]];
  const other = others.find(([fs]) => fs.some(has));
  if (other) return { ...out, frameworkName: other[1], notes: [`The automatic build recognises ${other[1]}: leave the commands empty.`] };
  if (has("index.html") || has("Staticfile")) {
    return { ...out, framework: "static", frameworkName: "Static site", notes: ["The automatic build serves the files as they are: leave the commands empty."] };
  }
  return { ...out, isApp: false, notes: ["Nothing here says how to build it: add a Dockerfile, or one of the files the automatic build looks for (package.json, requirements.txt, go.mod, Gemfile, composer.json, index.html)."] };
}
