import { describe, expect, it } from "vitest";
import { repoPath } from "./source.ts";

describe("repoPath", () => {
  it("accepts a repository name and refuses a dot or dot-dot segment", () => {
    expect(repoPath("acme/site.v2")).toBe("/repos/acme/site.v2");
    for (const bad of ["acme/..", "../site", ".//x", "./x", "acme/.", "a/b/c"]) expect(() => repoPath(bad), bad).toThrow("Not a repository name");
  });
});
