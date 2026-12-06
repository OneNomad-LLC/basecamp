import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// docs/README.md is the index: every link in it resolves, and it lists every guide and every generated reference.

const docs = resolve(dirname(fileURLToPath(import.meta.url)), "../../../docs");
const index = readFileSync(join(docs, "README.md"), "utf8");
const links = [...index.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)].map((m) => m[1]!).filter((l) => !/^[a-z]+:/.test(l));

describe("docs/README.md", () => {
  it("links only to files and folders that exist", () => {
    expect(links.length).toBeGreaterThan(30);
    expect(links.filter((l) => !existsSync(resolve(docs, l)))).toEqual([]);
  });

  it("lists every guide and every reference", () => {
    const listed = new Set(links.map((l) => resolve(docs, l)));
    const expected = [
      ...readdirSync(join(docs, "guides")).filter((f) => f.endsWith(".md")).map((f) => join(docs, "guides", f)),
      ...readdirSync(join(docs, "agents")).filter((f) => f.endsWith(".md")).map((f) => join(docs, "agents", f)),
      ...["api/reference.md", "api/errors.md", "mcp/reference.md", "cli/reference.md"].map((f) => join(docs, f)),
    ];
    expect(expected.filter((f) => !listed.has(resolve(f)))).toEqual([]);
  });
});
