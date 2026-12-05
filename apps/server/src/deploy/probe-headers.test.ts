import { describe, expect, it } from "vitest";
import { ROLLOUT_COOKIE, rolloutToken, type Route } from "../proxy/caddy.ts";
import { PROBE_HEADER } from "../gate/index.ts";
import { probeHeaders } from "./deploy.job.ts";

const plain: Route = { hostname: "a.test", upstream: "new:3000", deploymentId: "dpl_new" };
const rolling: Route = { ...plain, rollout: { upstream: "old:3000", deploymentId: "dpl_old", percent: 10 } };

describe("the health probe's request headers", () => {
  it("are none for a plain route that is not gated", () => {
    expect(probeHeaders(plain)).toBeUndefined();
  });
  it("carry the gate's pass for a gated route", () => {
    expect(probeHeaders({ ...plain, gate: true }, "tok")).toEqual({ [PROBE_HEADER]: "tok" });
  });
  it("pin the probe to the version being deployed during a rolling release, whatever the split says", () => {
    expect(probeHeaders(rolling)).toEqual({ cookie: `${ROLLOUT_COOKIE}=${rolloutToken("dpl_new")}` });
    expect(probeHeaders({ ...rolling, gate: true }, "tok")).toEqual({ [PROBE_HEADER]: "tok", cookie: `${ROLLOUT_COOKIE}=${rolloutToken("dpl_new")}` });
  });
});
