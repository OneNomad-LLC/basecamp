import { describe, expect, it } from "vitest";
import { dockerignore } from "./dockerignore.ts";

describe("dockerignore", () => {
  it("B6: a pattern with many ** segments on a deep path answers at once", () => {
    const ignored = dockerignore(`${"**/a".repeat(25)}/b\n${"**/**/".repeat(30)}x\n`);
    const deep = `${Array.from({ length: 60 }, () => "a").join("/")}/c`;
    const started = Date.now();
    expect(ignored(deep)).toBe(false);
    expect(ignored(`${deep}/b`)).toBe(false);
    expect(Date.now() - started).toBeLessThan(250);
  });

  it("anchors patterns at the build root, as Docker does", () => {
    const ignored = dockerignore("*.md\nsecret.txt\n/build\n");
    expect(ignored("README.md")).toBe(true);
    expect(ignored("docs/README.md")).toBe(false);
    expect(ignored("secret.txt")).toBe(true);
    expect(ignored("src/secret.txt")).toBe(false);
    expect(ignored("build/out.js")).toBe(true);
    expect(ignored("src/build/out.js")).toBe(false);
  });

  it("** crosses directories, and a match on a directory covers what is under it", () => {
    const ignored = dockerignore("**/node_modules\n**/*.log\nlogs/\n");
    expect(ignored("node_modules")).toBe(true);
    expect(ignored("a/b/node_modules/x/y.js")).toBe(true);
    expect(ignored("a/b/debug.log")).toBe(true);
    expect(ignored("debug.log")).toBe(true);
    expect(ignored("logs/today.txt")).toBe(true);
    expect(ignored("src/index.js")).toBe(false);
  });

  it("a later ! rule brings a path back; the last matching rule wins", () => {
    const ignored = dockerignore("*\n!src\n!package.json\nsrc/generated\n");
    expect(ignored("node_modules/x.js")).toBe(true);
    expect(ignored("src")).toBe(false);
    expect(ignored("src/app.js")).toBe(false);
    expect(ignored("package.json")).toBe(false);
    expect(ignored("src/generated/a.js")).toBe(true);
    expect(ignored("notes.txt")).toBe(true);
  });

  it("ignores comments, blank lines, windows line endings and padding; matches case-sensitively", () => {
    const ignored = dockerignore("# comment\r\n\r\n  .env  \r\nREADME.md\r\n");
    expect(ignored(".env")).toBe(true);
    expect(ignored("README.md")).toBe(true);
    expect(ignored("readme.md")).toBe(false);
    expect(ignored("# comment")).toBe(false);
  });

  it("never throws on a path it cannot match", () => {
    const ignored = dockerignore("a\n");
    expect(ignored("")).toBe(false);
    expect(ignored("../a")).toBe(false);
  });
});
