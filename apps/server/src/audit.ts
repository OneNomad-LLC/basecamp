import { and, desc, eq, gte, inArray, like, lt, sql, type SQL } from "drizzle-orm";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import type { AuditEvent } from "@onenomad/schema/entities/audit-event";
import type { OperationId } from "@onenomad/schema/routes/registry";
import { loadActorLabels, toActor } from "./auth/actors.ts";
import type { Principal } from "./auth/authorize.ts";
import type { DbOrTx } from "./db/client.ts";
import { afterCursor, pageOfRows } from "./db/paging.ts";
import { auditEvent, project } from "./db/schema.ts";

// Audit recording (F23). Insert and read only: the table is append-only at the database level (task 1.6),
// and this file has no update or delete path on purpose.

export const auditActions = [
  "auth.setup", "auth.sign_in", "auth.sign_in_failed", "auth.sign_out", "cli_login.approve", "setup_link.create",
  "token.create", "token.revoke",
  "project.create", "project.update", "project.delete",
  "app.create", "app.update", "app.delete",
  "upload.create",
  "deployment.create", "deployment.cancel", "deployment.rollback",
  "env.set", "env.delete", "env.shared_set", "env.shared_delete",
  "github.connect_start", "github.connect", "github.install_start", "github.install", "github.uninstall", "github.disconnect",
  "domain.add", "domain.verify", "domain.update", "domain.remove", "domain.dns_record",
  "environment.remove",
  "cron.create", "cron.update", "cron.delete", "cron.run", "cron.secret_reveal", "cron.secret_rotate",
  "flag.create", "flag.update", "flag.archive", "flag.unarchive", "flag.environment_update", "flag.token_reveal", "flag.token_rotate",
  "service.create", "service.update", "service.delete", "service.attach", "service.detach", "service.restart", "service.public_access", "service.restore",
  "backup.run", "backup.delete", "backup.settings", "server.restore", "key.export", "server.update_check", "server.update_settings", "server.update_start",
  "protection.update",
  "drain.create", "drain.update", "drain.delete", "drain.test",
  "dns.connect", "dns.update", "dns.disconnect", "dns.test", "dns.record_add", "dns.record_update", "dns.record_remove", "dns.zone_import", "dns.zone_create", "dns.zone_copy", "dns.nameservers_set",
  "firewall.update", "firewall.rule_create", "firewall.rule_update", "firewall.rule_delete", "firewall.rule_reorder", "firewall.block_create", "firewall.block_delete",
  "rollout.settings", "rollout.hold", "rollout.resume", "rollout.promote", "rollout.abort",
  "notification.create", "notification.update", "notification.delete", "notification.test", "notification.smtp", "notification.smtp_test", "notification.settings",
  "bucket.create", "bucket.update", "bucket.delete", "bucket.attach", "bucket.detach", "bucket.object_upload", "bucket.object_delete",
  "invite.create", "invite.revoke", "invite.accept", "member.set", "member.remove", "user.remove", "account.password_change", "account.sessions_revoke",
  "account.two_factor_start", "account.two_factor_enable", "account.two_factor_disable", "account.recovery_codes_regenerate", "auth.recovery_code_used", "user.two_factor_reset",
] as const;
export type AuditAction = (typeof auditActions)[number];

/**
 * The action each route records, by operation id. Typed over every operation id, so a route added to the
 * registry without a line here fails typecheck. `null` means nothing is recorded: reads, and the two
 * public CLI-login steps that have no signed-in person yet (the approval is the audited step).
 * `setup_link.create` has no route: only the server-only admin command makes setup links. `auth.sign_in_failed` is the
 * failed attempt of `authSignIn` (one route, two outcomes): the sign-in handler records it.
 */
export const routeAuditAction = {
  healthGet: null,
  openapiGet: null,
  authSetup: "auth.setup",
  authSignIn: "auth.sign_in",
  authSignInTwoFactor: "auth.sign_in",
  authSignOut: "auth.sign_out",
  authMe: null,
  cliLoginStart: null,
  cliLoginLookup: null,
  cliLoginApprove: "cli_login.approve",
  cliLoginPoll: null,
  tokensCreate: "token.create",
  tokensList: null,
  tokensRevoke: "token.revoke",
  tokensRevokeCurrent: "token.revoke",
  projectsCreate: "project.create",
  projectsImport: "project.create",
  projectsList: null,
  projectsGet: null,
  projectsUpdate: "project.update",
  projectsDelete: "project.delete",
  appsCreate: "app.create",
  appsList: null,
  appsGet: null,
  appsUpdate: "app.update",
  appsDelete: "app.delete",
  appsImport: "app.create",
  appsSync: "deployment.create",
  uploadsCreate: "upload.create",
  deploymentsCreate: "deployment.create",
  deploymentsList: null,
  deploymentsGet: null,
  deploymentsCancel: "deployment.cancel",
  deploymentsLogs: null,
  deploymentsLogsStream: null,
  appsLogs: null,
  appsLogsStream: null,
  appsRollback: "deployment.rollback",
  envList: null,
  envSet: "env.set",
  envSetMany: "env.set",
  envDelete: "env.delete",
  envSharedList: null,
  envSharedSet: "env.shared_set",
  envSharedSetMany: "env.shared_set",
  envSharedDelete: "env.shared_delete",
  githubManifestStart: "github.connect_start",
  githubInstallStart: "github.install_start",
  githubStatus: null,
  githubRepositories: null,
  githubBranches: null,
  githubInspect: null,
  githubDisconnect: "github.disconnect",
  domainsList: null,
  domainsListAll: null,
  domainsAdd: "domain.add",
  domainsVerify: "domain.verify",
  domainsUpdate: "domain.update",
  domainsRemove: "domain.remove",
  domainsDnsCheck: null,
  domainsDnsRecord: "domain.dns_record", // the ask; each record made or deleted at the provider is audited as well
  environmentsList: null,
  environmentsRemove: "environment.remove",
  auditList: null,
  cronList: null,
  cronCreate: "cron.create",
  cronUpdate: "cron.update",
  cronDelete: "cron.delete",
  cronRun: "cron.run",
  cronRuns: null,
  cronSecretGet: "cron.secret_reveal", // a read, but it shows a secret
  cronSecretRotate: "cron.secret_rotate",
  flagsList: null,
  flagsGet: null,
  flagsCreate: "flag.create",
  flagsUpdate: "flag.update",
  flagsArchive: "flag.archive",
  flagsUnarchive: "flag.unarchive",
  flagsEnvironmentUpdate: "flag.environment_update",
  flagsEvaluate: null,
  flagsDefinitions: null,
  flagsTokenGet: "flag.token_reveal", // a read, but it shows a secret
  flagsTokenRotate: "flag.token_rotate",
  servicesList: null,
  servicesGet: null,
  servicesCreate: "service.create",
  servicesUpdate: "service.update",
  servicesDelete: "service.delete",
  servicesAttach: "service.attach",
  servicesDetach: "service.detach",
  servicesRestart: "service.restart",
  servicesPublicAccess: "service.public_access",
  bucketsList: null,
  bucketsGet: null, // a read; the credentials in it are for secrets readers, as a service's connection is
  bucketsCreate: "bucket.create",
  bucketsUpdate: "bucket.update",
  bucketsDelete: "bucket.delete",
  bucketsAttach: "bucket.attach",
  bucketsDetach: "bucket.detach",
  bucketsObjectsList: null,
  bucketsObjectsDownload: null, // a read; the address it makes lasts 15 minutes
  bucketsObjectsUpload: "bucket.object_upload",
  bucketsObjectsDelete: "bucket.object_delete",
  servicesRestore: "service.restore",
  storageList: null,
  storageServicesCreate: "service.create",
  storageServicesGet: null,
  storageServicesUpdate: "service.update",
  storageServicesDelete: "service.delete",
  storageServicesAttach: "service.attach",
  storageServicesDetach: "service.detach",
  storageServicesRestart: "service.restart",
  storageServicesPublicAccess: "service.public_access",
  storageServicesRestore: "service.restore",
  storageBucketsCreate: "bucket.create",
  storageBucketsGet: null,
  storageBucketsUpdate: "bucket.update",
  storageBucketsDelete: "bucket.delete",
  storageBucketsAttach: "bucket.attach",
  storageBucketsDetach: "bucket.detach",
  storageBucketsObjectsList: null,
  storageBucketsObjectsDownload: null,
  storageBucketsObjectsUpload: "bucket.object_upload",
  storageBucketsObjectsDelete: "bucket.object_delete",
  backupsList: null,
  backupsRun: "backup.run",
  backupsSettingsGet: null,
  backupsSettingsUpdate: "backup.settings",
  backupsTestTarget: "backup.settings",
  backupsGet: null,
  backupsDelete: "backup.delete",
  serverDoctor: null,
  serverUpdateGet: null,
  serverUpdateCheck: "server.update_check",
  serverUpdateSettings: "server.update_settings",
  serverUpdateStart: "server.update_start",
  notificationsList: null,
  notificationsCreate: "notification.create",
  notificationsUpdate: "notification.update",
  notificationsDelete: "notification.delete",
  notificationsTest: "notification.test",
  notificationsDeliveries: null,
  notificationsServerList: null,
  notificationsServerCreate: "notification.create",
  notificationsServerUpdate: "notification.update",
  notificationsServerDelete: "notification.delete",
  notificationsServerTest: "notification.test",
  notificationsServerDeliveries: null,
  notificationsSmtpGet: null,
  notificationsSmtpUpdate: "notification.smtp",
  notificationsSmtpDelete: "notification.smtp",
  notificationsSmtpTest: "notification.smtp_test",
  notificationsSettingsGet: null,
  notificationsSettingsUpdate: "notification.settings",
  invitesCreate: "invite.create",
  invitesList: null,
  invitesRevoke: "invite.revoke",
  invitesPreview: null, // a read, with no signed-in person
  invitesAccept: "invite.accept",
  membersList: null,
  membersSet: "member.set",
  membersRemove: "member.remove",
  usersList: null,
  usersRemove: "user.remove",
  usersTwoFactorReset: "user.two_factor_reset",
  accountPasswordChange: "account.password_change",
  accountSessionsList: null,
  accountSessionsRevokeOthers: "account.sessions_revoke",
  usageApp: null,
  usageProject: null,
  usageHost: null,
  metricsApp: null,
  metricsOverview: null,
  metricsUptime: null,
  protectionGet: null,
  protectionSet: "protection.update",
  drainsList: null,
  drainsCreate: "drain.create",
  drainsUpdate: "drain.update",
  drainsDelete: "drain.delete",
  drainsTest: "drain.test",
  dnsConnectionsList: null,
  dnsConnectionsCreate: "dns.connect",
  dnsConnectionsUpdate: "dns.update",
  dnsConnectionsDelete: "dns.disconnect",
  dnsConnectionsTest: "dns.test",
  dnsZonesList: null,
  dnsRecordsList: null,
  dnsRecordsAdd: "dns.record_add",
  dnsRecordsUpdate: "dns.record_update",
  dnsRecordsRemove: "dns.record_remove",
  dnsZoneImport: "dns.zone_import",
  dnsZoneExport: null,
  dnsZonesCreate: "dns.zone_create",
  dnsZoneCopy: "dns.zone_copy",
  dnsNameserversGet: null,
  dnsNameserversSet: "dns.nameservers_set",
  firewallGet: null,
  firewallUpdate: "firewall.update",
  firewallRulesCreate: "firewall.rule_create",
  firewallRulesUpdate: "firewall.rule_update",
  firewallRulesDelete: "firewall.rule_delete",
  firewallRulesReorder: "firewall.rule_reorder",
  firewallBlocksCreate: "firewall.block_create",
  firewallBlocksDelete: "firewall.block_delete",
  firewallTraffic: null,
  rolloutsList: null,
  rolloutsSettingsGet: null,
  rolloutsSettingsUpdate: "rollout.settings",
  rolloutsHold: "rollout.hold",
  rolloutsResume: "rollout.resume",
  rolloutsPromote: "rollout.promote",
  rolloutsAbort: "rollout.abort",
  insightsApp: null,
  insightsOverview: null,
  analyticsApp: null,
  analyticsOverview: null,
  analyticsSet: "app.update", // detail.changes.analyticsEnabled
  insightsSet: "app.update", // detail.changes.insightsEnabled, as the fork-previews switch is recorded
  accountTwoFactorStart: "account.two_factor_start", // nothing is on until the code is confirmed (see accountTwoFactorConfirm)
  accountTwoFactorConfirm: "account.two_factor_enable",
  accountTwoFactorDisable: "account.two_factor_disable",
  accountTwoFactorRecoveryCodes: "account.recovery_codes_regenerate",
} as const satisfies Record<OperationId, AuditAction | null>;

/** The server-only admin command: no session or token, so it names the organisation's owner. Recorded with origin "server". */
export interface ServerOrigin {
  kind: "server";
  organisationId: string;
  /** The organisation's owner: the table needs a responsible user. */
  userId: string;
}

/** Nobody signed in: a failed sign-in. It has no user id. */
export interface Anonymous {
  kind: "anonymous";
  organisationId: string;
  userId: null;
}

export interface AuditInput {
  /** The request's principal, `serverOrigin(...)` for the admin command, or `anonymous` for a failed sign-in. */
  by: Principal | ServerOrigin | Anonymous;
  action: AuditAction;
  target: { type: string; id: string };
  /** The organisation of the row being changed. Must be the actor's own. */
  organisationId: string;
  projectId?: string | null;
  /** Small JSON of what changed. Never put secrets here; secret-looking keys are dropped anyway. */
  detail?: Record<string, unknown>;
  ip?: string | null;
}

export const anonymous = (organisationId: string): Anonymous => ({ kind: "anonymous", organisationId, userId: null });

export const serverOrigin = (organisationId: string, ownerUserId: string): ServerOrigin =>
  ({ kind: "server", organisationId, userId: ownerUserId });

// Keys that look like secrets. Ids that merely mention one (tokenId, keyId, token_ids) are kept.
const SECRET_KEY = /pass|secret|token|key|hash|credential|authorization|cookie|signature|bearer/i;
const ID_KEY = /[a-z]Ids?$|_ids?$/;
const looksSecret = (k: string) => SECRET_KEY.test(k) && !ID_KEY.test(k);

/** Drops secret-looking keys at any depth, through arrays too. Returns a copy. */
export function stripSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSecrets);
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value).filter(([k]) => !looksSecret(k)).map(([k, v]) => [k, stripSecrets(v)]),
    );
  }
  return value;
}

/**
 * Writes one audit event and returns its id. Pass the transaction that makes the change, so the audit row
 * commits or rolls back with it.
 */
export async function recordAudit(db: DbOrTx, input: AuditInput): Promise<string> {
  const { by } = input;
  if (by.organisationId !== input.organisationId) {
    throw new Error("recordAudit: the actor and the target belong to different organisations");
  }
  const id = newId(idPrefixes.auditEvent);
  await db.insert(auditEvent).values({
    id,
    organisationId: input.organisationId,
    projectId: input.projectId ?? null,
    actorType: by.kind === "token" ? "token" : "user",
    actorUserId: by.userId,
    actorTokenId: by.kind === "token" ? by.tokenId : null,
    origin: by.kind === "server" ? "server" : "api",
    action: input.action,
    targetType: input.target.type,
    targetId: input.target.id,
    detail: stripSecrets(input.detail ?? {}) as Record<string, unknown>,
    ip: input.ip ?? null,
    createdAt: new Date(), // JS clock, millisecond precision, so a cursor round-trips exactly
  });
  return id;
}

export interface ListAuditQuery {
  organisationId: string;
  /** Only events of these projects (a project admin's, or a limited token's); null for every event, including those of no project. */
  projectIds?: readonly string[] | null;
  projectId?: string;
  actorType?: "user" | "token" | "server";
  actorUserId?: string;
  actorTokenId?: string;
  /** One action, or a prefix ending in a dot. */
  action?: string;
  targetType?: string;
  targetId?: string;
  since?: Date;
  until?: Date;
  /** The address is the owner's alone. */
  withIp?: boolean;
  limit: number;
  cursor?: string;
}

// A name for the target, from what the event recorded: no query per row.
const labelOf = (detail: Record<string, unknown>): string | null => {
  const v = detail.name ?? detail.slug ?? detail.hostname ?? detail.key;
  return typeof v === "string" ? v : null;
};

/** Newest first. `nextCursor` is null on the last page. */
export async function listAudit(db: DbOrTx, q: ListAuditQuery): Promise<{ items: AuditEvent[]; nextCursor: string | null }> {
  const where: (SQL | undefined)[] = [eq(auditEvent.organisationId, q.organisationId)];
  if (q.projectIds) where.push(q.projectIds.length ? inArray(auditEvent.projectId, [...q.projectIds]) : sql`false`);
  if (q.projectId) where.push(eq(auditEvent.projectId, q.projectId));
  if (q.actorType === "server") where.push(eq(auditEvent.origin, "server"));
  else if (q.actorType) where.push(eq(auditEvent.actorType, q.actorType), eq(auditEvent.origin, "api"));
  if (q.actorUserId) where.push(eq(auditEvent.actorUserId, q.actorUserId));
  if (q.actorTokenId) where.push(eq(auditEvent.actorTokenId, q.actorTokenId));
  if (q.action?.endsWith(".")) where.push(like(auditEvent.action, `${q.action.replace(/[\\%_]/g, "\\$&")}%`));
  else if (q.action) where.push(eq(auditEvent.action, q.action));
  if (q.targetType) where.push(eq(auditEvent.targetType, q.targetType));
  if (q.targetId) where.push(eq(auditEvent.targetId, q.targetId));
  if (q.since) where.push(gte(auditEvent.createdAt, q.since));
  if (q.until) where.push(lt(auditEvent.createdAt, q.until));
  where.push(afterCursor(auditEvent.createdAt, auditEvent.id, q.cursor));
  const found = await db.select({ e: auditEvent, slug: project.slug }).from(auditEvent)
    .leftJoin(project, eq(project.id, auditEvent.projectId))
    .where(and(...where)).orderBy(desc(auditEvent.createdAt), desc(auditEvent.id)).limit(q.limit + 1);
  const slugs = new Map(found.map((f) => [f.e.id, f.slug]));
  const rows = found.map((f) => f.e);
  const actors = await loadActorLabels(db, rows);
  return pageOfRows(rows, q.limit, (r): AuditEvent => {
    const detail = r.detail as AuditEvent["detail"];
    return {
      id: r.id as AuditEvent["id"],
      organisationId: r.organisationId as AuditEvent["organisationId"],
      createdAt: r.createdAt.toISOString(),
      actor: toActor(r, actors),
      origin: r.origin,
      action: r.action,
      project: r.projectId ? { id: r.projectId as NonNullable<AuditEvent["project"]>["id"], slug: slugs.get(r.id) ?? null } : null,
      target: r.targetType && r.targetId ? { type: r.targetType, id: r.targetId, label: labelOf(detail) } : null,
      detail,
      ip: q.withIp ? r.ip : null,
    };
  });
}
