import { describe, expect, it } from "vitest";
import { githubFrameworks } from "@onenomad/schema/entities/git-connection";
import { candidateDirectories, detect, filesToRead, MAX_ROOT_DIRECTORIES, type RepoFiles } from "./detect.ts";

// Detection over plain file maps: `files` is what the repository holds (path to text), and everything is "read", as the reader would for the files filesToRead names.
const repo = (files: Record<string, string>): RepoFiles => ({ paths: Object.keys(files), text: files });
const pkg = (o: Record<string, unknown>) => JSON.stringify(o);

describe("a folder with one app", () => {
  it.each([
    ["Next.js", { dependencies: { next: "16.2.1", react: "19" }, scripts: { build: "next build", start: "next start" } }, "nextjs"],
    ["Nuxt", { dependencies: { nuxt: "4" } }, "nuxt"],
    ["SvelteKit", { devDependencies: { "@sveltejs/kit": "2", vite: "7" } }, "sveltekit"],
    ["Astro", { dependencies: { astro: "5" } }, "astro"],
    ["Remix", { dependencies: { "@remix-run/node": "2", "@remix-run/react": "2" } }, "remix"],
    ["Create React App", { dependencies: { "react-scripts": "5", react: "19" }, scripts: { start: "react-scripts start", build: "react-scripts build" } }, "react"],
    ["Vite", { devDependencies: { vite: "7" }, dependencies: { react: "19" }, scripts: { build: "vite build" } }, "vite"],
  ])("tells %s from its dependencies", (name, json, framework) => {
    const d = detect(repo({ "package.json": pkg(json), "package-lock.json": "{}" }), ".");
    expect(d).toMatchObject({ framework, frameworkName: name, hasDockerfile: false, packageManager: "npm", installCommand: null, buildCommand: null, startCommand: null, isApp: true });
    expect(githubFrameworks).toContain(d.framework);
  });

  it("prefers the framework over the bundler it uses (Next.js with vite for tests is Next.js)", () => {
    expect(detect(repo({ "package.json": pkg({ dependencies: { next: "16" }, devDependencies: { vite: "7", vitest: "1" } }) }), ".").framework).toBe("nextjs");
  });

  it("says a Vite app is served as a static site, with no command to set", () => {
    const d = detect(repo({ "package.json": pkg({ devDependencies: { vite: "7" }, scripts: { build: "vite build" } }), "pnpm-lock.yaml": "" }), ".");
    expect(d.packageManager).toBe("pnpm");
    expect(d.notes.join(" ")).toMatch(/static site/);
  });

  it("calls a server library's app Node.js with its name, and the package manager comes from the lockfile or the packageManager field", () => {
    const lock = (file: string) => detect(repo({ "package.json": pkg({ dependencies: { express: "5" }, scripts: { start: "node server.js" } }), [file]: "" }), ".");
    expect(lock("yarn.lock")).toMatchObject({ framework: "node", frameworkName: "Node.js (Express)", packageManager: "yarn", startCommand: null });
    expect(lock("bun.lockb").packageManager).toBe("bun");
    expect(detect(repo({ "package.json": pkg({ packageManager: "pnpm@9.1.0", scripts: { start: "node a.js" } }) }), ".").packageManager).toBe("pnpm");
    const none = detect(repo({ "package.json": pkg({ scripts: { start: "node a.js" } }) }), ".");
    expect(none.packageManager).toBeNull();
    expect(none.notes.join(" ")).toMatch(/No lockfile/);
  });

  it("reads a port from the start script", () => {
    expect(detect(repo({ "package.json": pkg({ scripts: { start: "node server.js --port 8081" } }) }), ".").port).toBe(8081);
    expect(detect(repo({ "package.json": pkg({ scripts: { start: "PORT=4000 node server.js" } }) }), ".").port).toBe(4000);
    expect(detect(repo({ "package.json": pkg({ scripts: { start: "node server.js" } }) }), ".").port).toBeNull();
  });

  it("suggests a start command only where the automatic build could not find one", () => {
    const none = detect(repo({ "package.json": pkg({ name: "x" }), "server.js": "" }), ".");
    expect(none).toMatchObject({ framework: "node", startCommand: "node server.js", isApp: true });
    expect(none.notes.join(" ")).toMatch(/no "start" script/);
    expect(detect(repo({ "package.json": pkg({ name: "x", main: "lib/main.js" }), "lib/main.js": "" }), ".").startCommand).toBeNull();
    expect(detect(repo({ "package.json": pkg({ name: "x" }), "index.js": "" }), ".").startCommand).toBeNull();
    const nothing = detect(repo({ "package.json": pkg({ name: "lib" }) }), ".");
    expect(nothing).toMatchObject({ startCommand: null, isApp: false });
  });

  it("copes with a package.json that is not JSON", () => {
    const d = detect(repo({ "package.json": "{ nope" }), ".");
    expect(d.framework).toBe("node");
    expect(d.notes.join(" ")).toMatch(/could not be read as JSON/);
  });

  it("uses a Dockerfile as written: the framework is docker, the port is its EXPOSE, and the commands are not suggested", () => {
    const d = detect(repo({ Dockerfile: "FROM node:22\nEXPOSE 8080\nCMD [\"node\",\"a.js\"]\n", "package.json": pkg({ dependencies: { next: "16" } }) }), ".");
    expect(d).toMatchObject({ framework: "docker", frameworkName: "Dockerfile", hasDockerfile: true, port: 8080, installCommand: null, buildCommand: null, startCommand: null });
    expect(d.notes.join(" ")).toMatch(/ignored/);
    expect(detect(repo({ Dockerfile: "FROM busybox\n" }), ".").notes.join(" ")).toMatch(/does not EXPOSE/);
  });

  it("reads a Dockerfile that is 256 KB of blank lines at once, and still finds an indented EXPOSE", () => {
    const started = Date.now();
    expect(detect(repo({ Dockerfile: `FROM busybox${"\n".repeat(256 * 1024)}` }), ".").port).toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
    expect(detect(repo({ Dockerfile: "FROM busybox\n\n\t expose 8080\n" }), ".").port).toBe(8080);
  });

  it.each([
    ["Python (Django)", { "requirements.txt": "Django==5.1\ngunicorn\n" }, "python"],
    ["Python (Flask)", { "requirements.txt": "flask>=3\n" }, "python"],
    ["Python (FastAPI)", { "pyproject.toml": "[project]\ndependencies = [\"fastapi\"]\n" }, "python"],
    ["Python", { "requirements.txt": "requests\n" }, "python"],
    ["Go", { "go.mod": "module x\n\ngo 1.24\n" }, "go"],
    ["Ruby on Rails", { Gemfile: "source 'https://rubygems.org'\ngem 'rails'\n" }, "ruby"],
    ["Ruby", { Gemfile: "gem 'sinatra'\n" }, "ruby"],
    ["PHP", { "composer.json": "{}" }, "php"],
    ["Static site", { "index.html": "<h1>hi</h1>" }, "static"],
    ["Rust", { "Cargo.toml": "[package]\n" }, "other"],
  ])("tells %s", (name, files, framework) => {
    expect(detect(repo(files), ".")).toMatchObject({ framework, frameworkName: name, installCommand: null, buildCommand: null, startCommand: null, hasDockerfile: false });
  });

  it("answers `other` when nothing says how to build it", () => {
    const d = detect(repo({ "README.md": "# hi" }), ".");
    expect(d).toMatchObject({ framework: "other", isApp: false });
    expect(d.notes.join(" ")).toMatch(/Nothing here says how to build/);
  });

  it("looks at the folder it is asked about, not the top", () => {
    const files = repo({ "package.json": pkg({ private: true }), "apps/web/package.json": pkg({ dependencies: { next: "16" } }), "apps/web/Dockerfile": "FROM x\nEXPOSE 3001" });
    expect(detect(files, ".").framework).toBe("node");
    expect(detect(files, "apps/web")).toMatchObject({ framework: "docker", port: 3001 });
  });

  it("warns that a folder using workspace packages cannot be built alone", () => {
    const d = detect(repo({ "apps/api/package.json": pkg({ dependencies: { express: "5", "@acme/db": "workspace:*" }, scripts: { start: "node a.js" } }) }), "apps/api");
    expect(d.notes.join(" ")).toMatch(/workspace/);
  });
});

describe("a monorepo", () => {
  const files = {
    "package.json": pkg({ private: true, workspaces: ["apps/*", "packages/*"] }),
    "pnpm-lock.yaml": "",
    "apps/web/package.json": pkg({ dependencies: { next: "16" } }),
    "apps/admin/package.json": pkg({ devDependencies: { vite: "7" } }),
    "apps/api/package.json": pkg({ dependencies: { fastify: "5" }, scripts: { start: "node s.js" } }),
    "apps/worker/Dockerfile": "FROM node\nEXPOSE 9000",
    "services/py/requirements.txt": "fastapi\n",
    "packages/ui/package.json": pkg({ name: "ui", main: "index.js" }),
    "docs/index.html": "<html>",
    "marketing/index.html": "<html>",
    "node_modules/leftover/package.json": "{}",
    "a/b/c/d/package.json": "{}",
    ".github/app/package.json": "{}",
  };

  it("offers the folders with something to build, shallowest first, and not the leftovers", () => {
    // docs/ holds a page, not a site; node_modules, dot folders and anything deeper than three folders are left out.
    expect(candidateDirectories(Object.keys(files))).toEqual(["marketing", "apps/admin", "apps/api", "apps/web", "apps/worker", "packages/ui", "services/py"]);
  });

  it("reads the files of each folder it will look at, and only those that exist", () => {
    expect(filesToRead(Object.keys(files), "apps/web")).toEqual(["apps/web/package.json"]);
    expect(filesToRead(Object.keys(files), ".")).toEqual(["package.json"]);
    expect(filesToRead(Object.keys(files), "apps/worker")).toEqual(["apps/worker/Dockerfile"]);
    expect(filesToRead(Object.keys(files), "services/py")).toEqual(["services/py/requirements.txt"]);
  });

  it("detects each folder on its own, and leaves libraries out of what it calls apps", () => {
    const r = repo(files);
    const byDir = Object.fromEntries(candidateDirectories(r.paths).map((d) => [d, detect(r, d)]));
    expect(byDir["apps/web"]).toMatchObject({ framework: "nextjs", isApp: true });
    expect(byDir["apps/admin"]).toMatchObject({ framework: "vite", isApp: true });
    expect(byDir["apps/api"]).toMatchObject({ framework: "node", frameworkName: "Node.js (Fastify)", isApp: true });
    expect(byDir["apps/worker"]).toMatchObject({ framework: "docker", port: 9000 });
    expect(byDir["services/py"]).toMatchObject({ framework: "python", frameworkName: "Python (FastAPI)" });
    expect(byDir["packages/ui"]!.isApp).toBe(false);
    expect(byDir["marketing"]).toMatchObject({ framework: "static", isApp: true });
  });

  it("caps the list", () => {
    const many = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`apps/a${String(i).padStart(2, "0")}/package.json`, "{}"]));
    expect(candidateDirectories(Object.keys(many))).toHaveLength(MAX_ROOT_DIRECTORIES);
  });
});
