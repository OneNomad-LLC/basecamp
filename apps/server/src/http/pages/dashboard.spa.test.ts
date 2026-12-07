import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { spaPaths } from "./dashboard.ts";

// A screen the dashboard's router shows must also be an address the server answers with index.html, or a refresh (or a link someone kept) on it is a 404.
const main = readFileSync(fileURLToPath(new URL("../../../../dashboard/src/main.tsx", import.meta.url)), "utf8");

/** What the router's `Screen` matches: `path === "/x"` and `match("/x/:y", path)`, with `APP` spelt out, as an example address each (a `:name` becomes `name`). */
function routerPaths(): string[] {
  const app = /const APP = "([^"]+)"/.exec(main)![1]!;
  const found = new Set<string>();
  for (const m of main.matchAll(/path === "(\/[^"]*)"/g)) found.add(m[1]!);
  for (const m of main.matchAll(/match\("(\/[^"]+)", path\)/g)) found.add(m[1]!);
  for (const m of main.matchAll(/match\(`\$\{APP\}([^`]*)`, path\)/g)) found.add(app + m[1]!);
  found.add(app);
  return [...found].map((p) => p.replace(/:([a-z]+)/gi, "$1"));
}

const served = (path: string): boolean => spaPaths.some((p) => (p.endsWith("/*") ? path.startsWith(p.slice(0, -1)) : p === path));

describe("the dashboard's addresses", () => {
  it("are all answered by the server, so a refresh on any screen loads it", () => {
    const paths = routerPaths();
    expect(paths.length).toBeGreaterThan(30); // the scan found the router
    expect(paths).toContain("/analytics");
    // "/" and "/login" are the server's own routes.
    const missing = paths.filter((p) => p !== "/" && p !== "/login" && !served(p));
    expect(missing).toEqual([]);
  });
});
