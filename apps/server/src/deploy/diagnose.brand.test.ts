import { describe, expect, it, vi } from "vitest";

// A renamed product changes brand.ts alone: with another CLI name, no result may still say "nd".
vi.mock("@nomad-deploy/schema/brand", () => ({ brand: { cliCommand: "zzcli" }, redeployCommand: "zzcli deploy --prod" })); // brand.ts exports both, so a rename changes that file alone

const { diagnose } = await import("./diagnose.ts");

describe("brand", () => {
  it("every command uses the brand's CLI name", () => {
    const facts = {
      step: "health check" as const,
      deploymentId: "dep_new",
      appSlug: "web",
      port: 3000,
      memoryLimitMb: 512,
      liveDeploymentId: "dep_old",
    };
    const cases = [
      { container: { exited: false, exitCode: null, oomKilled: false }, check: { port: 3000, path: "/", saw: "refused" as const }, lastLines: ["Listening on port 8080"] },
      { container: { exited: true, exitCode: 137, oomKilled: true }, lastLines: [] },
      { container: { exited: true, exitCode: 1, oomKilled: false }, lastLines: ["boom"] },
      { cancelled: true, lastLines: [] },
      { lastLines: ["???"] },
    ];
    for (const c of cases) {
      const d = diagnose({ ...facts, ...c });
      const text = JSON.stringify(d);
      expect(text).toContain("zzcli");
      expect(text).not.toMatch(/\bnd\b/);
    }
  });
});
