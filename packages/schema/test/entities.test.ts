import { describe, expect, it } from "vitest";
import { newId } from "@nomad-deploy/schema/ids";
import { actorSchema } from "@nomad-deploy/schema/entities/actor";
import { appSchema, createAppInputSchema, updateAppInputSchema } from "@nomad-deploy/schema/entities/app";
import { auditEventSchema } from "@nomad-deploy/schema/entities/audit-event";
import { deploymentSchema, deploymentStatuses, deploymentStepNames } from "@nomad-deploy/schema/entities/deployment";
import { environmentSchema } from "@nomad-deploy/schema/entities/environment";
import { organisationSchema } from "@nomad-deploy/schema/entities/organisation";
import { projectMemberSchema, setProjectMemberRoleInputSchema } from "@nomad-deploy/schema/entities/project-member";
import { projectRoles } from "@nomad-deploy/schema/entities/project-role";
import { createProjectInputSchema, projectSchema } from "@nomad-deploy/schema/entities/project";
import { serverSchema } from "@nomad-deploy/schema/entities/server";
import {
  createTokenInputSchema,
  defaultTokenScopes,
  elevatedTokenScopes,
  tokenCreatedSchema,
  tokenSchema,
} from "@nomad-deploy/schema/entities/token";
import { userSchema } from "@nomad-deploy/schema/entities/user";

const org = newId("org");
const usr = newId("usr");
const prj = newId("prj");
const now = "2026-12-03T10:00:00.000Z";

const app = {
  id: newId("app"),
  organisationId: org,
  projectId: prj,
  serverId: newId("srv"),
  name: "web",
  slug: "web",
  source: { type: "upload" },
  buildSettings: {},
  port: 3000,
  healthCheckPath: "/",
  cpuLimit: 1,
  memoryLimitMb: 512,
  rollbackVersionsKept: 10,
  url: null,
  createdAt: now,
};
const token = {
  id: newId("tok"),
  organisationId: org,
  userId: usr,
  name: "agent",
  scopes: ["deploy"],
  projectIds: null,
  createdFrom: "api",
  createdAt: now,
  lastUsedAt: null,
  expiresAt: null,
  revokedAt: null,
};
const deployment = {
  id: newId("dep"),
  organisationId: org,
  appId: app.id,
  environmentId: newId("env"),
  environmentKind: "production",
  ref: "abc123",
  image: null,
  status: "queued",
  url: null,
  rolledBackFrom: null,
  steps: [{ name: "build", status: "pending", startedAt: null, finishedAt: null }],
  failure: null,
  createdBy: { type: "token", tokenId: token.id, userId: usr, label: null },
  createdAt: now,
  startedAt: null,
  finishedAt: null,
};

describe("entity schemas validate fixtures", () => {
  it("accepts a valid record of each entity", () => {
    organisationSchema.parse({ id: org, name: "Acme", createdAt: now });
    serverSchema.parse({ id: newId("srv"), organisationId: org, address: "203.0.113.5", wildcardDomain: null, status: "online", createdAt: now });
    userSchema.parse({ id: usr, organisationId: org, email: "a@example.com", isOwner: true, twoFactorEnabled: false, createdAt: now });
    projectMemberSchema.parse({ organisationId: org, projectId: prj, userId: usr, role: "admin", createdAt: now });
    projectSchema.parse({ id: prj, organisationId: org, name: "Shop", slug: "shop", createdAt: now });
    appSchema.parse(app);
    environmentSchema.parse({ id: newId("env"), organisationId: org, appId: app.id, kind: "production", branch: null, createdAt: now });
    deploymentSchema.parse(deployment);
    tokenSchema.parse(token);
    auditEventSchema.parse({
      id: newId("aud"),
      organisationId: org,
      projectId: null,
      actor: { type: "user", userId: usr, label: "a@example.com" },
      origin: "server",
      action: "token.created",
      target: { type: "token", id: token.id },
      detail: { scopes: ["deploy"] },
      ip: null,
      createdAt: now,
    });
  });

  it("rejects ids with the wrong prefix and non-ISO timestamps", () => {
    expect(() => projectSchema.parse({ id: org, organisationId: org, name: "x", slug: "x", createdAt: now })).toThrow();
    expect(() => organisationSchema.parse({ id: org, name: "x", createdAt: "yesterday" })).toThrow();
  });
});

describe("enums", () => {
  it("lists what the product depends on", () => {
    expect(projectRoles).toEqual(["admin", "developer", "viewer"]);
    expect(deploymentStatuses).toHaveLength(8);
    expect(deploymentStepNames).toEqual(["build", "start_container", "health_check", "switch_traffic"]);
    expect(defaultTokenScopes).toHaveLength(3);
    expect(elevatedTokenScopes).toHaveLength(3);
    expect(setProjectMemberRoleInputSchema.safeParse({ role: "owner" }).success).toBe(false);
  });
});

describe("actor", () => {
  it("is a user or a token carrying its user", () => {
    expect(actorSchema.safeParse({ type: "user", userId: usr, label: "a@example.com" }).success).toBe(true);
    expect(actorSchema.safeParse({ type: "token", tokenId: token.id, userId: usr, label: "ci" }).success).toBe(true);
    expect(actorSchema.safeParse({ type: "token", tokenId: token.id, label: "ci" }).success).toBe(false);
    // a deleted user or token reads as null, not as a missing key
    expect(actorSchema.safeParse({ type: "user", userId: null, label: null }).success).toBe(true);
    expect(actorSchema.safeParse({ type: "token", tokenId: null, userId: null, label: null }).success).toBe(true);
  });
});

describe("app defaults", () => {
  it("fills build settings, port, health path and limits", () => {
    const input = createAppInputSchema.parse({ name: "web" });
    expect(input).toMatchObject({
      source: { type: "upload" },
      buildSettings: { builder: "auto", rootDirectory: ".", buildCommand: null },
      port: 3000,
      healthCheckPath: "/",
      cpuLimit: 1,
      memoryLimitMb: 512,
    });
  });

  it("does not reset fields on update", () => {
    expect(updateAppInputSchema.parse({ port: 8080 })).toEqual({ port: 8080 });
  });
});

describe("token", () => {
  it("defaults to the three default scopes and all projects", () => {
    const input = createTokenInputSchema.parse({ name: "agent" });
    expect(input.scopes).toEqual([...defaultTokenScopes]);
    expect(input.projectIds).toBeNull();
  });

  it("rejects unknown scopes", () => {
    expect(createTokenInputSchema.safeParse({ name: "a", scopes: ["root"] }).success).toBe(false);
  });

  it("strips secret material from the stored shape and returns the secret only on creation", () => {
    const leaky = { ...token, hash: "h", secret: "s" };
    expect(tokenSchema.parse(leaky)).not.toHaveProperty("hash");
    expect(tokenSchema.parse(leaky)).not.toHaveProperty("secret");
    expect(tokenCreatedSchema.parse(leaky).secret).toBe("s");
  });
});

describe("secrets stay out of public entities", () => {
  it("drops password hashes and two-factor secrets", () => {
    const parsed = userSchema.parse({
      id: usr, organisationId: org, email: "a@example.com", isOwner: false, twoFactorEnabled: true, createdAt: now,
      passwordHash: "x", twoFactorSecret: "y",
    });
    expect(Object.keys(parsed)).not.toContain("passwordHash");
    expect(Object.keys(parsed)).not.toContain("twoFactorSecret");
  });
});

describe("project input", () => {
  it("validates slugs", () => {
    expect(createProjectInputSchema.safeParse({ name: "Shop", slug: "Bad Slug" }).success).toBe(false);
    expect(createProjectInputSchema.safeParse({ name: "Shop" }).success).toBe(true);
  });
});
