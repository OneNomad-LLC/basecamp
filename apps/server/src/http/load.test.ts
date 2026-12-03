import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadApiFiles, loadJobFiles } from "./load.ts";

describe("loadJobFiles", () => {
  it("imports every *.job.ts at any depth, and nothing else", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nd-jobs-"));
    mkdirSync(join(dir, "deep"));
    const g = globalThis as { __jobs?: string[] };
    g.__jobs = [];
    for (const f of ["a.job.ts", "deep/b.job.ts", "c.ts"]) writeFileSync(join(dir, f), `(globalThis as any).__jobs.push(${JSON.stringify(f)});\nexport {};\n`);
    const found = await loadJobFiles(dir);
    expect(found.length).toBe(2);
    expect([...g.__jobs].sort()).toEqual(["a.job.ts", "deep/b.job.ts"]);
  });
});

describe("loadApiFiles", () => {
  it("skips test and declaration files and calls each default export with the registrar", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nd-api-"));
    writeFileSync(join(dir, "one.ts"), `export default (h: unknown) => { (globalThis as any).__api = h; };\n`);
    writeFileSync(join(dir, "one.test.ts"), `throw new Error("a test file was imported");\n`);
    const registrar = (() => undefined) as never;
    expect(await loadApiFiles(dir, registrar)).toEqual(["one.ts"]);
    expect((globalThis as { __api?: unknown }).__api).toBe(registrar);
  });
});
