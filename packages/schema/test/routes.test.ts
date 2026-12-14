import { Validator } from "@seriousme/openapi-schema-validator";
import { describe, expect, it } from "vitest";
import { generateOpenApi } from "@onenomad/schema/openapi";
import { fillPath, toFastifyPath, dryRunPlanSchema } from "@onenomad/schema/routes/define";
import { routeList, routes } from "@onenomad/schema/routes/registry";
import * as audit from "@onenomad/schema/routes/audit";
import * as auth from "@onenomad/schema/routes/auth";
import * as apps from "@onenomad/schema/routes/apps";
import * as account from "@onenomad/schema/routes/account";
import * as invites from "@onenomad/schema/routes/invites";
import * as members from "@onenomad/schema/routes/members";
import * as users from "@onenomad/schema/routes/users";
import * as metrics from "@onenomad/schema/routes/metrics";
import * as analytics from "@onenomad/schema/routes/analytics";
import * as insights from "@onenomad/schema/routes/insights";
import * as drains from "@onenomad/schema/routes/drains";
import * as dns from "@onenomad/schema/routes/dns";
import * as protection from "@onenomad/schema/routes/protection";
import * as firewall from "@onenomad/schema/routes/firewall";
import * as rollouts from "@onenomad/schema/routes/rollouts";
import * as usage from "@onenomad/schema/routes/usage";
import * as backups from "@onenomad/schema/routes/backups";
import * as server from "@onenomad/schema/routes/server";
import * as cron from "@onenomad/schema/routes/cron";
import * as deployments from "@onenomad/schema/routes/deployments";
import * as domains from "@onenomad/schema/routes/domains";
import * as environments from "@onenomad/schema/routes/environments";
import * as flags from "@onenomad/schema/routes/flags";
import * as health from "@onenomad/schema/routes/health";
import * as openapiRoute from "@onenomad/schema/routes/openapi";
import * as logs from "@onenomad/schema/routes/logs";
import * as projects from "@onenomad/schema/routes/projects";
import * as services from "@onenomad/schema/routes/services";
import * as storage from "@onenomad/schema/routes/storage";
import * as buckets from "@onenomad/schema/routes/buckets";
import * as notifications from "@onenomad/schema/routes/notifications";
import * as env from "@onenomad/schema/routes/env";
import * as sharedEnv from "@onenomad/schema/routes/shared-env";
import * as github from "@onenomad/schema/routes/github";
import * as rollback from "@onenomad/schema/routes/rollback";
import * as tokens from "@onenomad/schema/routes/tokens";
import * as uploads from "@onenomad/schema/routes/uploads";
import { newId } from "@onenomad/schema/ids";
import { idSchema } from "@onenomad/schema/entities/common";
import { errorCodes } from "@onenomad/schema/errors";
import { tokenScopes } from "@onenomad/schema/entities/token";

describe("route registry", () => {
  it("gives every route a unique operation id, and the keyed registry matches the list", () => {
    const ids = routeList.map((r) => r.operationId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(Object.keys(routes).sort()).toEqual([...ids].sort());
  });

  it("gives method plus path no duplicates and keeps every path under /v1", () => {
    const keys = routeList.map((r) => `${r.method} ${r.path}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const r of routeList) expect(r.path.startsWith("/v1/")).toBe(true);
  });

  it("makes every non-public route name a scope or say session only (or any valid token, for reads)", () => {
    for (const r of routeList) {
      if (r.access.kind === "public") continue;
      if (r.access.kind === "scope") expect(tokenScopes).toContain(r.access.scope);
      else if (r.access.kind === "authenticated") expect(r.method, r.operationId).toBe("GET");
      else expect(["session", "token"]).toContain(r.access.kind);
    }
  });

  it("makes every state-changing route accept the dry-run flag and define the dry-run response", () => {
    for (const r of routeList) {
      expect(r.stateChanging, r.operationId).toBe(r.method !== "GET");
      if (r.stateChanging) {
        expect(Object.keys(r.query.shape), r.operationId).toContain("dryRun");
        expect(r.dryRunResponse, r.operationId).toBe(dryRunPlanSchema);
        expect(r.query.parse({ dryRun: "true" })).toMatchObject({ dryRun: true });
      } else {
        expect(Object.keys(r.query.shape), r.operationId).not.toContain("dryRun");
        expect(r.dryRunResponse).toBeNull();
      }
    }
  });

  it("lists only real error codes, and missing_scope exactly on scoped routes", () => {
    for (const r of routeList) {
      for (const c of r.errors) expect(errorCodes).toContain(c);
      expect(r.errors.includes("missing_scope"), r.operationId).toBe(r.access.kind === "scope");
      expect(r.errors).toContain("internal");
    }
  });

  it("covers every area the phase needs", () => {
    expect(Object.keys(routes).sort()).toEqual(
      [
        "appsCreate", "appsDelete", "appsGet", "appsImport", "appsList", "appsSync", "appsUpdate", "auditList",
        "authMe", "authSetup", "authSignIn", "authSignInTwoFactor", "authSignOut",
        "cliLoginApprove", "cliLoginLookup", "cliLoginPoll", "cliLoginStart",
        "deploymentsCancel", "deploymentsCreate", "deploymentsGet", "deploymentsList", "deploymentsLogs", "deploymentsLogsStream",
        "healthGet", "openapiGet",
        "projectsCreate", "projectsDelete", "projectsGet", "projectsImport", "projectsList", "projectsUpdate",
        "appsRollback", "appsLogs", "appsLogsStream",
        "envDelete", "envList", "envSet", "envSetMany", "envSharedDelete", "envSharedList", "envSharedSet", "envSharedSetMany",
        "githubBranches", "githubDisconnect", "githubInspect", "githubInstallStart", "githubManifestStart", "githubRepositories", "githubStatus",
        "domainsAdd", "domainsDnsCheck", "domainsDnsRecord", "domainsList", "domainsListAll", "domainsRemove", "domainsUpdate", "domainsVerify",
        "environmentsList", "environmentsRemove",
        "flagsArchive", "flagsCreate", "flagsDefinitions", "flagsEnvironmentUpdate", "flagsEvaluate", "flagsGet", "flagsList", "flagsTokenGet", "flagsTokenRotate", "flagsUnarchive", "flagsUpdate",
        "cronCreate", "cronDelete", "cronList", "cronRun", "cronRuns", "cronSecretGet", "cronSecretRotate", "cronUpdate",
        "servicesAttach", "servicesCreate", "servicesDelete", "servicesDetach", "servicesGet", "servicesList", "servicesPublicAccess", "servicesRestart", "servicesRestore", "servicesUpdate",
        "bucketsAttach", "bucketsCreate", "bucketsDelete", "bucketsDetach", "bucketsGet", "bucketsList", "bucketsObjectsDelete", "bucketsObjectsDownload", "bucketsObjectsList", "bucketsObjectsUpload", "bucketsUpdate",
        "storageList", "storageServicesCreate", "storageServicesGet", "storageServicesUpdate", "storageServicesDelete", "storageServicesAttach", "storageServicesDetach", "storageServicesRestart", "storageServicesPublicAccess", "storageServicesRestore", "storageBucketsCreate", "storageBucketsGet", "storageBucketsUpdate", "storageBucketsDelete", "storageBucketsAttach", "storageBucketsDetach", "storageBucketsObjectsList", "storageBucketsObjectsDownload", "storageBucketsObjectsUpload", "storageBucketsObjectsDelete",
        "backupsDelete", "backupsGet", "backupsList", "backupsRun", "backupsSettingsGet", "backupsSettingsUpdate", "backupsTestTarget", "serverDoctor", "serverUpdateCheck", "serverUpdateGet", "serverUpdateSettings", "serverUpdateStart",
        "notificationsCreate", "notificationsDelete", "notificationsDeliveries", "notificationsList", "notificationsServerCreate", "notificationsServerDelete", "notificationsServerDeliveries", "notificationsServerList", "notificationsServerTest", "notificationsServerUpdate", "notificationsSmtpDelete", "notificationsSmtpGet", "notificationsSettingsGet", "notificationsSettingsUpdate", "notificationsSmtpTest", "notificationsSmtpUpdate", "notificationsTest", "notificationsUpdate",
        "tokensCreate", "tokensList", "tokensRevoke", "tokensRevokeCurrent",
        "invitesAccept", "invitesCreate", "invitesList", "invitesPreview", "invitesRevoke",
        "membersList", "membersRemove", "membersSet", "usersList", "usersRemove", "usersTwoFactorReset",
        "accountPasswordChange", "accountSessionsList", "accountSessionsRevokeOthers", "accountTwoFactorStart", "accountTwoFactorConfirm", "accountTwoFactorDisable", "accountTwoFactorRecoveryCodes",
        "usageApp", "usageHost", "usageProject", "metricsApp", "metricsOverview", "metricsUptime", "insightsApp", "insightsOverview", "insightsSet", "analyticsApp", "analyticsOverview", "analyticsSet",
        "drainsCreate", "drainsDelete", "drainsList", "drainsTest", "drainsUpdate", "dnsConnectionsCreate", "dnsConnectionsDelete", "dnsConnectionsList", "dnsConnectionsTest", "dnsConnectionsUpdate", "dnsZonesList", "dnsRecordsAdd", "dnsRecordsList", "dnsRecordsRemove", "dnsRecordsUpdate", "dnsZoneImport", "dnsZoneExport", "dnsZonesCreate", "dnsZoneCopy", "dnsNameserversGet", "dnsNameserversSet", "protectionGet", "protectionSet",
        "firewallBlocksCreate", "firewallBlocksDelete", "firewallGet", "firewallRulesCreate", "firewallRulesDelete", "firewallRulesReorder", "firewallRulesUpdate", "firewallTraffic", "firewallUpdate",
        "rolloutsAbort", "rolloutsHold", "rolloutsList", "rolloutsPromote", "rolloutsResume", "rolloutsSettingsGet", "rolloutsSettingsUpdate",
        "uploadsCreate",
      ].sort(),
    );
  });

  it("registers every route defined in a routes file", () => {
    const modules: Record<string, unknown>[] = [usage, metrics, insights, analytics, drains, dns, protection, firewall, rollouts, account, invites, members, users, audit, auth, cron, flags, apps, backups, server, deployments, domains, environments, env, sharedEnv, github, health, openapiRoute, logs, projects, services, buckets, storage, notifications, rollback, tokens, uploads];
    let found = 0;
    for (const mod of modules) {
      for (const v of Object.values(mod)) {
        if (v && typeof v === "object" && "operationId" in v) {
          found++;
          expect(routes).toHaveProperty([(v as { operationId: string }).operationId]);
        }
      }
    }
    expect(found).toBe(routeList.length);
  });

  it("marks the log streams as server-sent events and nothing else", () => {
    expect(routeList.filter((r) => r.stream).map((r) => r.operationId).sort()).toEqual(["appsLogsStream", "deploymentsLogsStream"]);
  });
});

describe("one naming scheme", () => {
  const resources = ["health", "openapi", "server", "auth", "cli", "tokens", "projects", "apps", "uploads", "deployments", "env", "github", "domains", "environments", "audit", "cron", "flags", "services", "backups", "buckets", "storage", "notifications", "invites", "members", "users", "account", "usage", "metrics", "insights", "analytics", "drains", "dns", "protection", "firewall", "rollouts"];

  it("names operations <resource><Action> in camelCase, from a resource the path is about", () => {
    for (const r of routeList) {
      const words = r.operationId.match(/[a-z]+|[A-Z][a-z]*/g)!;
      expect(r.operationId, r.operationId).toMatch(/^[a-z]+(?:[A-Z][a-z]+)+$/);
      expect(resources, r.operationId).toContain(words[0]);
      // the resource is a segment of the path (the CLI login is under /auth/cli-login)
      expect(r.path.split("/").some((seg) => seg === words[0] || seg.replace(".json", "") === words[0] || seg.replace("-", "") === words.slice(0, 2).join("").toLowerCase()), r.operationId).toBe(true);
    }
  });

  it("names path parameters after the thing they name: project, app, deployment, token, kind, key (never ...Id)", () => {
    const seen = new Set<string>();
    for (const r of routeList) for (const name of Object.keys(r.params.shape)) seen.add(name);
    expect([...seen].sort()).toEqual(["app", "backup", "block", "bucket", "channel", "connection", "deployment", "domain", "drain", "environment", "flag", "invite", "job", "key", "kind", "project", "record", "rollout", "rule", "service", "token", "user", "zone"]);
    for (const r of routeList) for (const m of r.path.matchAll(/{(w+)}/g)) expect(Object.keys(r.params.shape), r.operationId).toContain(m[1]);
  });

  it("types every id in a response as an id (no plain-string ids)", () => {
    expect(routes.projectsDelete.response.safeParse({ id: "anything", deleted: true }).success).toBe(false);
    expect(routes.projectsDelete.response.safeParse({ id: newId("prj"), deleted: true }).success).toBe(true);
    expect(routes.appsDelete.response.safeParse({ id: newId("prj"), deleted: true }).success).toBe(false);
    const me = routes.authMe.response;
    const user = { id: newId("usr"), organisationId: newId("org"), email: "a@b.co", isOwner: true, twoFactorEnabled: false, createdAt: "2026-12-03T10:00:00.000Z" };
    const organisation = { id: newId("org"), name: "Acme" };
    expect(me.safeParse({ user, organisation, token: { id: "tok_nope", scopes: ["deploy"] } }).success).toBe(false);
    expect(me.safeParse({ user, organisation, token: { id: newId("tok"), scopes: ["deploy"] } }).success).toBe(true);
  });

  it("takes a boolean query as a boolean from callers and as a string from a query string", () => {
    const q = routes.tokensList.query;
    expect(q.parse({ everyone: "true" })).toMatchObject({ everyone: true });
    expect(q.parse({ everyone: "false" })).toMatchObject({ everyone: false });
    expect(q.parse({ everyone: true })).toMatchObject({ everyone: true });
    expect(q.safeParse({ everyone: "maybe" }).success).toBe(false);
    expect(routes.projectsDelete.query.parse({ dryRun: "true" })).toMatchObject({ dryRun: true });
    expect(routes.projectsDelete.query.parse({ dryRun: true })).toMatchObject({ dryRun: true });
  });
});

describe("route shapes", () => {
  it("validates request bodies and applies defaults", () => {
    expect(routes.appsCreate.body.parse({ name: "web" })).toMatchObject({ name: "web", port: 3000 });
    expect(routes.authSetup.body.safeParse({ setupToken: "x", email: "a@b.co", password: "short" }).success).toBe(false);
    // a deploy goes to production unless it names a preview by branch; any other environment field is refused, not ignored into a production deploy
    expect(routes.deploymentsCreate.body.safeParse({ uploadId: newId("upl"), environment: "preview" }).success).toBe(false);
    expect(routes.deploymentsCreate.body.safeParse({ uploadId: newId("upl") }).success).toBe(true);
    expect(routes.deploymentsCreate.body.safeParse({ uploadId: newId("upl"), preview: { branch: "feature/Ã¼nÃ¯.x" } }).success).toBe(true);
    expect(routes.deploymentsCreate.body.safeParse({ uploadId: newId("upl"), preview: { branch: "" } }).success).toBe(false);
    expect(routes.deploymentsCreate.body.safeParse({ uploadId: newId("upl"), preview: { branch: "a\nb" } }).success).toBe(false);
    expect(routes.deploymentsCreate.body.safeParse({ uploadId: newId("upl"), preview: { branch: "x".repeat(256) } }).success).toBe(false);
    expect(routes.deploymentsCreate.body.safeParse({ uploadId: newId("upl"), preview: { branch: "x", extra: 1 } }).success).toBe(false);
    expect(Object.keys(routes.deploymentsCreate.body.shape)).toEqual(["uploadId", "preview", "fromDeploymentId"]);
    // exactly one of them: a new upload, or the source of an earlier deployment
    expect(routes.deploymentsCreate.body.safeParse({ fromDeploymentId: newId("dep") }).success).toBe(true);
    expect(routes.deploymentsCreate.body.safeParse({}).success).toBe(false);
    expect(routes.deploymentsCreate.body.safeParse({ uploadId: newId("upl"), fromDeploymentId: newId("dep") }).success).toBe(false);
    expect(routes.deploymentsCreate.body.safeParse({ uploadId: newId("dep") }).success).toBe(false);
    // an update applies no defaults: what is not sent stays not sent
    expect(routes.appsUpdate.body.parse({ buildSettings: { startCommand: "node x.js" } })).toEqual({ buildSettings: { startCommand: "node x.js" } });
    expect(routes.projectsUpdate.body.safeParse({ slug: "x" }).success).toBe(false);
  });

  it("parses paging and log queries from strings", () => {
    expect(routes.projectsList.query.parse({ limit: "10" })).toEqual({ limit: 10 });
    expect(routes.appsLogs.query.parse({ tail: "5" })).toEqual({ tail: 5 });
    expect(routes.appsLogs.query.parse({})).toEqual({ tail: 200 });
  });

  it("carries the failure diagnosis on a deployment response", () => {
    const dep = {
      id: newId("dep"), organisationId: newId("org"), appId: newId("app"), environmentId: newId("env"), environmentKind: "production",
      ref: "upl", image: null, status: "failed", url: null, rolledBackFrom: null,
      steps: [{ name: "build", status: "failed", startedAt: null, finishedAt: null }],
      failure: { step: "build", reason: "npm ci failed", lastLines: ["error"], nextAction: "Fix package-lock.json" },
      createdBy: { type: "user", userId: newId("usr"), label: null },
      createdAt: "2026-12-03T10:00:00.000Z", startedAt: null, finishedAt: null,
    };
    // A failure stored before kind, command and servingDeploymentId existed reads with their defaults.
    const failure = routes.deploymentsGet.response.parse(dep).failure;
    expect(failure?.nextAction).toBe("Fix package-lock.json");
    expect(failure).toMatchObject({ kind: "unrecognised", command: null, servingDeploymentId: null });
  });

  it("fills and converts paths", () => {
    expect(toFastifyPath("/v1/projects/{project}/apps/{app}")).toBe("/v1/projects/:project/apps/:app");
    expect(fillPath(routes.appsGet.path, { project: "my proj", app: "web" })).toBe("/v1/projects/my%20proj/apps/web");
    expect(() => fillPath(routes.appsGet.path, { project: "p" })).toThrow();
  });
});

describe("generateOpenApi", () => {
  const doc = generateOpenApi("1.2.3");

  it("produces a document that validates as OpenAPI 3.1", async () => {
    const result = await new Validator().validate(JSON.parse(JSON.stringify(doc)));
    expect(result.errors ?? "").toBe("");
    expect(result.valid).toBe(true);
    expect(doc.openapi).toBe("3.1.0");
    expect(doc.info.version).toBe("1.2.3");
  });

  it("has one operation per route with its operation id, scope and dry-run flag", () => {
    const seen = new Map<string, { path: string; op: Record<string, unknown> }>();
    for (const [path, item] of Object.entries(doc.paths ?? {})) {
      for (const [method, op] of Object.entries(item as Record<string, Record<string, unknown>>)) {
        if (["get", "post", "patch", "delete"].includes(method)) seen.set(op.operationId as string, { path, op });
      }
    }
    expect(seen.size).toBe(routeList.length);
    for (const r of routeList) {
      const { path, op } = seen.get(r.operationId)!;
      expect(path).toBe(r.path);
      expect(op["x-required-scope"]).toBe(r.access.kind === "scope" ? r.access.scope : null);
      const names = ((op.parameters ?? []) as { name: string; in: string }[]).filter((p) => p.in === "query").map((p) => p.name);
      expect(names.includes("dryRun"), r.operationId).toBe(r.stateChanging);
      expect((op.responses as Record<string, unknown>)["500"], r.operationId).toBeDefined();
    }
  });

  it("documents streams as text/event-stream with their events, and uploads as multipart with the file field", () => {
    const paths = doc.paths as Record<string, Record<string, { responses: Record<string, { content?: Record<string, unknown> }>; requestBody?: { content: Record<string, { schema: { properties: Record<string, { format: string }> } }> } }>>;
    const stream = paths["/v1/deployments/{deployment}/logs/stream"]!.get!;
    expect(Object.keys(stream.responses["200"]!.content!)).toEqual(["text/event-stream"]);
    expect(JSON.stringify(stream.responses["200"])).toContain("cancelled");
    const upload = paths["/v1/projects/{project}/apps/{app}/uploads"]!.post!;
    expect(upload.requestBody!.content["multipart/form-data"]!.schema.properties.file!.format).toBe("binary");
  });

  it("renders ids as strings with their pattern", () => {
    const json = JSON.stringify(doc);
    expect(json).toContain('"pattern":"^dep_[0-9a-hjkmnp-tv-z]{26}$"');
    const dep = (doc.paths!["/v1/deployments/{deployment}"] as { get: { parameters: { schema: { type: string } }[] } }).get;
    expect(dep.parameters[0]!.schema.type).toBe("string");
  });

  it("describes errors with the ApiError shape", () => {
    const op = (doc.paths!["/v1/projects/{project}"] as { delete: { responses: Record<string, { description: string }> } }).delete;
    expect(op.responses["403"]!.description).toContain("missing_scope");
  });

  it("matches the id pattern to what newId produces", () => {
    const pattern = new RegExp(`^dep_[0-9a-hjkmnp-tv-z]{26}$`);
    for (let i = 0; i < 50; i++) expect(pattern.test(newId("dep"))).toBe(true);
    expect(idSchema("dep").safeParse("dep_bad").success).toBe(false);
  });
});
