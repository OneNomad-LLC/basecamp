import { describe, expect, it } from "vitest";
import { commandHint, frameworkLabel, frameworkOptions, highlightParts, importEnv, moveIndex, repositoryName, timeSince } from "./new-project.ts";

const NOW = Date.parse("2026-12-03T12:00:00Z");
const before = (ms: number) => new Date(NOW - ms).toISOString();

describe("timeSince", () => {
  it("says how long ago a push was, in the largest whole unit", () => {
    expect(timeSince(before(20_000), NOW)).toBe("Just now");
    expect(timeSince(before(5 * 60_000), NOW)).toBe("5m ago");
    expect(timeSince(before(3 * 3_600_000), NOW)).toBe("3h ago");
    expect(timeSince(before(3 * 86_400_000), NOW)).toBe("3d ago");
    expect(timeSince(before(29 * 86_400_000), NOW)).toBe("29d ago");
    expect(timeSince(before(65 * 86_400_000), NOW)).toBe("2mo ago");
    expect(timeSince(before(800 * 86_400_000), NOW)).toBe("2y ago");
  });
  it("has words for a repository never pushed to", () => expect(timeSince(null, NOW)).toBe("Never pushed"));
});

describe("frameworks", () => {
  it("names every framework the API can detect, and shows an unknown one as sent", () => {
    expect(frameworkLabel("nextjs")).toBe("Next.js");
    expect(frameworkLabel("docker")).toBe("Dockerfile");
    expect(frameworkLabel("deno", "Deno")).toBe("Deno");
    expect(frameworkLabel("deno")).toBe("deno");
    expect(frameworkOptions).toHaveLength(15);
  });
  it("suggests commands for the chosen preset with the repository's package manager", () => {
    expect(commandHint("nextjs", "pnpm", "build")).toBe("pnpm run build");
    expect(commandHint("nextjs", null, "start")).toBe("npm run start");
    expect(commandHint("vite", "yarn", "start")).toBeNull();
    expect(commandHint("docker", "npm", "build")).toBeNull();
    expect(commandHint("python", null, "install")).toBeNull();
  });
});

describe("importEnv", () => {
  it("sends the named rows to production and preview, trimming names and keeping values as typed", () => {
    expect(importEnv([{ id: 1, key: " API_URL ", value: " x ", secret: false }, { id: 2, key: "  ", value: "dropped", secret: true }, { id: 3, key: "KEY", value: "", secret: true }]))
      .toEqual([{ key: "API_URL", value: " x ", secret: false, target: ["production", "preview"] }, { key: "KEY", value: "", secret: true, target: ["production", "preview"] }]);
  });
});

describe("repositoryName", () => {
  it("drops the owner", () => expect(repositoryName("acme/web")).toBe("web"));
});

describe("highlightParts", () => {
  it("flags the first match, whatever its case, and keeps the text as it was", () => {
    expect(highlightParts("Acme/Web-App", "web")).toEqual([{ text: "Acme/", hit: false }, { text: "Web", hit: true }, { text: "-App", hit: false }]);
    expect(highlightParts("acme/web", "acme")).toEqual([{ text: "acme", hit: true }, { text: "/web", hit: false }]);
  });
  it("returns the text whole when nothing matches or nothing was typed", () => {
    expect(highlightParts("acme/web", "zzz")).toEqual([{ text: "acme/web", hit: false }]);
    expect(highlightParts("acme/web", "  ")).toEqual([{ text: "acme/web", hit: false }]);
  });
});

describe("moveIndex", () => {
  it("steps down from nothing to the first, up from nothing to the last, and wraps", () => {
    expect(moveIndex(-1, 3, "ArrowDown")).toBe(0);
    expect(moveIndex(2, 3, "ArrowDown")).toBe(0);
    expect(moveIndex(-1, 3, "ArrowUp")).toBe(2);
    expect(moveIndex(0, 3, "ArrowUp")).toBe(2);
    expect(moveIndex(1, 3, "ArrowUp")).toBe(0);
  });
  it("has nowhere to go in an empty list", () => expect(moveIndex(0, 0, "ArrowDown")).toBe(-1));
});
