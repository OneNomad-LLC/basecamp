import { execFileSync, execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { brand } from "@onenomad/schema/brand";
import { envNames } from "../src/config.ts";

// Proves the published shape works: build, pack the four published packages, install the tarballs into an empty project
// OUTSIDE the repository (so no parent node_modules or workspace link can rescue a broken package) and run the
// installed command with plain node. Opt in with CAMP_PACKAGING_TEST=1: it builds, runs `pnpm pack` and
// `npm install`, and fetches commander, zod and the other registry dependencies, so it needs the network.
const enabled = Boolean(process.env["CAMP_PACKAGING_TEST"]);

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const packages = ["schema", "sdk", "mcp", "cli"] as const;
const quote = (s: string) => `"${s}"`;

describe.skipIf(!enabled)("the packed packages", () => {
  const root = enabled ? mkdtempSync(join(tmpdir(), "nd-packaging-")) : "";
  const tarballs = join(root, "tarballs");
  const consumer = join(root, "consumer");
  const tar = {} as Record<(typeof packages)[number], string>;
  const installedBin = join(consumer, "node_modules", ...brand.npmScope.split("/"), "cli", "bin", "camp.js");
  // A clean environment: no saved logins and no server, whatever the machine running the test has.
  const env = { ...process.env, [envNames.configDir]: join(root, "config"), [envNames.server]: "", [envNames.token]: "" };
  const nd = (...args: string[]) => execFileSync(process.execPath, [installedBin, ...args], { cwd: consumer, env, encoding: "utf8" });
  const commandNames = (help: string) => {
    const section = help.split(/^Commands:\n/m)[1]?.split(/\n\s*\n/)[0] ?? "";
    return [...section.matchAll(/^ {2}(\S+)/gm)].map((m) => m[1]);
  };
  // Run from the tarball's folder with a bare file name: GNU tar reads the "C:" of a Windows path as a host name.
  const tarOut = (file: string, flags: string, ...members: string[]) =>
    execFileSync("tar", [`-${flags}f`, basename(file), ...members], { cwd: dirname(file), encoding: "utf8" });
  const entries = (file: string) => tarOut(file, "tz").split(/\r?\n/).filter(Boolean);
  const packedManifest = (file: string) => JSON.parse(tarOut(file, "xzO", "package/package.json")) as Record<string, unknown>;

  beforeAll(() => {
    mkdirSync(tarballs);
    mkdirSync(consumer);
    execSync("pnpm build", { cwd: repo, stdio: "pipe" });
    for (const p of packages) {
      execSync(`pnpm pack --pack-destination ${quote(tarballs)}`, { cwd: join(repo, "packages", p), stdio: "pipe" });
    }
    for (const f of readdirSync(tarballs)) tar[packages.find((p) => f.includes(`-${p}-`))!] = join(tarballs, f);
    writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module" }));
    // The four tarballs are installed together, so the cli's dependencies on the other two are met by them.
    execSync(`npm install --no-audit --no-fund --loglevel=error ${packages.map((p) => quote(tar[p])).join(" ")}`, { cwd: consumer, stdio: "pipe" });
  }, 600_000);

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("lists only compiled files, the bin file, the licence and the readme", () => {
    for (const p of packages) {
      for (const entry of entries(tar[p])) {
        expect(entry, `${p}: ${entry}`).toMatch(/^package\/(package\.json|LICENSE|README\.md|bin\/camp\.js|agent-guide\.md|dist\/.+\.(js|d\.ts))$/);
        expect(entry).not.toMatch(/\.test\.|\/testing\./);
      }
      expect(entries(tar[p])).toEqual(expect.arrayContaining(["package/LICENSE", "package/README.md", "package/package.json"]));
    }
    expect(entries(tar.cli)).toContain("package/bin/camp.js");
  });

  it("carries the MIT licence text and says so in the manifest", () => {
    for (const p of packages) {
      expect(packedManifest(tar[p])["license"]).toBe("MIT");
      expect(tarOut(tar[p], "xzO", "package/LICENSE")).toMatch(/^MIT License/);
    }
  });

  it("points exports and types at dist and turns workspace ranges into versions", () => {
    for (const p of packages) {
      const m = packedManifest(tar[p]);
      expect(m["exports"]).toEqual({ "./*": { types: "./dist/*.d.ts", default: "./dist/*.js" } });
      for (const range of Object.values((m["dependencies"] ?? {}) as Record<string, string>)) expect(range).not.toMatch(/^workspace:/);
    }
    expect(packedManifest(tar.cli)["bin"]).toEqual({ [brand.cliCommand]: "./bin/camp.js" });
  });

  it("is one version, and the cli depends on exactly the packed version of the three libraries", () => {
    const version = (JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as { version: string }).version;
    for (const p of packages) expect(packedManifest(tar[p])["version"], p).toBe(version);
    const deps = packedManifest(tar.cli)["dependencies"] as Record<string, string>;
    for (const lib of ["schema", "sdk", "mcp"]) expect(deps[`${brand.npmScope}/${lib}`], lib).toBe(version);
  });

  it("prints its version with --version and the agent guide with agent-guide, as the release's users will see them", () => {
    const version = (JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as { version: string }).version;
    expect(nd("--version").trim()).toBe(version);
    const guide = nd("agent-guide");
    expect(guide).toContain("a short guide for AI agents");
    expect(guide.trim()).toBe(readFileSync(join(repo, "packages", "cli", "agent-guide.md"), "utf8").trim());
  });

  it("starts, and reports the version in the installed package's manifest", () => {
    const manifest = join(consumer, "node_modules", ...brand.npmScope.split("/"), "cli", "package.json");
    const json = JSON.parse(nd("version", "--json")) as { cli: string; server: unknown };
    expect(json).toEqual({ cli: (packedManifest(tar.cli)["version"] as string), server: null });
    // Change the version in the installed manifest and look again: it proves the number comes from that file, not from a constant.
    const changed = { ...(JSON.parse(readFileSync(manifest, "utf8")) as object), version: "9.8.7" };
    writeFileSync(manifest, JSON.stringify(changed));
    expect((JSON.parse(nd("version", "--json")) as { cli: string }).cli).toBe("9.8.7");
  });

  it("lists in --help every command the sources have", () => {
    const fromSources = execFileSync(process.execPath, [join(repo, "packages", "cli", "bin", "camp.js"), "--help"], { env, encoding: "utf8" });
    const expected = commandNames(fromSources);
    expect(expected).toEqual(expect.arrayContaining(["login", "version"]));
    const installed = nd("--help");
    expect(installed).toContain(`Usage: ${brand.cliCommand}`);
    expect(commandNames(installed)).toEqual(expected);
  });

  it("runs a subcommand's help", () => {
    expect(nd("login", "--help")).toContain(`Usage: ${brand.cliCommand} login`);
  });
});

// The flags SDK goes into other people's apps, so it is packed and installed on its own: no dependencies, the evaluator inlined.
describe.skipIf(!enabled)("the packed flags SDK", () => {
  const root = enabled ? mkdtempSync(join(tmpdir(), "nd-packaging-flags-")) : "";
  let tarball = "";
  const tarOut = (file: string, flags: string, ...members: string[]) =>
    execFileSync("tar", [`-${flags}f`, basename(file), ...members], { cwd: dirname(file), encoding: "utf8" });

  beforeAll(() => {
    execSync("pnpm --filter @onenomad/schema --filter @onenomad/flags build", { cwd: repo, stdio: "pipe" });
    execSync(`pnpm pack --pack-destination ${quote(root)}`, { cwd: join(repo, "packages", "flags"), stdio: "pipe" });
    tarball = join(root, readdirSync(root).find((f) => f.endsWith(".tgz"))!);
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "app", private: true, type: "module" }));
    execSync(`npm install --no-audit --no-fund --loglevel=error ${quote(tarball)}`, { cwd: root, stdio: "pipe" });
  }, 600_000);

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("has no dependencies, only compiled files, and does not reach for the schema package", () => {
    const m = JSON.parse(tarOut(tarball, "xzO", "package/package.json")) as Record<string, unknown>;
    expect(m["dependencies"] ?? {}).toEqual({});
    expect(m["exports"]).toEqual({ ".": { types: "./dist/index.d.ts", default: "./dist/index.js" } });
    const files = tarOut(tarball, "tz").split(/\r?\n/).filter(Boolean);
    for (const entry of files) expect(entry).toMatch(/^package\/(package\.json|LICENSE|README\.md|dist\/.+\.(js|d\.ts))$/);
    expect(tarOut(tarball, "xzO", "package/dist/index.js")).not.toContain("@onenomad/schema");
  });

  it("imports from a plain install and evaluates a flag from definitions it fetched", () => {
    const script = `
      import { createFlags } from "@onenomad/flags";
      const defs = { version: "1", flags: [{ slug: "beta", type: "boolean", variants: [{ name: "on", value: true }, { name: "off", value: false }],
        enabled: true, offVariant: "off", fallthrough: "on", rules: [], rollout: null }] };
      const flags = createFlags({ url: "http://flags.test/", token: "cfl_x", fetch: async () => new Response(JSON.stringify(defs), { headers: { etag: "1" } }) });
      console.log(JSON.stringify(await flags.get("beta", {}, false)));
      flags.close?.();`;
    writeFileSync(join(root, "check.mjs"), script);
    expect(execFileSync(process.execPath, ["check.mjs"], { cwd: root, encoding: "utf8" }).trim()).toBe("true");
  });
});

// The Speed Insights package goes into other people's apps, so it is packed and installed on its own: no dependencies, the script inlined, React only a peer of the component.
describe.skipIf(!enabled)("the packed insights package", () => {
  const root = enabled ? mkdtempSync(join(tmpdir(), "nd-packaging-insights-")) : "";
  let tarball = "";
  const tarOut = (file: string, flags: string, ...members: string[]) =>
    execFileSync("tar", [`-${flags}f`, basename(file), ...members], { cwd: dirname(file), encoding: "utf8" });

  beforeAll(() => {
    execSync("pnpm --filter @onenomad/schema --filter @onenomad/insights build", { cwd: repo, stdio: "pipe" });
    execSync(`pnpm pack --pack-destination ${quote(root)}`, { cwd: join(repo, "packages", "insights"), stdio: "pipe" });
    tarball = join(root, readdirSync(root).find((f) => f.endsWith(".tgz"))!);
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "app", private: true, type: "module" }));
    execSync(`npm install --no-audit --no-fund --loglevel=error ${quote(tarball)}`, { cwd: root, stdio: "pipe" });
  }, 600_000);

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("has no dependencies, React as an optional peer, only compiled files, and does not reach for the schema package", () => {
    const m = JSON.parse(tarOut(tarball, "xzO", "package/package.json")) as Record<string, unknown>;
    expect(m["dependencies"] ?? {}).toEqual({});
    expect(m["peerDependencies"]).toEqual({ react: ">=18" });
    expect(m["peerDependenciesMeta"]).toEqual({ react: { optional: true } });
    expect(m["exports"]).toEqual({ ".": { types: "./dist/index.d.ts", default: "./dist/index.js" }, "./react": { types: "./dist/react.d.ts", default: "./dist/react.js" } });
    const files = tarOut(tarball, "tz").split(/\r?\n/).filter(Boolean);
    for (const entry of files) expect(entry).toMatch(/^package\/(package\.json|LICENSE|README\.md|dist\/.+\.(js|d\.ts))$/);
    for (const f of ["index.js", "react.js", "collector.js"]) expect(tarOut(tarball, "xzO", `package/dist/${f}`)).not.toContain("@onenomad/schema");
  });

  it("is a few kilobytes, imports from a plain install without React, and carries the script the server serves", () => {
    expect(tarOut(tarball, "xzO", "package/dist/collector.js").length).toBeLessThan(4500);
    const script = `
      import { collectorSource, scriptTag } from "@onenomad/insights";
      console.log(JSON.stringify({ tag: scriptTag(), measures: collectorSource.includes("PerformanceObserver"), cookie: /cookie/i.test(collectorSource) }));`;
    writeFileSync(join(root, "check.mjs"), script);
    expect(JSON.parse(execFileSync(process.execPath, ["check.mjs"], { cwd: root, encoding: "utf8" }))).toEqual({ tag: '<script defer src="/_basecamp/insights/script.js"></script>', measures: true, cookie: false });
  });
});

