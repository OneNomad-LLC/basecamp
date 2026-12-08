import { describe, expect, it } from "vitest";
import { migrationPlan } from "./networks.ts";

describe("migrationPlan", () => {
  const prj = "nomad-prj-prj_1";
  it("connects to the project network and then leaves the shared one", () => {
    expect(migrationPlan(["nomad-apps"], prj, "nomad-apps")).toEqual({ connect: true, leave: true });
    expect(migrationPlan(["nomad-apps", "nomad-svcnet-svc_1"], prj, "nomad-apps")).toEqual({ connect: true, leave: true });
  });
  it("only leaves when it is already on the project network (an interrupted move)", () => {
    expect(migrationPlan(["nomad-apps", prj], prj, "nomad-apps")).toEqual({ connect: false, leave: true });
  });
  it("does nothing for a container that is done, or on neither network", () => {
    expect(migrationPlan([prj], prj, "nomad-apps")).toEqual({ connect: false, leave: false });
    expect(migrationPlan([prj, "nomad-svcnet-svc_1"], prj, "nomad-apps")).toEqual({ connect: false, leave: false });
    expect(migrationPlan(["other"], prj, "nomad-apps")).toEqual({ connect: false, leave: false });
  });
});
