import { describe, expect, it } from "vitest";
import { deployContextFor } from "./deploy.job.ts";
import { FINAL, IN_PROGRESS, RETIRED, isFinal, isInProgress } from "./statuses.ts";

describe("deployContextFor (B18)", () => {
  const log = { warn: () => undefined, error: () => undefined };
  const deps = { db: {} as never, log, config: { dataDir: "/d", caddyAdminUrl: "http://10.0.0.2:2019", caddyHttpUrl: "http://10.0.0.2", caddyContainer: "my-caddy" } };

  it("gives the job and a rollback the same logger, network and proxy addresses, and lets a test change timings only through deps", () => {
    const ctx = deployContextFor(deps);
    expect(ctx).toMatchObject({ dataDir: "/d", caddyAdminUrl: "http://10.0.0.2:2019", caddyHttpUrl: "http://10.0.0.2", caddyContainer: "my-caddy", log });
    expect(deployContextFor({ ...deps, deployTuning: { graceMs: 5, waitMs: 7 } })).toMatchObject({ graceMs: 5, waitMs: 7, log });
  });

  it("defaults the network and leaves out the proxy probe when no address is given", () => {
    const ctx = deployContextFor({ db: {} as never, config: { dataDir: "/d", caddyAdminUrl: "http://127.0.0.1:2019" } });
    expect(ctx).toMatchObject({ caddyContainer: "nomad-caddy", projectNetworkPool: "10.201.0.0/16" });
    expect(ctx.caddyHttpUrl).toBeNull();
    expect(ctx.log).toBeUndefined();
  });
});

describe("the deployment status sets", () => {
  it("fit together: every status is in progress or final, and nothing is both", () => {
    for (const s of IN_PROGRESS) expect(isFinal(s)).toBe(false);
    for (const s of FINAL) expect(isInProgress(s)).toBe(false);
    for (const s of RETIRED) expect(isFinal(s)).toBe(true);
    expect([...IN_PROGRESS, ...FINAL].sort()).toEqual(["building", "cancelled", "checking", "failed", "live", "queued", "starting", "superseded"]);
  });
});
