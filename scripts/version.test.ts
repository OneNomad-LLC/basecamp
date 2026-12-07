import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { manifestPaths, setVersion } from "./version.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
const manifests = () => manifestPaths(root).map((path) => ({ path, ...read(path) }) as { path: string; name: string; version: string; private?: boolean; license?: string });

// The release's licence rules (docs/release.md, LICENSING.md): the libraries and the CLI are MIT and published; the server and dashboard are AGPL and stay private.
const published = ["@onenomad/schema", "@onenomad/sdk", "@onenomad/flags", "@onenomad/insights", "@onenomad/cli", "@onenomad/mcp"];
const inApps = ["@onenomad/flags", "@onenomad/insights"];
const agpl = ["@onenomad/server", "@onenomad/dashboard"];

describe("one version everywhere", () => {
  it("covers the root and every package and app, and they all say the same version", () => {
    const all = manifests();
    expect(all.map((m) => m.name).sort()).toEqual(["nomad-deploy", ...published, ...agpl].sort());
    expect(new Set(all.map((m) => m.version)).size, all.map((m) => `${m.name}@${m.version}`).join(", ")).toBe(1);
  });

  it("has a CHANGELOG section for that version, which the release workflow puts on the GitHub release", () => {
    const { version } = manifests()[0]!;
    const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8");
    expect(changelog).toMatch(new RegExp(`^## ${version.replaceAll(".", "\\.")}$`, "m"));
  });

  it("has no folder under packages/ or apps/ without a package.json (a package the script would miss)", () => {
    for (const group of ["packages", "apps"]) {
      for (const d of readdirSync(join(root, group), { withFileTypes: true })) {
        if (d.isDirectory()) expect(() => read(join(root, group, d.name, "package.json")), `${group}/${d.name}`).not.toThrow();
      }
    }
  });
});

describe("what is published and under which licence", () => {
  it("publishes the six MIT packages, publicly, with a repository, and keeps the server, the dashboard and the root private", () => {
    for (const m of manifests()) {
      if (published.includes(m.name)) {
        expect(m.private, m.name).toBeUndefined();
        expect(m.license, m.name).toBe("MIT");
        const full = read(m.path);
        expect(full["publishConfig"], m.name).toMatchObject({ access: "public" });
        expect(full["repository"], m.name).toMatchObject({ type: "git", url: expect.stringContaining("github.com/OneNomad-LLC/basecamp") });
        // The flags SDK and the insights package go into people's apps, which often run Node 20 or 22; the CLI and its libraries need 24.
        expect(full["engines"], m.name).toEqual({ node: inApps.includes(m.name) ? ">=20" : ">=24" });
      } else {
        expect(m.private, m.name).toBe(true);
      }
    }
  });

  it("gives every package its licence file, with the text that matches its licence field", () => {
    for (const m of manifests().filter((x) => x.name !== "nomad-deploy")) {
      const text = readFileSync(join(m.path, "..", "LICENSE"), "utf8");
      if (agpl.includes(m.name)) {
        expect(m.license, m.name).toBe("AGPL-3.0-only");
        expect(text, m.name).toMatch(/^\s*GNU AFFERO GENERAL PUBLIC LICENSE/);
      } else {
        expect(text, m.name).toMatch(/^MIT License/);
      }
    }
  });

  it("explains the split in LICENSING.md and keeps the AGPL text as the root LICENSE", () => {
    expect(readFileSync(join(root, "LICENSE"), "utf8")).toMatch(/^\s*GNU AFFERO GENERAL PUBLIC LICENSE/);
    const split = readFileSync(join(root, "LICENSING.md"), "utf8");
    for (const name of [...published, ...agpl]) expect(split, name).toContain(name);
  });
});

describe("scripts/version.ts", () => {
  let copy = "";
  afterEach(() => rmSync(copy, { recursive: true, force: true }));

  it("sets one version in every manifest and changes nothing else", () => {
    copy = mkdtempSync(join(tmpdir(), "version-"));
    for (const p of manifestPaths(root)) {
      const rel = p.slice(root.length);
      mkdirSync(dirname(join(copy, rel)), { recursive: true });
      cpSync(p, join(copy, rel));
    }
    const before = manifestPaths(copy).map((p) => readFileSync(p, "utf8"));
    const touched = setVersion(copy, "9.8.7-rc1");
    expect(touched).toHaveLength(before.length);
    manifestPaths(copy).forEach((p, i) => {
      expect(readFileSync(p, "utf8")).toBe(before[i]!.replace(/("version":\s*")[^"]*"/, (_m, head: string) => `${head}9.8.7-rc1"`));
    });
  });

  it("refuses what is not a version", () => {
    copy = mkdtempSync(join(tmpdir(), "version-"));
    for (const bad of ["", "1.2", "v1.2.3", "1.2.3.4", "latest", "1.2.3 ; rm -rf"]) expect(() => setVersion(copy, bad), bad).toThrow("is not a version");
  });
});
