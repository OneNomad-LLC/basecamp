import { describe, expect, it } from "vitest";
import { projectFilter, withProjectFilter } from "./project-filter.ts";

describe("project filter", () => {
  it("reads one project or all", () => {
    expect(projectFilter(new URLSearchParams("project=web"))).toBe("web");
    expect(projectFilter(new URLSearchParams(""))).toBeNull();
    expect(projectFilter(new URLSearchParams("project="))).toBeNull();
  });
  it("sets and clears it, keeping other parameters", () => {
    expect(withProjectFilter("/domains", new URLSearchParams("q=x"), "web")).toBe("/domains?q=x&project=web");
    expect(withProjectFilter("/domains", new URLSearchParams("project=web&q=x"), null)).toBe("/domains?q=x");
    expect(withProjectFilter("/domains", new URLSearchParams("project=web"), null)).toBe("/domains");
  });
});
