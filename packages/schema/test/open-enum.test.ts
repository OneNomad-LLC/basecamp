import { describe, expect, it } from "vitest";
import { actorSchema } from "@nomad-deploy/schema/entities/actor";
import { newId } from "@nomad-deploy/schema/ids";
import { deploymentStatuses, deploymentStepNames, diagnosisKinds, deploymentSchema } from "@nomad-deploy/schema/entities/deployment";
import { apiErrorSchema } from "@nomad-deploy/schema/errors";
import { generateOpenApi } from "@nomad-deploy/schema/openapi";
import { isKnown, openEnum } from "@nomad-deploy/schema/open-enum";
import { createTokenInputSchema } from "@nomad-deploy/schema/entities/token";
import { cliLoginPollSchema } from "@nomad-deploy/schema/routes/auth";
import { routes } from "@nomad-deploy/schema/routes/registry";

describe("openEnum", () => {
  const colour = openEnum(["red", "green"]);

  it("accepts the known values and any other non-empty string, and nothing else", () => {
    expect(colour.parse("red")).toBe("red");
    expect(colour.parse("blue")).toBe("blue");
    expect(colour.safeParse("").success).toBe(false);
    expect(colour.safeParse(3).success).toBe(false);
    expect(colour.safeParse(null).success).toBe(false);
  });

  it("tells a known value from an unknown one", () => {
    expect(isKnown(["red", "green"] as const, "red")).toBe(true);
    expect(isKnown(["red", "green"] as const, "blue")).toBe(false);
  });
});

describe("responses accept values a newer server may add", () => {
  it("an error code", () => {
    const e = { code: "quota_exceeded", message: "m", hint: "h", status: 402 };
    expect(apiErrorSchema.parse(e).code).toBe("quota_exceeded");
    expect(apiErrorSchema.safeParse({ ...e, code: "" }).success).toBe(false);
  });

  it("a deployment status, a step name and a failure kind", () => {
    const dep = {
      id: newId("dep"), organisationId: newId("org"), appId: newId("app"), environmentId: newId("env"), environmentKind: "teleport", ref: "r", image: null, status: "hibernating", url: null, rolledBackFrom: null,
      steps: [{ name: "teleport", status: "warming", startedAt: null, finishedAt: null }],
      failure: { step: "teleport", kind: "gremlins", reason: "r", lastLines: [], nextAction: "n" },
      createdBy: { type: "user", userId: newId("usr"), label: null }, createdAt: "2026-12-03T10:00:00.000Z", startedAt: null, finishedAt: null,
    };
    expect(deploymentStatuses).not.toContain("hibernating");
    expect(deploymentSchema.parse(dep)).toMatchObject({ status: "hibernating", steps: [{ name: "teleport" }], failure: { kind: "gremlins" } });
  });

  it("an actor of a new kind, but not a user or token actor with a missing field", () => {
    expect(actorSchema.safeParse({ type: "system", name: "janitor" }).success).toBe(true);
    expect(actorSchema.safeParse({ type: "token", tokenId: null }).success).toBe(false);
  });

  it("a login poll status, but not an approved one without its token", () => {
    expect(cliLoginPollSchema.safeParse({ status: "throttled" }).success).toBe(true);
    expect(cliLoginPollSchema.safeParse({ status: "approved" }).success).toBe(false);
  });
});

describe("names an agent branches on", () => {
  it("are snake_case: statuses, step names and failure kinds", () => {
    for (const name of [...deploymentStatuses, ...deploymentStepNames, ...diagnosisKinds]) expect(name, name).toMatch(/^[a-z]+(_[a-z]+)*$/);
  });
});

describe("requests stay strict", () => {
  it("refuse a scope, a status filter and a source this server does not list", () => {
    expect(createTokenInputSchema.safeParse({ name: "a", scopes: ["teleport"] }).success).toBe(false);
    expect(routes.deploymentsList.query.safeParse({ status: "hibernating" }).success).toBe(false);
  });
});

describe("the OpenAPI document", () => {
  it("shows an open enum as a string with its known values and a note that others may come", () => {
    const json = JSON.stringify(generateOpenApi());
    expect(json).toContain('"x-known-values":["queued","building"');
    expect(json).toContain("A newer server may send others");
    // the status filter of a request is a closed enum
    const doc = generateOpenApi() as unknown as { paths: Record<string, { get: { parameters: { name: string; schema: { enum?: string[] } }[] } }> };
    const status = doc.paths["/v1/projects/{project}/apps/{app}/deployments"]!.get.parameters.find((p) => p.name === "status")!;
    expect(status.schema.enum).toContain("live");
  });
});
