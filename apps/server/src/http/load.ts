import { readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Deps } from "./deps.ts";
import type { Registrar } from "./handle.ts";

const isSource = (name: string) => name.endsWith(".ts") && !name.endsWith(".d.ts") && !name.endsWith(".test.ts");

/** Imports every source file directly in `dir`; each default export is called with the registrar. */
export async function loadApiFiles(dir: string, handle: Registrar): Promise<string[]> {
  const files = readdirSync(dir).filter(isSource).sort();
  for (const file of files) {
    const mod = (await import(pathToFileURL(join(dir, file)).href)) as { default?: unknown };
    if (typeof mod.default !== "function") {
      throw new Error(`${join(dir, file)} must \`export default\` a function that receives the route registrar.`);
    }
    await (mod.default as (h: Registrar) => unknown)(handle);
  }
  return files;
}

/**
 * Imports every `*.job.ts` under `dir`, at any depth, and calls each default export with the server deps.
 * That function registers the job handler(s) with `registerHandler`, closing over what it needs from `deps`.
 */
export async function loadJobFiles(dir: string, deps: Deps): Promise<string[]> {
  const found: string[] = [];
  const walk = (d: string) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(d, entry.name));
      else if (entry.name.endsWith(".job.ts")) found.push(join(d, entry.name));
    }
  };
  walk(dir);
  found.sort();
  for (const file of found) {
    const mod = (await import(pathToFileURL(file).href)) as { default?: unknown };
    if (typeof mod.default !== "function") {
      throw new Error(`${file} must \`export default\` a function that receives the server deps and registers its job handler.`);
    }
    await (mod.default as (d: Deps) => unknown)(deps);
  }
  return found;
}
