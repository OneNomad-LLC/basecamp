import { afterAll, afterEach, describe, expect, it } from "vitest";
import { brand } from "@nomad-deploy/schema/brand";
import { idPrefixes, newId } from "@nomad-deploy/schema/ids";
import { cleanTempDirs, runCli, sendJson, startFakeServer } from "../src/testing.ts";

// C2, from the CLI's side: a failure whose log tail was withheld (`logsHidden`) is not shown as "no lines".

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

const stamp = "2026-01-01T00:00:00.000Z";
const id = newId(idPrefixes.deployment);
const deployment = (failure: Record<string, unknown>) => ({
  id, organisationId: newId(idPrefixes.organisation), appId: newId(idPrefixes.app), environmentId: newId(idPrefixes.environment), environmentKind: "production", ref: "r", image: null, status: "failed", url: null,
  rolledBackFrom: null, steps: [{ name: "build", status: "failed", startedAt: null, finishedAt: null }], createdBy: { type: "user", userId: newId(idPrefixes.user), label: null },
  createdAt: stamp, startedAt: null, finishedAt: null,
  failure: { step: "build", kind: "compile_error", reason: "The app's code did not build.", nextAction: "Fix it.", command: null, servingDeploymentId: null, ...failure },
});

async function show(failure: Record<string, unknown>) {
  const s = await startFakeServer((_req, res) => sendJson(res, 200, deployment(failure)));
  closers.push(s.close);
  return runCli(["deployments", "get", id], { env: { ND_SERVER: s.url, ND_TOKEN: `${brand.tokenPrefix}logaccesstesttokenxxxxxxxxxx1` } });
}

describe("deployments get on a failure", () => {
  it("shows the tail when the caller may read it", async () => {
    const r = await show({ lastLines: ["error TS2304"], logsHidden: false });
    expect(r.stdout).toContain("| error TS2304");
    expect(r.stdout).not.toContain("hidden");
  });

  it("says plainly that the tail is hidden, not that there were no lines", async () => {
    const r = await show({ lastLines: [], logsHidden: true });
    expect(r.stdout).toContain("last lines: hidden");
    expect(r.stdout).toContain("logs:read");
    expect(r.stdout).not.toContain("last lines: none");
  });

  it("still says there were none when there were none", async () => {
    const r = await show({ lastLines: [], logsHidden: false });
    expect(r.stdout).toContain("last lines: none");
  });
});
