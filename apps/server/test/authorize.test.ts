import { describe, expect, it } from "vitest";
import { ApiException } from "@onenomad/schema/errors";
import { projectRoles, type ProjectRole } from "@onenomad/schema/entities/project-role";
import { tokenScopes, type TokenScope } from "@onenomad/schema/entities/token";
import { routeList } from "@onenomad/schema/routes/registry";
import {
  assertCan, authorize, can, decide, denialToError, filterVisibleProjectIds, loadMemberProjectIds, loadMemberRole,
  principalFromSession, principalFromToken, routeRoles, type Principal, type Target,
} from "../src/auth/authorize.ts";
import { seedOrganisation, seedProject, seedUser, withTestDb } from "./db.ts";

const ORG = "org_a";
const OTHER_ORG = "org_b";
const P1 = "prj_1";
const P2 = "prj_2";
const target: Target = { organisationId: ORG, projectId: P1 };
const orgWide: Target = { organisationId: ORG, projectId: null };

const person = (isOwner = false): Principal => ({ kind: "session", userId: "usr_1", organisationId: ORG, isOwner });
const token = (scopes: readonly TokenScope[], projectIds: readonly string[] | null = null, isOwner = false): Principal =>
  ({ kind: "token", tokenId: "tok_1", userId: "usr_1", organisationId: ORG, isOwner, scopes, projectIds });

// The oracle, written from the SOW "Auth and permissions" table and kept separate from authorize.ts.
// One line per phase 1 route: who may call it, as the lowest project role ("none": any signed-in person
// or public, no project involved).
const sow: Record<string, ProjectRole | "owner" | "none"> = {
  healthGet: "none", openapiGet: "none", authSetup: "none", authSignIn: "none", authSignInTwoFactor: "none", authSignOut: "none", authMe: "none",
  cliLoginStart: "none", cliLoginLookup: "none", cliLoginApprove: "none", cliLoginPoll: "none",
  tokensCreate: "none", tokensList: "none", tokensRevoke: "none", tokensRevokeCurrent: "none",
  projectsCreate: "owner", projectsImport: "owner", projectsList: "none", projectsGet: "viewer", projectsUpdate: "admin", projectsDelete: "admin",
  appsCreate: "admin", appsList: "viewer", appsGet: "viewer", appsUpdate: "developer", appsDelete: "admin", appsImport: "admin", appsSync: "developer",
  uploadsCreate: "developer", deploymentsCreate: "developer", deploymentsList: "viewer", deploymentsGet: "viewer",
  deploymentsCancel: "developer", deploymentsLogs: "viewer", deploymentsLogsStream: "viewer",
  appsLogs: "viewer", appsLogsStream: "viewer", appsRollback: "developer",
  envList: "developer", envSet: "developer", envSetMany: "developer", envDelete: "developer",
  envSharedList: "none", envSharedSet: "owner", envSharedSetMany: "owner", envSharedDelete: "owner",
  githubManifestStart: "owner", githubInstallStart: "admin", githubStatus: "none", githubRepositories: "admin", githubBranches: "admin", githubInspect: "admin", githubDisconnect: "owner",
  domainsList: "viewer", domainsListAll: "none", domainsAdd: "admin", domainsVerify: "admin", domainsUpdate: "admin", domainsRemove: "admin", domainsDnsCheck: "owner", domainsDnsRecord: "owner",
  environmentsList: "viewer", environmentsRemove: "developer", auditList: "none",
  cronList: "viewer", cronRuns: "viewer", cronCreate: "developer", cronUpdate: "developer", cronDelete: "developer", cronRun: "developer",
  cronSecretGet: "admin", cronSecretRotate: "admin",
  flagsList: "viewer", flagsGet: "viewer", flagsEvaluate: "viewer", flagsDefinitions: "none", flagsCreate: "developer", flagsUpdate: "developer", flagsArchive: "developer", flagsUnarchive: "developer", flagsEnvironmentUpdate: "developer",
  flagsTokenGet: "admin", flagsTokenRotate: "admin",
  servicesList: "viewer", servicesGet: "viewer", servicesCreate: "owner", servicesUpdate: "owner", servicesDelete: "owner",
  servicesAttach: "developer", servicesDetach: "developer", servicesRestart: "owner", servicesPublicAccess: "owner",
  bucketsList: "viewer", bucketsGet: "viewer", bucketsCreate: "owner", bucketsUpdate: "owner", bucketsDelete: "owner", bucketsAttach: "developer", bucketsDetach: "developer",
  bucketsObjectsList: "viewer", bucketsObjectsDownload: "viewer", bucketsObjectsUpload: "developer", bucketsObjectsDelete: "admin",
  // account storage (8.3): the owner's, or "none" where the handler asks the project route's role on a connected project; connecting is the app's project's developer
  storageList: "none", storageServicesCreate: "owner", storageServicesGet: "none", storageServicesUpdate: "owner", storageServicesDelete: "owner",
  storageServicesAttach: "developer", storageServicesDetach: "developer", storageServicesRestart: "owner", storageServicesPublicAccess: "owner", storageServicesRestore: "none",
  storageBucketsCreate: "owner", storageBucketsGet: "none", storageBucketsUpdate: "owner", storageBucketsDelete: "owner", storageBucketsAttach: "developer", storageBucketsDetach: "developer",
  storageBucketsObjectsList: "none", storageBucketsObjectsDownload: "none", storageBucketsObjectsUpload: "none", storageBucketsObjectsDelete: "none",
  servicesRestore: "admin", backupsList: "owner", backupsRun: "owner", backupsSettingsGet: "owner", backupsSettingsUpdate: "owner", backupsTestTarget: "owner", backupsGet: "owner", backupsDelete: "owner", serverDoctor: "owner", serverUpdateGet: "owner", serverUpdateCheck: "owner", serverUpdateSettings: "owner", serverUpdateStart: "owner",
  notificationsList: "admin", notificationsCreate: "admin", notificationsUpdate: "admin", notificationsDelete: "admin", notificationsTest: "admin", notificationsDeliveries: "admin",
  notificationsServerList: "owner", notificationsServerCreate: "owner", notificationsServerUpdate: "owner", notificationsServerDelete: "owner", notificationsServerTest: "owner", notificationsServerDeliveries: "owner",
  notificationsSettingsGet: "owner", notificationsSettingsUpdate: "owner", notificationsSmtpGet: "owner", notificationsSmtpUpdate: "owner", notificationsSmtpDelete: "owner", notificationsSmtpTest: "owner",
  invitesCreate: "admin", invitesList: "admin", invitesRevoke: "admin", invitesPreview: "none", invitesAccept: "none",
  membersList: "viewer", membersSet: "admin", membersRemove: "admin", usersList: "owner", usersRemove: "owner", usersTwoFactorReset: "owner",
  accountPasswordChange: "none", accountSessionsList: "none", accountSessionsRevokeOthers: "none", accountTwoFactorStart: "none", accountTwoFactorConfirm: "none", accountTwoFactorDisable: "none", accountTwoFactorRecoveryCodes: "none",
  usageApp: "viewer", usageProject: "viewer", usageHost: "owner", metricsApp: "viewer", metricsOverview: "none", metricsUptime: "none",
  protectionGet: "viewer", protectionSet: "admin",
  drainsList: "admin", drainsCreate: "admin", drainsUpdate: "admin", drainsDelete: "admin", drainsTest: "admin", dnsConnectionsList: "owner", dnsConnectionsCreate: "owner", dnsConnectionsUpdate: "owner", dnsConnectionsDelete: "owner", dnsConnectionsTest: "owner", dnsZonesList: "owner", dnsRecordsList: "owner", dnsRecordsAdd: "owner", dnsRecordsUpdate: "owner", dnsRecordsRemove: "owner", dnsZoneImport: "owner", dnsZoneExport: "owner", dnsZonesCreate: "owner", dnsZoneCopy: "owner", dnsNameserversGet: "owner", dnsNameserversSet: "owner", firewallGet: "viewer", firewallTraffic: "viewer", firewallUpdate: "admin", firewallRulesCreate: "admin", firewallRulesUpdate: "admin", firewallRulesDelete: "admin", firewallRulesReorder: "admin", firewallBlocksCreate: "admin", firewallBlocksDelete: "admin",
  rolloutsList: "viewer", rolloutsSettingsGet: "viewer", rolloutsSettingsUpdate: "admin", rolloutsHold: "admin", rolloutsResume: "admin", rolloutsPromote: "admin", rolloutsAbort: "admin",
  analyticsApp: "viewer", analyticsOverview: "none", analyticsSet: "developer", insightsApp: "viewer", insightsOverview: "none", insightsSet: "developer",
};
const rank = { viewer: 1, developer: 2, admin: 3 } as const;

describe("every route has a decision", () => {
  it("the SOW table and the policy cover exactly the route registry", () => {
    const ids = routeList.map((r) => r.operationId).sort();
    expect(Object.keys(sow).sort()).toEqual(ids);
    expect(Object.keys(routeRoles).sort()).toEqual(ids);
  });
});

describe("public and signed-out", () => {
  it("public routes need no principal", () => {
    const route = routeList.find((r) => r.access.kind === "public")!;
    expect(can(null, route, target, null)).toBe(true);
  });
  it("every other route says auth_required without a principal", () => {
    for (const route of routeList.filter((r) => r.access.kind !== "public")) {
      expect(decide(null, route, target, null), route.operationId).toEqual({ ok: false, denial: { code: "auth_required" } });
    }
  });
});

describe("the person (session)", () => {
  for (const route of routeList.filter((r) => r.access.kind !== "public" && r.access.kind !== "token")) {
    const need = sow[route.operationId]!;
    const projectRoute = need !== "none" && need !== "owner";
    const t = projectRoute ? target : orgWide;

    it(`${route.operationId}: owner always, roles by the SOW table, non-members not_found`, () => {
      expect(can(person(true), route, t, null)).toBe(true);
      expect(can(person(false), route, t, null)).toBe(need === "none" || (route.access.kind === "session" && need !== "owner"));
      for (const role of projectRoles) {
        const expected = need === "none" || (need !== "owner" && rank[role] >= rank[need]);
        expect(can(person(false), route, t, role), `${route.operationId} as ${role}`).toBe(expected);
      }
    });
  }

  it("a non-member gets not_found on project routes, a too-low role gets forbidden naming the role needed", () => {
    const get = routeList.find((r) => r.operationId === "projectsGet")!;
    const update = routeList.find((r) => r.operationId === "projectsUpdate")!;
    expect(decide(person(), get, target, null)).toEqual({ ok: false, denial: { code: "not_found" } });
    const d = decide(person(), update, target, "developer");
    expect(d).toEqual({ ok: false, denial: { code: "forbidden", needs: "admin" } });
    expect(() => assertCan(person(), update, target, "developer")).toThrow(ApiException);
    try { assertCan(person(), update, target, "developer"); } catch (e) {
      const err = (e as ApiException).error;
      expect(err.code).toBe("forbidden");
      expect(err.hint).toContain("admin");
    }
  });

  it("viewers read status, deploys and logs and change nothing", () => {
    for (const route of routeList.filter((r) => r.access.kind !== "public" && sow[r.operationId] !== "none")) {
      expect(can(person(), route, target, "viewer"), route.operationId).toBe(sow[route.operationId] === "viewer");
    }
  });

  it("developers cannot delete apps or projects", () => {
    for (const id of ["appsDelete", "projectsDelete"]) {
      expect(can(person(), routeList.find((r) => r.operationId === id)!, target, "developer"), id).toBe(false);
    }
  });

  it("session-only routes need a person but no project", () => {
    const signOut = routeList.find((r) => r.operationId === "authSignOut")!;
    expect(can(person(), signOut, orgWide, null)).toBe(true);
  });
});

describe("organisation boundary", () => {
  it("anything in another organisation is not_found, for the owner and for tokens, on every non-public route", () => {
    const foreign: Target = { organisationId: OTHER_ORG, projectId: P1 };
    const everything = tokenScopes;
    for (const route of routeList.filter((r) => r.access.kind !== "public")) {
      for (const p of [person(true), person(false), token(everything, null, true), token(everything)]) {
        expect(decide(p, route, foreign, "admin"), route.operationId).toEqual({ ok: false, denial: { code: "not_found" } });
      }
    }
  });
});

describe("tokens", () => {
  const route = (id: string) => routeList.find((r) => r.operationId === id)!;

  it("session-only routes refuse every token, whatever its scopes, even the owner's", () => {
    for (const r of routeList.filter((r) => r.access.kind === "session")) {
      expect(decide(token(tokenScopes, null, true), r, orgWide, null), r.operationId).toEqual({ ok: false, denial: { code: "forbidden", needs: "person" } });
    }
  });

  it("a token-only route (a token ending itself) is open to any token, whatever its scopes, projects or owner flag, and refuses a session", () => {
    const self = route("tokensRevokeCurrent");
    for (const scopes of [[], ["logs:read"], tokenScopes] as const) for (const projectIds of [null, [], [P1]]) for (const isOwner of [false, true]) {
      expect(can(token(scopes, projectIds, isOwner), self, orgWide, null), `${scopes} ${projectIds} ${isOwner}`).toBe(true);
    }
    for (const isOwner of [false, true]) expect(decide(person(isOwner), self, orgWide, null)).toEqual({ ok: false, denial: { code: "forbidden", needs: "token" } });
    expect(decide(null, self, orgWide, null)).toEqual({ ok: false, denial: { code: "auth_required" } });
    expect(decide(token(tokenScopes, null, true), self, { organisationId: OTHER_ORG, projectId: null }, null)).toEqual({ ok: false, denial: { code: "not_found" } });
  });

  it("a missing scope is missing_scope with detail.scope, and the hint names it", () => {
    const deploy = route("deploymentsCreate");
    const d = decide(token(["logs:read"]), deploy, target, "developer");
    expect(d).toEqual({ ok: false, denial: { code: "missing_scope", scope: "deploy" } });
    try { assertCan(token(["logs:read"]), deploy, target, "developer"); expect.unreachable(); } catch (e) {
      const err = (e as ApiException).error;
      expect(err.code).toBe("missing_scope");
      expect(err.detail).toEqual({ scope: "deploy" });
      expect(err.hint).toContain('"deploy"');
    }
  });

  it("the user is checked before the scopes: a viewer's token with deploy still cannot deploy", () => {
    const d = decide(token(["deploy"]), route("deploymentsCreate"), target, "viewer");
    expect(d).toEqual({ ok: false, denial: { code: "forbidden", needs: "developer" } });
  });

  it("a non-member's token gets not_found, like the person", () => {
    expect(decide(token(tokenScopes), route("projectsGet"), target, null)).toEqual({ ok: false, denial: { code: "not_found" } });
  });

  it("elevated scopes are required even for the owner and for admins", () => {
    for (const [id, scope] of [["appsDelete", "delete"], ["projectsDelete", "delete"]] as const) {
      const others = tokenScopes.filter((s) => s !== scope);
      expect(can(token(others, null, true), route(id), target, null), `${id} owner without ${scope}`).toBe(false);
      expect(can(token(others), route(id), target, "admin"), `${id} admin without ${scope}`).toBe(false);
      expect(can(token([scope], null, true), route(id), target, null), `${id} owner with ${scope}`).toBe(true);
      expect(can(token([scope]), route(id), target, "admin"), `${id} admin with ${scope}`).toBe(true);
      // The person (session) is limited by role only.
      expect(can(person(), route(id), target, "admin")).toBe(true);
    }
  });

  it("an elevated scope does not lift the user: a developer's delete token cannot delete", () => {
    expect(can(token(["delete"]), route("appsDelete"), target, "developer")).toBe(false);
  });

  it("the project list limits a token; null means every project the user can reach", () => {
    const get = route("projectsGet");
    expect(can(token([], [P1]), get, target, "viewer")).toBe(true);
    expect(decide(token([], [P2]), get, target, "viewer")).toEqual({ ok: false, denial: { code: "forbidden", needs: "project" } });
    expect(can(token([], []), get, target, "viewer")).toBe(false);
    expect(can(token([], null), get, target, "viewer")).toBe(true);
  });

  it("authenticated routes need no scope, only a valid token", () => {
    expect(can(token([]), route("projectsGet"), target, "viewer")).toBe(true);
    expect(can(token([]), route("authMe"), orgWide, null)).toBe(true);
    expect(can(token([], [P2]), route("projectsList"), orgWide, null)).toBe(true);
  });

  it("a project-limited token cannot act organisation-wide, so it cannot create a project", () => {
    expect(can(token(["deploy"], null, true), route("projectsCreate"), orgWide, null)).toBe(true);
    expect(can(token(["deploy"], [P1], true), route("projectsCreate"), orgWide, null)).toBe(false);
    expect(can(token(["deploy"]), route("projectsCreate"), orgWide, null)).toBe(false);
  });

  it("a project-limited token that tries to create a project is told no token with a project limit can, not that the project is other", () => {
    const d = decide(token(["deploy"], [P1], true), route("projectsCreate"), orgWide, null);
    expect(d).toEqual({ ok: false, denial: { code: "forbidden", needs: "unlimited_token" } });
    if (d.ok) throw new Error("unreachable");
    const e = denialToError(d.denial);
    expect(e.hint).toBe("A token limited to certain projects cannot create new projects. Use a token made without a project limit.");
    expect(e.hint).not.toContain("includes this project");
    // The old message still fits a token acting on a project outside its list.
    const other = decide(token([], [P2]), route("projectsGet"), target, "viewer");
    if (other.ok) throw new Error("unreachable");
    expect(denialToError(other.denial).hint).toContain("includes this project");
  });

  it("every route, every role, every scope set and project list: never more permissive than the person", () => {
    const scopeSets: TokenScope[][] = [];
    for (let mask = 0; mask < 1 << tokenScopes.length; mask++) scopeSets.push(tokenScopes.filter((_, i) => mask & (1 << i)));
    const roles: (ProjectRole | null)[] = [null, ...projectRoles];
    // The one deliberate exception is a route that acts on the calling token itself (access "token"): a token may end its own access and a session may not (tested below).
    for (const route of routeList.filter((r) => r.access.kind !== "token")) {
      for (const isOwner of [false, true]) for (const role of roles) {
        for (const t of [target, orgWide]) {
          const byPerson = can(person(isOwner), route, t, role);
          for (const scopes of scopeSets) for (const projectIds of [null, [], [P1], [P2]]) {
            if (can(token(scopes, projectIds, isOwner), route, t, role)) {
              expect(byPerson, `${route.operationId} owner=${isOwner} role=${role} scopes=${scopes} projects=${projectIds}`).toBe(true);
            }
          }
        }
      }
    }
  });

  it("with exactly the needed scope and no project limit, a token matches its person on scope routes", () => {
    for (const r of routeList.filter((r) => r.access.kind === "scope" && sow[r.operationId] !== "owner")) {
      if (r.access.kind !== "scope") continue;
      for (const role of projectRoles) {
        expect(can(token([r.access.scope]), r, target, role), `${r.operationId} ${role}`).toBe(can(person(), r, target, role));
      }
    }
  });
});

describe("principal constructors", () => {
  it("maps a session and a token principal", () => {
    expect(principalFromSession({ userId: "u", organisationId: "o", user: { isOwner: true } } as never))
      .toEqual({ kind: "session", userId: "u", organisationId: "o", isOwner: true });
    expect(principalFromToken({ tokenId: "t", userId: "u", organisationId: "o", scopes: ["deploy"], projectIds: null, isOwner: false }))
      .toEqual({ kind: "token", tokenId: "t", userId: "u", organisationId: "o", isOwner: false, scopes: ["deploy"], projectIds: null });
  });
});

describe("filterVisibleProjectIds", () => {
  const all = [P1, P2, "prj_3"];
  it("owner sees all, a member only theirs, a token also only its list", () => {
    expect(filterVisibleProjectIds(person(true), all, [])).toEqual(all);
    expect(filterVisibleProjectIds(person(), all, [P2])).toEqual([P2]);
    expect(filterVisibleProjectIds(person(), all, [])).toEqual([]);
    expect(filterVisibleProjectIds(token([], [P1], true), all, [])).toEqual([P1]);
    expect(filterVisibleProjectIds(token([], [P1]), all, [P1, P2])).toEqual([P1]);
    expect(filterVisibleProjectIds(token([], null), all, [P2])).toEqual([P2]);
    expect(filterVisibleProjectIds(token([], []), all, [P1])).toEqual([]);
  });
});

describe("membership loader", () => {
  const t = withTestDb();

  it("returns the role for a member and null for a non-member", async () => {
    const org = await seedOrganisation(t.db);
    const dev = await seedUser(t.db, org.id, "x");
    const stranger = await seedUser(t.db, org.id, "x");
    const project = await seedProject(t.db, org.id, { member: { userId: dev.id, role: "developer" } });
    const other = await seedProject(t.db, org.id);
    const p = (userId: string): Principal => ({ kind: "session", userId, organisationId: org.id, isOwner: false });
    expect(await loadMemberRole(t.db, p(dev.id), project.id)).toBe("developer");
    expect(await loadMemberRole(t.db, p(dev.id), other.id)).toBeNull();
    expect(await loadMemberRole(t.db, p(stranger.id), project.id)).toBeNull();
    expect(await loadMemberProjectIds(t.db, p(dev.id))).toEqual([project.id]);
  });

  it("never reads another organisation's membership", async () => {
    const a = await seedOrganisation(t.db, "A");
    const b = await seedOrganisation(t.db, "B");
    const user = await seedUser(t.db, b.id, "x");
    const project = await seedProject(t.db, b.id, { member: { userId: user.id, role: "admin" } });
    const fromA: Principal = { kind: "session", userId: user.id, organisationId: a.id, isOwner: false };
    expect(await loadMemberRole(t.db, fromA, project.id)).toBeNull();
    expect(await loadMemberProjectIds(t.db, fromA)).toEqual([]);
  });

  it("authorize loads the role and asserts: allow, forbid, hide", async () => {
    const org = await seedOrganisation(t.db);
    const viewer = await seedUser(t.db, org.id, "x");
    const owner = await seedUser(t.db, org.id, "x", { isOwner: true });
    const project = await seedProject(t.db, org.id, { member: { userId: viewer.id, role: "viewer" } });
    const hidden = await seedProject(t.db, org.id);
    const get = routeList.find((r) => r.operationId === "projectsGet")!;
    const update = routeList.find((r) => r.operationId === "projectsUpdate")!;
    const asViewer: Principal = { kind: "session", userId: viewer.id, organisationId: org.id, isOwner: false };
    const asOwner: Principal = { kind: "session", userId: owner.id, organisationId: org.id, isOwner: true };
    const on = (projectId: string): Target => ({ organisationId: org.id, projectId });
    await expect(authorize(t.db, asViewer, get, on(project.id))).resolves.toBeUndefined();
    await expect(authorize(t.db, asViewer, update, on(project.id))).rejects.toMatchObject({ error: { code: "forbidden" } });
    await expect(authorize(t.db, asViewer, get, on(hidden.id))).rejects.toMatchObject({ error: { code: "not_found" } });
    await expect(authorize(t.db, asOwner, update, on(hidden.id))).resolves.toBeUndefined();
    await expect(authorize(t.db, null, get, on(project.id))).rejects.toMatchObject({ error: { code: "auth_required" } });
  });
});
