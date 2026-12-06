import { describe, expect, it } from "vitest";
import { createAppInputSchema, updateAppInputSchema, appLimits, defaultPreviewBranches, previewBranchAllowed, rootDirectoryProblem } from "@onenomad/schema/entities/app";
import { createProjectInputSchema } from "@onenomad/schema/entities/project";

// C17: what the API accepts for an app is what the server can honour.

const create = (over: Record<string, unknown>) => createAppInputSchema.safeParse({ name: "web", ...over });
const update = (over: Record<string, unknown>) => updateAppInputSchema.safeParse(over);
const messages = (r: { success: boolean; error?: { issues: { message: string }[] } }) => (r.success ? [] : r.error!.issues.map((i) => i.message));

describe("root directory", () => {
  it.each([".", "apps/web", "./apps/web", "a b/c", "src"])("accepts %s", (dir) => {
    expect(create({ buildSettings: { rootDirectory: dir } }).success).toBe(true);
    expect(rootDirectoryProblem(dir)).toBeNull();
  });

  it.each([
    ["..", ".."], ["../x", ".."], ["a/../b", ".."], ["a/..", ".."], ["/abs", "relative"], ["C:\\x", "relative"], ["C:/x", "relative"], ["a\\b", "backslash"], ["", "empty"], ["a\0b", "control"], ["x".repeat(300), "at most"],
  ])("refuses %j with a reason that says why", (dir, word) => {
    const r = create({ buildSettings: { rootDirectory: dir } });
    expect(r.success).toBe(false);
    expect(rootDirectoryProblem(dir)).toMatch(new RegExp(word, "i"));
    expect(update({ buildSettings: { rootDirectory: dir } }).success).toBe(false);
  });
});

describe("limits", () => {
  it("bounds the memory and the CPU", () => {
    expect(create({ memoryLimitMb: appLimits.memoryLimitMb.min }).success).toBe(true);
    expect(create({ memoryLimitMb: appLimits.memoryLimitMb.min - 1 }).success).toBe(false);
    expect(create({ memoryLimitMb: appLimits.memoryLimitMb.max }).success).toBe(true);
    expect(create({ memoryLimitMb: appLimits.memoryLimitMb.max + 1 }).success).toBe(false);
    expect(create({ memoryLimitMb: 512.5 }).success).toBe(false);
    expect(create({ cpuLimit: appLimits.cpuLimit.min }).success).toBe(true);
    expect(create({ cpuLimit: appLimits.cpuLimit.min / 2 }).success).toBe(false);
    expect(create({ cpuLimit: appLimits.cpuLimit.max + 1 }).success).toBe(false);
    expect(update({ memoryLimitMb: 99_999_999_999 }).success).toBe(false);
    expect(create({ port: 0 }).success).toBe(false);
    expect(create({ port: 65536 }).success).toBe(false);
  });

  it("limits the health path in length and form: it starts with / and holds no space or control character", () => {
    expect(create({ healthCheckPath: "/" }).success).toBe(true);
    expect(create({ healthCheckPath: "/health?ready=1" }).success).toBe(true);
    for (const bad of ["health", "", "/a b", "/a\nb", "/a\0b", `/${"x".repeat(appLimits.healthCheckPathMaxLength)}`]) {
      expect(create({ healthCheckPath: bad }).success, JSON.stringify(bad.slice(0, 20))).toBe(false);
      expect(update({ healthCheckPath: bad }).success).toBe(false);
    }
  });

  it("limits the length of each command and refuses a NUL byte", () => {
    const long = "x".repeat(appLimits.commandMaxLength + 1);
    for (const key of ["installCommand", "buildCommand", "startCommand"]) {
      expect(create({ buildSettings: { [key]: "npm run build" } }).success).toBe(true);
      expect(create({ buildSettings: { [key]: long } }).success, key).toBe(false);
      expect(create({ buildSettings: { [key]: "a\0b" } }).success, key).toBe(false);
      expect(update({ buildSettings: { [key]: long } }).success, key).toBe(false);
    }
  });
});

describe("names", () => {
  it("are trimmed, and cannot be only spaces", () => {
    expect(create({ name: "  web  " }).data?.name).toBe("web");
    expect(update({ name: "\tapi " }).data?.name).toBe("api");
    expect(create({ name: "   " }).success).toBe(false);
    expect(createProjectInputSchema.parse({ name: " Shop " }).name).toBe("Shop");
  });
});

describe("source", () => {
  it("is upload: a github source is refused here, with a message that points to the import command", () => {
    expect(create({}).data?.source).toEqual({ type: "upload" });
    expect(create({ source: { type: "upload" } }).success).toBe(true);
    const r = create({ source: { type: "github", repo: "acme/web", repositoryId: 1, installationId: 2 } });
    expect(r.success).toBe(false);
    expect(messages(r).join(" ")).toMatch(/apps import/);
    expect(messages(r).join(" ")).toContain("camp deploy");
  });
});

describe("preview branches", () => {
  const on = (...patterns: string[]) => ({ enabled: true, patterns });
  it("no patterns means every branch; off means none", () => {
    expect(previewBranchAllowed(defaultPreviewBranches, "feature/x")).toBe(true);
    expect(previewBranchAllowed({ enabled: false, patterns: [] }, "feature/x")).toBe(false);
  });
  it("a pattern is a glob: * matches any characters, including /, and the whole name must match", () => {
    expect(previewBranchAllowed(on("feature/*"), "feature/a/b")).toBe(true);
    expect(previewBranchAllowed(on("feature/*"), "bugfix/a")).toBe(false);
    expect(previewBranchAllowed(on("dev"), "dev")).toBe(true);
    expect(previewBranchAllowed(on("dev"), "dev2")).toBe(false);
    expect(previewBranchAllowed(on("*-preview"), "x-preview")).toBe(true);
    expect(previewBranchAllowed(on("v1.*"), "v1x2")).toBe(false); // the dot is a dot
    expect(previewBranchAllowed(on("a*b*c"), "a-b-x-c")).toBe(true);
    expect(previewBranchAllowed(on("a*b*c"), "a-c-b")).toBe(false);
    expect(previewBranchAllowed(on("**"), "")).toBe(true);
    expect(previewBranchAllowed(on("[x]"), "[x]")).toBe(true); // brackets are themselves
  });
  it("answers at once for a pattern that would make a regular expression backtrack", () => {
    const started = performance.now();
    expect(previewBranchAllowed(on(`${"*a".repeat(120)}*b`), "a".repeat(250))).toBe(false);
    expect(performance.now() - started).toBeLessThan(100);
  });
  it("a ! pattern leaves branches out; only exclusions mean every other branch", () => {
    expect(previewBranchAllowed(on("*", "!dependabot/*"), "dependabot/npm/x")).toBe(false);
    expect(previewBranchAllowed(on("*", "!dependabot/*"), "feature/x")).toBe(true);
    expect(previewBranchAllowed(on("!dependabot/*"), "feature/x")).toBe(true);
    expect(previewBranchAllowed(on("feature/*", "!feature/wip-*"), "feature/wip-1")).toBe(false);
  });
  it("is part of an app update, with each field optional, and the production branch is a valid branch name", () => {
    expect(update({ previewBranches: { enabled: false } }).success).toBe(true);
    expect(update({ previewBranches: { patterns: ["a", "!b"] } }).success).toBe(true);
    expect(update({ previewBranches: { patterns: [""] } }).success).toBe(false);
    expect(update({ productionBranch: "release/1" }).success).toBe(true);
    expect(update({ productionBranch: "a b" }).success).toBe(false);
  });
});
