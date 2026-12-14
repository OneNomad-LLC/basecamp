import { and, eq } from "drizzle-orm";
import type { ForbiddenReason } from "@onenomad/schema/error-details";
import { ApiException, apiError, type ApiError } from "@onenomad/schema/errors";
import type { Id, idPrefixes } from "@onenomad/schema/ids";
import type { ProjectRole } from "@onenomad/schema/entities/project-role";
import type { TokenScope } from "@onenomad/schema/entities/token";
import { routes, type AnyRoute, type OperationId } from "@onenomad/schema/routes/registry";
import type { DbOrTx } from "../db/client.ts";
import { project, projectMember } from "../db/schema.ts";
import type { SessionWithUser } from "./sessions.ts";
import type { TokenPrincipal } from "./tokens.ts";

// The permission boundary. Every request that is not public passes through assertCan or authorize,
// once, before the endpoint does any work. The rules are plain functions over plain data; the only
// database read is loadMemberRole, kept apart so decide() can be tested without a database.
//
//   1. public routes need nothing.
//   2. no principal: auth_required.
//   3. another organisation's data: not_found, never forbidden, so its existence does not leak.
//   4. session-only routes refuse every token (forbidden).
//   5. the person: the owner may do everything in their organisation; anyone else needs a project
//      membership (none: not_found, same as another organisation) whose role is high enough (forbidden).
//   6. a token: first the person's check above, then its scopes (missing_scope), then its project list
//      (forbidden). A token therefore never exceeds the person it belongs to.

export type Principal =
  | { kind: "session"; userId: string; organisationId: string; isOwner: boolean }
  | { kind: "token"; userId: string; organisationId: string; isOwner: boolean; tokenId: string; scopes: readonly TokenScope[]; projectIds: readonly string[] | null };

/** The one place a signed-in person's principal is built. */
export const sessionPrincipal = (u: { userId: string; organisationId: string; isOwner: boolean }): Principal =>
  ({ kind: "session", userId: u.userId, organisationId: u.organisationId, isOwner: u.isOwner });

export const principalFromSession = (s: SessionWithUser): Principal =>
  sessionPrincipal({ userId: s.userId, organisationId: s.organisationId, isOwner: s.user.isOwner });

export const principalFromToken = (t: TokenPrincipal): Principal =>
  ({ kind: "token", userId: t.userId, organisationId: t.organisationId, isOwner: t.isOwner, tokenId: t.tokenId, scopes: t.scopes, projectIds: t.projectIds });

/** What a request is about. `projectId` is null for organisation-wide routes (list, create project, me, tokens). */
export interface Target {
  organisationId: string;
  projectId: string | null;
}

/** The part of a route authorisation looks at. Pass the registry route itself. */
export type RouteAction = Pick<AnyRoute, "operationId" | "access">;

type NeededRole = ProjectRole | "owner";
const roleRank: Record<ProjectRole, number> = { viewer: 1, developer: 2, admin: 3 };

// The lowest role that may call each route, from the SOW "Auth and permissions" table. `null` means
// no project role is involved (the route is not about one project, or is open to any signed-in person).
// Typed over every operation id, so a route added to the registry without a line here fails typecheck;
// the tests fail it too.
export const routeRoles: Record<OperationId, NeededRole | null> = {
  healthGet: null,
  openapiGet: null,
  authSetup: null,
  authSignIn: null,
  authSignInTwoFactor: null,
  authSignOut: null,
  authMe: null,
  cliLoginStart: null,
  cliLoginLookup: null,
  cliLoginApprove: null,
  cliLoginPoll: null,
  tokensCreate: null, // own tokens only; the endpoint filters by user. The token itself is capped by its user.
  tokensList: null,
  tokensRevoke: null,
  tokensRevokeCurrent: null,
  projectsCreate: "owner", // a project has no admin before it exists
  projectsImport: "owner", // creates a project, as projectsCreate does
  projectsList: null, // the endpoint filters with filterVisibleProjectIds
  projectsGet: "viewer",
  projectsUpdate: "admin", // "all project settings"
  projectsDelete: "admin",
  appsCreate: "admin",
  appsList: "viewer",
  appsGet: "viewer",
  appsUpdate: "developer", // app config, non-secret vars
  appsDelete: "admin",
  appsImport: "admin", // creating an app, as appsCreate does
  appsSync: "developer", // deploying, as deploymentsCreate does
  uploadsCreate: "developer",
  deploymentsCreate: "developer",
  deploymentsList: "viewer",
  deploymentsGet: "viewer",
  deploymentsCancel: "developer",
  deploymentsLogs: "viewer",
  deploymentsLogsStream: "viewer",
  appsLogs: "viewer",
  appsLogsStream: "viewer",
  appsRollback: "developer",
  envList: "developer", // SOW: a viewer reads status, deploys and logs, not variables; secret values are decided in the handler (see env.ts)
  envSet: "developer", // "env vars"; replacing a secret too (it reveals nothing); deleting one needs more, decided in envDelete
  envSetMany: "developer",
  envDelete: "developer",
  envSharedList: null, // any signed-in caller: the handler narrows to the shared variables linked to projects the caller may see
  envSharedSet: "owner", // reaches every app of the linked projects: the owner's
  envSharedSetMany: "owner",
  envSharedDelete: "owner",
  githubManifestStart: "owner", // GitConnection: owner
  githubInstallStart: "admin", // owner or a project admin, as githubRepositories
  githubStatus: null, // no secret in it; any signed-in caller
  githubRepositories: "admin", // owner or a project admin: decided in the handler, since the route is not about one project
  githubBranches: "admin", // as githubRepositories
  githubInspect: "admin",
  githubDisconnect: "owner",
  domainsListAll: null, // the endpoint filters with filterVisibleProjectIds
  domainsList: "viewer", // SOW: members see a domain, a change needs admin
  domainsAdd: "admin",
  domainsVerify: "admin",
  domainsUpdate: "admin",
  domainsRemove: "admin",
  domainsDnsCheck: "owner", // reads the account's DNS connections and zones, which are the owner's
  domainsDnsRecord: "owner", // changes the account's DNS
  environmentsList: "viewer",
  auditList: null, // owner, or a project admin for their projects: decided in the handler, which narrows the list
  environmentsRemove: "developer", // SOW: a developer may delete a preview; production goes with the app (admin)
  cronList: "viewer", // SOW: cron jobs are for members
  cronRuns: "viewer",
  cronCreate: "developer", // SOW: a developer creates cron jobs
  cronUpdate: "developer",
  cronDelete: "developer",
  cronRun: "developer",
  cronSecretGet: "admin", // the secret is the app's; the scope `secrets:read` raises the floor to admin as well
  cronSecretRotate: "admin",
  flagsList: "viewer", // members see a project's flags, as they see its logs
  flagsGet: "viewer",
  flagsEvaluate: "viewer", // the project is in the body: the handler authorises it
  flagsDefinitions: null, // public to the shell: the app's flags token is the credential, checked in the handler
  flagsCreate: "developer",
  flagsUpdate: "developer",
  flagsArchive: "developer",
  flagsUnarchive: "developer",
  flagsEnvironmentUpdate: "developer",
  flagsTokenGet: "admin", // the token is the app's, as its cron secret is; `secrets:read` floors at admin as well
  flagsTokenRotate: "admin",
  servicesList: "viewer",
  servicesGet: "viewer", // the connection (password) is for secrets:read: decided in the handler
  servicesCreate: "owner", // 8.3: databases belong to the account, so the owner creates and deletes them (Q-23)
  servicesUpdate: "owner",
  servicesDelete: "owner",
  servicesAttach: "developer", // as env vars: it puts a variable into an app the developer deploys
  servicesDetach: "developer",
  servicesRestart: "owner",
  servicesPublicAccess: "owner", // F17: the owner turns it on
  bucketsList: "viewer",
  bucketsGet: "viewer", // the access keys are for secrets:read: decided in the handler
  bucketsCreate: "owner", // 8.3: as databases, buckets belong to the account
  bucketsUpdate: "owner", // public on is a decision about who can read everything in it
  bucketsDelete: "owner",
  bucketsAttach: "developer", // as databases and env vars: it puts variables into an app the developer deploys
  bucketsDetach: "developer",
  bucketsObjectsList: "viewer", // members see what the project stores, as they see its logs
  bucketsObjectsDownload: "viewer",
  bucketsObjectsUpload: "developer",
  bucketsObjectsDelete: "admin", // the `delete` scope floors at admin (F3), as for deleting a bucket
  servicesRestore: "admin", // F17: replaces a database's data, as deleting it would
  // The account's storage routes (8.3). None names a project, so the role is the owner's, or null: the handler then asks the project role of the project route
  // of the same act on a project the store is connected to (storage/access.ts). Connecting is the exception: it is authorised on the app's own project.
  storageList: null, // the endpoint shows the stores connected to the caller's projects (the owner: all)
  storageServicesCreate: "owner",
  storageServicesGet: null, // the connection (password) is for secrets:read: decided in the handler
  storageServicesUpdate: "owner",
  storageServicesDelete: "owner",
  storageServicesAttach: "developer",
  storageServicesDetach: "developer",
  storageServicesRestart: "owner",
  storageServicesPublicAccess: "owner",
  storageServicesRestore: null, // as servicesRestore, on a project the database is connected to
  storageBucketsCreate: "owner",
  storageBucketsGet: null, // the access keys are for secrets:read: decided in the handler
  storageBucketsUpdate: "owner",
  storageBucketsDelete: "owner",
  storageBucketsAttach: "developer",
  storageBucketsDetach: "developer",
  storageBucketsObjectsList: null,
  storageBucketsObjectsDownload: null,
  storageBucketsObjectsUpload: null, // as bucketsObjectsUpload, on a project the bucket is connected to
  storageBucketsObjectsDelete: null, // as bucketsObjectsDelete
  backupsList: "owner", // F19: backups hold every project's data, so they are the owner's alone
  backupsRun: "owner",
  backupsSettingsGet: "owner",
  backupsSettingsUpdate: "owner",
  backupsTestTarget: "owner",
  backupsGet: "owner",
  backupsDelete: "owner",
  serverDoctor: "owner", // F26: it reports on the whole server
  serverUpdateGet: "owner", // an update replaces the whole server
  serverUpdateCheck: "owner",
  serverUpdateSettings: "owner",
  serverUpdateStart: "owner",
  notificationsList: "admin", // F24: a webhook address carries a token, so even reading the channels is for project admins
  notificationsCreate: "admin",
  notificationsUpdate: "admin",
  notificationsDelete: "admin",
  notificationsTest: "admin",
  notificationsDeliveries: "admin",
  notificationsServerList: "owner", // the server's own channels and the SMTP settings: the owner's
  notificationsServerCreate: "owner",
  notificationsServerUpdate: "owner",
  notificationsServerDelete: "owner",
  notificationsServerTest: "owner",
  notificationsServerDeliveries: "owner",
  notificationsSmtpGet: "owner",
  notificationsSmtpUpdate: "owner",
  notificationsSmtpDelete: "owner",
  notificationsSmtpTest: "owner",
  notificationsSettingsGet: "owner",
  notificationsSettingsUpdate: "owner",
  invitesCreate: "admin", // the handler authorises each project named: the owner any, an admin their own (see api/invites.ts)
  invitesList: "admin", // the handler narrows to the invites the person may manage
  invitesRevoke: "admin",
  invitesPreview: null, // the link is the credential
  invitesAccept: null,
  membersList: "viewer", // any member may see who else is in the project
  membersSet: "admin", // an admin manages developers and viewers; anything touching the admin role is decided in the handler (the owner)
  membersRemove: "admin",
  usersList: "owner",
  usersRemove: "owner",
  usersTwoFactorReset: "owner",
  accountPasswordChange: null, // your own account
  accountSessionsList: null,
  accountSessionsRevokeOthers: null,
  usageApp: "viewer", // CPU, memory and traffic of an app: members see it, as they see its logs
  usageProject: "viewer",
  usageHost: "owner", // the server's own load is not a project's business
  metricsApp: "viewer", // requests of an app: members see it, as they see its logs
  metricsOverview: null, // the endpoint filters with filterVisibleProjectIds
  metricsUptime: null, // the same
  protectionGet: "viewer", // members see how their project is protected
  protectionSet: "admin", // Q-27: a project's admins change its protection
  drainsList: "admin", // log drains are the account's: the owner or a project admin (assertOwnerOrAdmin in the handler, as for GitHub's repositories); an admin works only with drains set for their projects
  drainsCreate: "admin",
  drainsUpdate: "admin",
  drainsDelete: "admin",
  drainsTest: "admin",
  dnsConnectionsList: "owner", // 12.1: DNS connections are the account's and the owner's alone: a provider token can change every zone it reaches
  dnsConnectionsCreate: "owner",
  dnsConnectionsUpdate: "owner",
  dnsConnectionsDelete: "owner",
  dnsConnectionsTest: "owner",
  dnsZonesList: "owner",
  dnsRecordsList: "owner",
  dnsRecordsAdd: "owner",
  dnsRecordsUpdate: "owner",
  dnsRecordsRemove: "owner",
  dnsZoneImport: "owner",
  dnsZoneExport: "owner",
  dnsZonesCreate: "owner",
  dnsZoneCopy: "owner",
  dnsNameserversGet: "owner",
  dnsNameserversSet: "owner",
  firewallGet: "viewer", // a project's rules and block list: members may see them, as they see its logs
  firewallTraffic: "viewer",
  firewallUpdate: "admin", // what keeps visitors out of the project's apps is the admins' to change (Q-27)
  firewallRulesCreate: "admin",
  firewallRulesUpdate: "admin",
  firewallRulesDelete: "admin",
  firewallRulesReorder: "admin",
  firewallBlocksCreate: "admin",
  firewallBlocksDelete: "admin",
  rolloutsList: "viewer", // members see a release, as they see its deployments; a project admin changes the settings and moves a release
  rolloutsSettingsGet: "viewer",
  rolloutsSettingsUpdate: "admin",
  rolloutsHold: "admin",
  rolloutsResume: "admin",
  rolloutsPromote: "admin",
  rolloutsAbort: "admin",
  analyticsOverview: null, // the endpoint filters with visibleProjects
  analyticsApp: "viewer", // an app's visitors: members see them, as they see Speed Insights
  analyticsSet: "developer", // the switch, as insightsSet is
  insightsOverview: null, // the endpoint filters with filterVisibleProjectIds
  insightsApp: "viewer", // an app's page speed: members see it, as they see its logs
  insightsSet: "developer", // the switch, as appsUpdate is
  accountTwoFactorStart: null,
  accountTwoFactorConfirm: null,
  accountTwoFactorDisable: null,
  accountTwoFactorRecoveryCodes: null,
};

// Elevated scopes also raise the role floor, so a policy line cannot accidentally let a developer
// through to deleting, domains or secret values.
const scopeRoleFloor: Partial<Record<TokenScope, NeededRole>> = { delete: "admin", domains: "admin", "secrets:read": "admin", "audit:read": "admin", "members:manage": "admin" };

// auditList, the invites routes, flagsEvaluate and the account-level object reads: the handler narrows to, or authorises each of, the projects the token may reach.
const ownTokenRoutes = new Set<OperationId>(["tokensCreate", "tokensList", "tokensRevoke", "auditList", "invitesCreate", "invitesList", "invitesRevoke", "flagsEvaluate", "storageBucketsObjectsList", "storageBucketsObjectsDownload"]);

/** A token that may change flags may also read them: the CLI and the dashboard read before they write. */
const hasScope = (held: readonly TokenScope[], scope: TokenScope): boolean => held.includes(scope) || (scope === "flags:read" && held.includes("flags:write"));

export type Denial =
  | { code: "auth_required" }
  | { code: "not_found" }
  | { code: "forbidden"; needs: NeededRole | "person" | "token" | "project" | "unlimited_token" }
  | { code: "missing_scope"; scope: TokenScope };
export type Decision = { ok: true } | { ok: false; denial: Denial };

const ok: Decision = { ok: true };
const deny = (denial: Denial): Decision => ({ ok: false, denial });

function higher(a: NeededRole | null, b: NeededRole | undefined): NeededRole | null {
  if (!b) return a;
  if (!a) return b;
  if (a === "owner" || b === "owner") return "owner";
  return roleRank[a] >= roleRank[b] ? a : b;
}

/**
 * The decision, as a pure function. `memberRole` is the person's role on `target.projectId`
 * (from loadMemberRole), or null if they are not a member. Ignored for the owner.
 */
export function decide(principal: Principal | null, route: RouteAction, target: Target, memberRole: ProjectRole | null): Decision {
  const { access } = route;
  if (access.kind === "public") return ok;
  if (!principal) return deny({ code: "auth_required" });
  if (target.organisationId !== principal.organisationId) return deny({ code: "not_found" });
  if (access.kind === "session") {
    if (principal.kind !== "session") return deny({ code: "forbidden", needs: "person" });
    // A person-only route may also be the owner's alone (connecting GitHub); the others name no role.
    return routeRoles[route.operationId] === "owner" && !principal.isOwner ? deny({ code: "forbidden", needs: "owner" }) : ok;
  }
  // A route that acts on the calling token itself: any token may call it (it can only end its own access), a session may not.
  if (access.kind === "token") return principal.kind === "token" ? ok : deny({ code: "forbidden", needs: "token" });

  // The person behind the principal must be allowed first.
  let needed = routeRoles[route.operationId];
  if (access.kind === "scope") needed = higher(needed, scopeRoleFloor[access.scope]);
  if (!principal.isOwner) {
    if (needed === "owner") return deny({ code: "forbidden", needs: "owner" });
    if (target.projectId !== null) {
      if (!memberRole) return deny({ code: "not_found" });
      if (needed && roleRank[memberRole] < roleRank[needed]) return deny({ code: "forbidden", needs: needed });
    }
  }
  if (principal.kind === "session") return ok;

  // Then the token's own limits.
  if (access.kind === "scope" && !hasScope(principal.scopes, access.scope)) return deny({ code: "missing_scope", scope: access.scope });
  if (principal.projectIds !== null) {
    // A project-limited token cannot act organisation-wide (it could create a project outside its list).
    if (target.projectId === null) {
      // The token routes only touch the token's own user, and tokensCreate caps a new token to the creator's projects.
      if (access.kind === "scope" && !ownTokenRoutes.has(route.operationId)) return deny({ code: "forbidden", needs: "unlimited_token" });
    } else if (!principal.projectIds.includes(target.projectId)) {
      return deny({ code: "forbidden", needs: "project" });
    }
  }
  return ok;
}

export const can = (principal: Principal | null, route: RouteAction, target: Target, memberRole: ProjectRole | null): boolean =>
  decide(principal, route, target, memberRole).ok;

/** What the denial means, for clients that branch on it. A project role is the default: `role_too_low`. */
const forbiddenReasonFor: Partial<Record<string, ForbiddenReason>> = {
  owner: "owner_only", person: "person_only", token: "token_only", project: "token_project_limit", unlimited_token: "token_needs_all_projects",
};

export function denialToError(d: Denial): ApiError {
  switch (d.code) {
    case "auth_required": return apiError("auth_required");
    case "not_found": return apiError("not_found");
    case "missing_scope": return apiError("missing_scope", { scope: d.scope });
    case "forbidden": {
      return apiError("forbidden", { reason: forbiddenReasonFor[d.needs] ?? "role_too_low", needs: d.needs });
    }
  }
}

/**
 * Whether this caller may read the logs of what `target` names: the same decision as the log routes make (a member of the project, any role, or a
 * token with `logs:read`). Anything that carries log content in another route's answer (a failure's log tail) asks this before including it.
 */
export async function canReadLogs(db: DbOrTx, principal: Principal, target: Target): Promise<boolean> {
  try {
    await authorize(db, principal, routes.deploymentsLogs, target);
    return true;
  } catch (e) {
    if (e instanceof ApiException) return false;
    throw e;
  }
}

/** Throws the ApiException the HTTP shell sends as-is. */
export function assertCan(principal: Principal | null, route: RouteAction, target: Target, memberRole: ProjectRole | null): void {
  const d = decide(principal, route, target, memberRole);
  if (!d.ok) throw new ApiException(denialToError(d.denial));
}

/** The person's role on one project, or null. Scoped to the principal's organisation. */
export async function loadMemberRole(db: DbOrTx, principal: Principal, projectId: string): Promise<ProjectRole | null> {
  const [row] = await db.select({ role: projectMember.role }).from(projectMember).where(and(
    eq(projectMember.organisationId, principal.organisationId),
    eq(projectMember.userId, principal.userId),
    eq(projectMember.projectId, projectId),
  ));
  return row?.role ?? null;
}

/** Every project the person is a member of in their organisation. */
export async function loadMemberProjectIds(db: DbOrTx, principal: Principal): Promise<string[]> {
  const rows = await db.select({ id: projectMember.projectId }).from(projectMember).where(and(
    eq(projectMember.organisationId, principal.organisationId),
    eq(projectMember.userId, principal.userId),
  ));
  return rows.map((r) => r.id);
}

/**
 * What the HTTP shell calls, once per request: loads the role only when the decision needs it, then asserts.
 * `target.organisationId` is the organisation of the thing the request names (its row's own organisationId).
 */
export async function authorize(db: DbOrTx, principal: Principal | null, route: RouteAction, target: Target): Promise<void> {
  const { projectId } = target;
  const needsRole = principal && !principal.isOwner && projectId !== null && route.access.kind !== "public" && target.organisationId === principal.organisationId;
  assertCan(principal, route, target, needsRole && projectId !== null ? await loadMemberRole(db, principal, projectId) : null);
}

/**
 * For list endpoints. `candidateIds` are project ids from the principal's own organisation.
 * Owner: all. Anyone else: the ones they are a member of. A token: also only those on its project list.
 */
export function filterVisibleProjectIds(principal: Principal, candidateIds: readonly string[], memberProjectIds: readonly string[]): string[] {
  const member = new Set(memberProjectIds);
  const listed = principal.kind === "token" && principal.projectIds ? new Set(principal.projectIds) : null;
  return candidateIds.filter((id) => (principal.isOwner || member.has(id)) && (!listed || listed.has(id)));
}

/** The projects of the caller's organisation they may see, as list endpoints show them: the owner sees all, anyone else their memberships, a token only those it lists. */
export async function visibleProjects(db: DbOrTx, principal: Principal): Promise<{ id: Id<typeof idPrefixes.project>; slug: string; name: string }[]> {
  const all = await db.select({ id: project.id, slug: project.slug, name: project.name }).from(project).where(eq(project.organisationId, principal.organisationId));
  const visible = new Set(filterVisibleProjectIds(principal, all.map((p) => p.id), principal.isOwner ? [] : await loadMemberProjectIds(db, principal)));
  return all.filter((p) => visible.has(p.id)).map((p) => ({ ...p, id: p.id as Id<typeof idPrefixes.project> }));
}
