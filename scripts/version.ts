// Sets one version in the root package.json and in every workspace package, so a release has one number everywhere.
//   node scripts/version.ts 0.2.0     set it
//   node scripts/version.ts           print the version of each package
// The line is changed in place (not parsed and written back), so the files keep their formatting.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// 0.1.0 or 0.1.0-rc1: the same shape the installer accepts (install.sh version_ok).
export const versionPattern = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

const versionLine = /^(\s*"version":\s*")[^"]*(")/m;

/** The root package.json and the package.json of every folder under packages/ and apps/. */
export function manifestPaths(root: string): string[] {
  const paths = [join(root, "package.json")];
  for (const group of ["packages", "apps"]) {
    for (const entry of readdirSync(join(root, group), { withFileTypes: true })) {
      if (entry.isDirectory()) paths.push(join(root, group, entry.name, "package.json"));
    }
  }
  return paths;
}

export function setVersion(root: string, version: string): string[] {
  if (!versionPattern.test(version)) throw new Error(`"${version}" is not a version: use three numbers, for example 0.2.0`);
  const paths = manifestPaths(root);
  for (const path of paths) {
    const text = readFileSync(path, "utf8");
    if (!versionLine.test(text)) throw new Error(`${path} has no "version" line`);
    writeFileSync(path, text.replace(versionLine, `$1${version}$2`));
  }
  return paths;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const [version] = process.argv.slice(2);
  if (version === undefined) {
    for (const path of manifestPaths(root)) {
      const m = JSON.parse(readFileSync(path, "utf8")) as { name: string; version: string };
      console.log(`${m.version}  ${m.name}`);
    }
  } else {
    try {
      const paths = setVersion(root, version);
      console.log(`Set ${version} in ${paths.length} package.json files.`);
    } catch (e) {
      console.error(e instanceof Error ? e.message : e);
      process.exitCode = 1;
    }
  }
}
