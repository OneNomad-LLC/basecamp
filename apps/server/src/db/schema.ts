import { sql } from "drizzle-orm";
import {
  bigint,
  date,
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  smallint,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import type { AppSource, PreviewBranches, StoredBuildSettings } from "@onenomad/schema/entities/app";
import type { StoredFailure, DeploymentStatus, StoredStep } from "@onenomad/schema/entities/deployment";
import type { EnvironmentKind } from "@onenomad/schema/entities/environment";
import type { FirewallCondition, FirewallRateLimit } from "@onenomad/schema/entities/firewall";
import type { RolloutStage, RolloutStatus } from "@onenomad/schema/entities/rollout";
import type { FlagRollout, FlagRule, FlagType, FlagVariant } from "@onenomad/schema/flags/evaluate";
import type { ProjectRole } from "@onenomad/schema/entities/project-role";
import type { ProtectionMethod, ProtectionMode } from "@onenomad/schema/entities/protection";
import type { ServerStatus } from "@onenomad/schema/entities/server";
import type { TokenScope } from "@onenomad/schema/entities/token";

// Conventions: ids are the text ids from newId(); every table carries organisation_id; timestamps are timestamptz.
// shortcut: organisation_id is not tied to the parent's organisation by a composite key, so the service layer must
// copy it from the parent. Upgrade when a second organisation can exist.
// Organisation foreign keys use the default NO ACTION: an organisation is never deleted while it has data.

// Millisecond precision: list cursors carry milliseconds, so a microsecond default would let a row slip between pages.
const createdAt = () => timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow();
const tstz = (name: string) => timestamp(name, { withTimezone: true });
const orgId = () => text("organisation_id").notNull().references(() => organisation.id);

export const organisation = pgTable("organisation", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  createdAt: createdAt(),
});

export const server = pgTable("server", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  address: text("address").notNull(),
  wildcardDomain: text("wildcard_domain"),
  status: text("status").$type<ServerStatus>().notNull().default("online"),
  createdAt: createdAt(),
}, (t) => [index("server_org_idx").on(t.organisationId)]);

export const user = pgTable("user", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  email: text("email").notNull(),
  passwordHash: text("password_hash").notNull(), // argon2 hash, never the password
  twoFactorSecret: text("two_factor_secret"), // encrypted at rest; null until set up
  twoFactorEnabled: boolean("two_factor_enabled").notNull().default(false), // true once the first code is confirmed
  twoFactorPendingSecret: text("two_factor_pending_secret"), // encrypted; a secret made by "start" that no code has confirmed yet
  twoFactorLastStep: integer("two_factor_last_step"), // the 30-second step of the last code accepted: a code is never accepted twice
  twoFactorFailures: integer("two_factor_failures").notNull().default(0), // wrong codes in a row; 10 lock it
  twoFactorLockedUntil: tstz("two_factor_locked_until"),
  isOwner: boolean("is_owner").notNull().default(false),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("user_org_email_uq").on(t.organisationId, t.email)]);

// Two-factor recovery codes: only the hash is kept, and a code works once (used_at).
export const recoveryCode = pgTable("recovery_code", {
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  codeHash: text("code_hash").notNull(),
  createdAt: createdAt(),
  usedAt: tstz("used_at"),
}, (t) => [primaryKey({ columns: [t.userId, t.codeHash] })]);

export const project = pgTable("project", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  // Deployment protection (task 10.2): what the edge gate asks of visitors. `off`, `previews` or `all`; a project from before it stays `off`. The password is an Argon2id hash.
  protectionMode: text("protection_mode").$type<ProtectionMode>().notNull().default("off"),
  protectionMethod: text("protection_method").$type<ProtectionMethod>().notNull().default("signin"),
  protectionPasswordHash: text("protection_password_hash"),
  protectionUpdatedAt: timestamp("protection_updated_at", { withTimezone: true, precision: 3 }),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("project_org_slug_uq").on(t.organisationId, t.slug)]);

export const projectMember = pgTable("project_member", {
  organisationId: orgId(),
  projectId: text("project_id").notNull().references(() => project.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  role: text("role").$type<ProjectRole>().notNull(),
  createdAt: createdAt(),
}, (t) => [
  primaryKey({ columns: [t.projectId, t.userId] }),
  index("project_member_org_idx").on(t.organisationId),
  index("project_member_user_idx").on(t.userId),
]);

export const app = pgTable("app", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  projectId: text("project_id").notNull().references(() => project.id, { onDelete: "cascade" }),
  serverId: text("server_id").notNull().references(() => server.id), // a server with apps cannot be deleted
  name: text("name").notNull(),
  slug: text("slug").notNull(), // not in the public App shape; the service derives it from the name
  source: jsonb("source").$type<AppSource>().notNull(),
  buildSettings: jsonb("build_settings").$type<StoredBuildSettings>().notNull(),
  port: integer("port").notNull().default(3000),
  healthCheckPath: text("health_check_path").notNull().default("/"),
  cpuLimit: doublePrecision("cpu_limit").notNull().default(1), // cores
  memoryLimitMb: integer("memory_limit_mb").notNull().default(512),
  // Whether a pull request from a fork gets a preview (task 2.10). Off: a fork's build could read the preview variables.
  previewsFromForks: boolean("previews_from_forks").notNull().default(false),
  // Which branches other than production get a preview from a push or a pull request (patterns: schema/entities/app.ts). Empty patterns: every branch.
  // Whether a push to the production branch deploys it (GitHub apps). Off: only a sync or a redeploy does.
  deployOnPush: boolean("deploy_on_push").notNull().default(true),
  previewBranches: jsonb("preview_branches").$type<PreviewBranches>().notNull().default({ enabled: true, patterns: [] }),
  // Next.js skew protection (task 5.3): minutes the previous version keeps running after a switch. 0: off.
  skewProtectionMinutes: integer("skew_protection_minutes").notNull().default(60),
  rollbackVersionsKept: integer("rollback_versions_kept").notNull().default(10),
  // Speed Insights (task 9.3): on, the app's Caddy routes send /_basecamp/insights/* to the server, and the intake takes reports for the app.
  insightsEnabled: boolean("insights_enabled").notNull().default(false),
  // Rolling releases (task 10.5): on, a production deploy goes out in these stages instead of switching all traffic at once. Off by default.
  rolloutEnabled: boolean("rollout_enabled").notNull().default(false),
  rolloutAutoAdvance: boolean("rollout_auto_advance").notNull().default(true),
  rolloutStages: jsonb("rollout_stages").$type<RolloutStage[]>().notNull().default([{ percent: 10, waitMinutes: 5 }, { percent: 50, waitMinutes: 5 }]),
  // Web Analytics (task 10.6): on, the intake takes page views for the app (analytics/intake.ts). Separate from Speed Insights.
  analyticsEnabled: boolean("analytics_enabled").notNull().default(false),
  createdAt: createdAt(),
}, (t) => [
  uniqueIndex("app_project_slug_uq").on(t.projectId, t.slug),
  index("app_org_idx").on(t.organisationId),
  index("app_server_idx").on(t.serverId),
]);

export const environment = pgTable("environment", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  appId: text("app_id").notNull().references(() => app.id, { onDelete: "cascade" }),
  kind: text("kind").$type<EnvironmentKind>().notNull(),
  branch: text("branch"), // null for production of an upload-only app
  // The pull request a preview was made for (task 2.10): where its comment goes. Null for production and for a branch with no pull request.
  pullRequestNumber: integer("pull_request_number"),
  createdAt: createdAt(),
}, (t) => [
  uniqueIndex("environment_app_kind_branch_uq").on(t.appId, t.kind, sql`coalesce(${t.branch}, '')`),
  index("environment_org_idx").on(t.organisationId),
]);

export const token = pgTable("token", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  tokenHash: text("token_hash").notNull(), // hash of the secret; the secret itself is never stored
  scopes: text("scopes").array().$type<TokenScope[]>().notNull(),
  projectIds: text("project_ids").array(), // null means every project the user can reach
  createdFrom: text("created_from").$type<"api" | "server">().notNull(),
  // The token that made this one (with `tokens:manage`), null when a person or the server did: revoking a token revokes what it made (auth/tokens.ts).
  // No foreign key: a token row is only ever deleted with its user, and both are that user's.
  createdByTokenId: text("created_by_token_id"),
  createdAt: createdAt(),
  lastUsedAt: tstz("last_used_at"),
  expiresAt: tstz("expires_at"),
  revokedAt: tstz("revoked_at"),
}, (t) => [
  uniqueIndex("token_hash_uq").on(t.tokenHash),
  index("token_org_idx").on(t.organisationId),
  index("token_user_idx").on(t.userId),
]);

export const session = pgTable("session", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull(), // hash of the cookie value
  createdAt: createdAt(),
  expiresAt: tstz("expires_at").notNull(),
  lastUsedAt: tstz("last_used_at"),
  revokedAt: tstz("revoked_at"),
}, (t) => [
  uniqueIndex("session_token_hash_uq").on(t.tokenHash),
  index("session_org_idx").on(t.organisationId),
  index("session_user_idx").on(t.userId),
]);

// The organisation row must exist before a link is made (create it at install); completing setup renames it.
export const setupLink = pgTable("setup_link", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  tokenHash: text("token_hash").notNull(),
  createdFrom: text("created_from").$type<"api" | "server">().notNull(),
  createdAt: createdAt(),
  expiresAt: tstz("expires_at").notNull(),
  usedAt: tstz("used_at"), // set once; a link works once
}, (t) => [
  uniqueIndex("setup_link_token_hash_uq").on(t.tokenHash),
  index("setup_link_org_idx").on(t.organisationId),
]);

// An invite link (F2): single use, seven days, revocable. `projects` is [{ projectId, role }]; a project deleted since is skipped when the link is used.
export const invite = pgTable("invite", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  email: text("email").notNull(), // trimmed, lower case
  tokenHash: text("token_hash").notNull(), // hash of the secret in the link; the secret itself is never stored
  projects: jsonb("projects").$type<{ projectId: string; role: ProjectRole }[]>().notNull(),
  createdByUserId: text("created_by_user_id").references(() => user.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  expiresAt: tstz("expires_at").notNull(),
  usedAt: tstz("used_at"), // set once; a link works once
  revokedAt: tstz("revoked_at"),
}, (t) => [
  uniqueIndex("invite_token_hash_uq").on(t.tokenHash),
  index("invite_org_idx").on(t.organisationId),
]);

export const sourceUpload = pgTable("source_upload", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  appId: text("app_id").notNull().references(() => app.id, { onDelete: "cascade" }),
  uploadedByUserId: text("uploaded_by_user_id").references(() => user.id, { onDelete: "set null" }),
  uploadedByTokenId: text("uploaded_by_token_id").references(() => token.id, { onDelete: "set null" }),
  storagePath: text("storage_path").notNull(), // where the archive or its unpacked tree lives on the server
  sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
  sha256: text("sha256"),
  createdAt: createdAt(),
}, (t) => [index("source_upload_org_idx").on(t.organisationId), index("source_upload_app_idx").on(t.appId)]);

// A variable of an app, for production or for every preview. `value` is the plain text, or for a secret the crypto.ts form (v1:...): never the plaintext.
export const envVar = pgTable("env_var", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  appId: text("app_id").notNull().references(() => app.id, { onDelete: "cascade" }),
  kind: text("kind").$type<EnvironmentKind>().notNull(),
  key: text("key").notNull(),
  // The git branch a preview variable is for; null is the general variable (and always null for production).
  branch: text("branch"),
  value: text("value").notNull(),
  secret: boolean("secret").notNull().default(false),
  createdAt: createdAt(),
  updatedAt: timestamp("updated_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
  // Who changed it last, as on a deployment.
  actorType: text("actor_type").$type<"user" | "token">().notNull(),
  actorUserId: text("actor_user_id").references(() => user.id, { onDelete: "set null" }),
  actorTokenId: text("actor_token_id").references(() => token.id, { onDelete: "set null" }),
}, (t) => [
  // "No branch" is its own value (the platform's Postgres is 17; NULLS NOT DISTINCT needs 15).
  unique("env_var_app_kind_key_branch_uq").on(t.appId, t.kind, t.key, t.branch).nullsNotDistinct(),
  index("env_var_org_idx").on(t.organisationId),
]);

// A variable set once for the account and linked to projects (shared_env_var_project): every app of a linked project gets it at deploy
// unless it has its own of that name. Stored as env_var is: `value` is the plain text, or for a secret the crypto.ts form.
export const sharedEnvVar = pgTable("shared_env_var", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  key: text("key").notNull(),
  value: text("value").notNull(),
  secret: boolean("secret").notNull().default(false),
  environments: text("environments").array().$type<EnvironmentKind[]>().notNull(),
  createdAt: createdAt(),
  updatedAt: timestamp("updated_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
  actorType: text("actor_type").$type<"user" | "token">().notNull(),
  actorUserId: text("actor_user_id").references(() => user.id, { onDelete: "set null" }),
  actorTokenId: text("actor_token_id").references(() => token.id, { onDelete: "set null" }),
}, (t) => [uniqueIndex("shared_env_var_org_key_uq").on(t.organisationId, t.key)]);

export const sharedEnvVarProject = pgTable("shared_env_var_project", {
  variableId: text("variable_id").notNull().references(() => sharedEnvVar.id, { onDelete: "cascade" }),
  projectId: text("project_id").notNull().references(() => project.id, { onDelete: "cascade" }),
}, (t) => [primaryKey({ columns: [t.variableId, t.projectId] }), index("shared_env_var_project_project_idx").on(t.projectId)]);

// A custom domain of an app's production environment. The hostname is unique across the install: one name serves one app.
export const domain = pgTable("domain", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  appId: text("app_id").notNull().references(() => app.id, { onDelete: "cascade" }),
  hostname: text("hostname").notNull(), // lowercase ASCII, as the schema package's hostnameSchema makes it
  status: text("status").$type<"pending" | "verified">().notNull().default("pending"),
  verifiedAt: timestamp("verified_at", { withTimezone: true, precision: 3 }),
  // A domain either serves the app or redirects to another domain of the same app (null: it serves). The target is a hostname, not an id, as it is
  // shown and sent; the API keeps it a domain of the same app that serves it (no chains), and refuses to remove one that others redirect to.
  redirectTo: text("redirect_to"),
  redirectStatus: integer("redirect_status"),
  // The git branch whose preview the domain serves (Vercel's Git branch setting); null serves production. A redirect shares its target's branch.
  branch: text("branch"),
  // The last DNS check (11.3), by the background checker or by hand. `misconfiguredSince` is set while a verified domain's DNS no longer points here.
  lastCheckedAt: tstz("last_checked_at"),
  lastCheckPassed: boolean("last_check_passed"),
  lastCheckFound: jsonb("last_check_found").$type<string[]>().notNull().default([]),
  lastCheckMessage: text("last_check_message"),
  misconfiguredSince: tstz("misconfigured_since"),
  createdAt: createdAt(),
}, (t) => [
  uniqueIndex("domain_hostname_uq").on(t.hostname),
  index("domain_app_idx").on(t.appId),
  index("domain_org_idx").on(t.organisationId),
]);

export const deployment = pgTable("deployment", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  appId: text("app_id").notNull().references(() => app.id, { onDelete: "cascade" }),
  environmentId: text("environment_id").notNull().references(() => environment.id, { onDelete: "cascade" }),
  ref: text("ref").notNull(), // commit SHA or upload reference
  // The commit a git deployment was built from (task 2.8): all null for an uploaded folder. `commitMessage` is its first line; `commitAuthor` a login or name.
  commitSha: text("commit_sha"),
  commitMessage: text("commit_message"),
  commitAuthor: text("commit_author"),
  repository: text("repository"), // owner/name when it was deployed
  sourceUploadId: text("source_upload_id").references(() => sourceUpload.id, { onDelete: "set null" }),
  image: text("image"), // image tag; set once the build produces one
  status: text("status").$type<DeploymentStatus>().notNull(),
  steps: jsonb("steps").$type<StoredStep[]>().notNull().default([]),
  failure: jsonb("failure").$type<StoredFailure>(),
  // What a rollback needs besides the image: the app settings (port, health path, limits, start command) at deploy time.
  configSnapshot: jsonb("config_snapshot").$type<Record<string, unknown>>(),
  // The environment variables this deployment was built and runs with, read once when its build starts (task 2.3).
  // `envSnapshot` is the whole set, encrypted (crypto.ts): plain values are in it too, so it is never stored in clear.
  // `envHash` is the set's HMAC (env-vars.ts) and the only part the API shows. Both null for a deployment from before variables.
  envHash: text("env_hash"),
  envSnapshot: text("env_snapshot"),
  actorType: text("actor_type").$type<"user" | "token">().notNull(),
  actorUserId: text("actor_user_id").references(() => user.id, { onDelete: "set null" }),
  actorTokenId: text("actor_token_id").references(() => token.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  startedAt: tstz("started_at"),
  finishedAt: tstz("finished_at"),
  // Skew protection (task 5.3): a superseded deployment whose container keeps running until this time, for browser tabs opened on it.
  // At most one per environment. Null: nothing is kept (the usual grace period applies).
  keptUntil: tstz("kept_until"),
}, (t) => [
  index("deployment_env_created_idx").on(t.environmentId, t.createdAt.desc()),
  index("deployment_app_idx").on(t.appId),
  index("deployment_org_idx").on(t.organisationId),
  // At most one live deployment per environment: mark the old one superseded before the new one live.
  uniqueIndex("deployment_one_live_uq").on(t.environmentId).where(sql`${t.status} = 'live'`),
]);

// Append-only: a trigger (migration 0001) rejects delete, truncate and any update except nulling project_id.
// No foreign keys on actor ids, so deleting a user or token neither blocks nor rewrites history.
export const auditEvent = pgTable("audit_event", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  // Plain text, no foreign key: the event outlives its project, and the table refuses every change (a cascade or SET NULL would be one).
  projectId: text("project_id"),
  actorType: text("actor_type").$type<"user" | "token">().notNull(),
  // Null for an attempt nobody was signed in for (a failed sign-in).
  actorUserId: text("actor_user_id"),
  actorTokenId: text("actor_token_id"),
  origin: text("origin").$type<"api" | "server">().notNull(),
  action: text("action").notNull(),
  targetType: text("target_type"),
  targetId: text("target_id"),
  detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
  ip: text("ip"),
  createdAt: createdAt(),
}, (t) => [
  index("audit_event_org_created_idx").on(t.organisationId, t.createdAt.desc()),
  index("audit_event_project_created_idx").on(t.projectId, t.createdAt.desc()),
  check("audit_event_actor_ck", sql`${t.actorType} = 'user' or (${t.actorType} = 'token' and ${t.actorTokenId} is not null)`),
]);

export const job = pgTable("job", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  type: text("type").notNull(), // handler name: build, deploy, rollback
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
  status: text("status").$type<"queued" | "running" | "succeeded" | "failed">().notNull().default("queued"),
  concurrencyGroup: text("concurrency_group"), // jobs in one group share a limit, for example "build"
  attempts: integer("attempts").notNull().default(0),
  maxAttempts: integer("max_attempts").notNull().default(1),
  runAfter: tstz("run_after").notNull().defaultNow(), // not before this time: a job enqueued for later (a retry requeues at once)
  claimedBy: text("claimed_by"), // worker id
  claimedAt: tstz("claimed_at"),
  lastError: text("last_error"),
  createdAt: createdAt(),
  startedAt: tstz("started_at"),
  finishedAt: tstz("finished_at"),
}, (t) => [
  // Claim with: select ... where status = 'queued' and run_after <= now() order by created_at for update skip locked limit 1.
  index("job_status_run_after_idx").on(t.status, t.runAfter),
  index("job_group_status_idx").on(t.concurrencyGroup, t.status),
  index("job_org_idx").on(t.organisationId),
]);

// This install's own GitHub App (F5), one per organisation in v1. Every credential is in the crypto.ts form (v1:...): never plaintext.
export const gitConnection = pgTable("git_connection", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  githubAppId: text("github_app_id").notNull(),
  slug: text("slug").notNull(),
  name: text("name").notNull(),
  htmlUrl: text("html_url").notNull(),
  // Who owns the app on GitHub: where its settings are (a user or an organisation).
  ownerLogin: text("owner_login").notNull(),
  ownerType: text("owner_type").notNull(),
  clientId: text("client_id").notNull(),
  clientSecret: text("client_secret").notNull(),
  webhookSecret: text("webhook_secret").notNull(),
  privateKey: text("private_key").notNull(),
  createdByUserId: text("created_by_user_id").references(() => user.id, { onDelete: "set null" }),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("git_connection_org_uq").on(t.organisationId)]);

// Where the app is installed on GitHub.
export const gitInstallation = pgTable("git_installation", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  connectionId: text("connection_id").notNull().references(() => gitConnection.id, { onDelete: "cascade" }),
  installationId: bigint("installation_id", { mode: "number" }).notNull(),
  accountLogin: text("account_login").notNull(),
  accountType: text("account_type").notNull(),
  repositorySelection: text("repository_selection").$type<"all" | "selected">().notNull(),
  // Set when GitHub says the installation was deleted (task 2.10). The row stays so an app can say why it cannot be synced.
  removedAt: tstz("removed_at"),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("git_installation_conn_uq").on(t.connectionId, t.installationId), index("git_installation_org_idx").on(t.organisationId)]);

// A started manifest flow: the hash of the `state` handed to the browser, the owner it was handed to, and when it stops working. Deleted when used.
export const githubManifestState = pgTable("github_manifest_state", {
  stateHash: text("state_hash").primaryKey(),
  organisationId: orgId(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  expiresAt: tstz("expires_at").notNull(),
  createdAt: createdAt(),
});

// The webhook deliveries already received (task 2.10), by GitHub's delivery id: a redelivery is answered and ignored. Pruned after a week.
export const githubDelivery = pgTable("github_delivery", {
  id: text("id").primaryKey(),
  event: text("event").notNull(),
  createdAt: createdAt(), // when it arrived
}, (t) => [index("github_delivery_created_idx").on(t.createdAt)]);

// Cron jobs (F15, task 5.4). A schedule calls a path on the app's live production version.
export const cronJob = pgTable("cron_job", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  appId: text("app_id").notNull().references(() => app.id, { onDelete: "cascade" }),
  schedule: text("schedule").notNull(), // 5-field expression, as given
  timeZone: text("time_zone").notNull().default("UTC"),
  path: text("path").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  source: text("source").$type<"api" | "vercel.json">().notNull().default("api"),
  timeoutSeconds: integer("timeout_seconds").notNull().default(60),
  // When the scheduler calls it next. Null while disabled. The scheduler moves it before it calls, so a job is never claimed twice.
  nextRunAt: tstz("next_run_at"),
  createdAt: createdAt(),
  updatedAt: timestamp("updated_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
  actorType: text("actor_type").$type<"user" | "token">().notNull(),
  actorUserId: text("actor_user_id").references(() => user.id, { onDelete: "set null" }),
  actorTokenId: text("actor_token_id").references(() => token.id, { onDelete: "set null" }),
}, (t) => [
  index("cron_job_app_idx").on(t.appId),
  index("cron_job_due_idx").on(t.nextRunAt).where(sql`${t.enabled}`),
  index("cron_job_org_idx").on(t.organisationId),
]);

// One row per call, skipped call or missed call. `created_at` is when the row was made (the page cursor) and what retention counts from.
export const cronRun = pgTable("cron_run", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  jobId: text("job_id").notNull().references(() => cronJob.id, { onDelete: "cascade" }),
  scheduledFor: timestamp("scheduled_for", { withTimezone: true, precision: 3 }).notNull(),
  startedAt: timestamp("started_at", { withTimezone: true, precision: 3 }).notNull(),
  finishedAt: timestamp("finished_at", { withTimezone: true, precision: 3 }),
  durationMs: integer("duration_ms"),
  statusCode: integer("status_code"),
  outcome: text("outcome").notNull(), // running, succeeded, failed, timed_out, skipped, missed
  error: text("error"),
  trigger: text("trigger").$type<"schedule" | "manual">().notNull(),
  createdAt: createdAt(),
}, (t) => [
  index("cron_run_job_created_idx").on(t.jobId, t.createdAt.desc()),
  index("cron_run_created_idx").on(t.createdAt),
  // One run in progress per job: the database, not the scheduler's memory, says "no overlapping runs".
  uniqueIndex("cron_run_one_running_uq").on(t.jobId).where(sql`${t.outcome} = 'running'`),
]);

// The app's secret, in the crypto.ts form (v1:...). Made with the app's first job. It is not an env_var row: the user's variables stay theirs.
export const cronSecret = pgTable("cron_secret", {
  appId: text("app_id").primaryKey().references(() => app.id, { onDelete: "cascade" }),
  organisationId: orgId(),
  secret: text("secret").notNull(),
  createdAt: createdAt(),
  rotatedAt: tstz("rotated_at"),
}, (t) => [index("cron_secret_org_idx").on(t.organisationId)]);

// Feature flags (task 8.5). A flag belongs to a project; its settings per environment kind are in flag_environment. Archiving keeps the row (and the slug).
export const flag = pgTable("flag", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  projectId: text("project_id").notNull().references(() => project.id, { onDelete: "cascade" }),
  slug: text("slug").notNull(),
  description: text("description").notNull().default(""),
  type: text("type").$type<FlagType>().notNull(),
  variants: jsonb("variants").$type<FlagVariant[]>().notNull(),
  archivedAt: tstz("archived_at"),
  createdAt: createdAt(),
  updatedAt: timestamp("updated_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("flag_project_slug_uq").on(t.projectId, t.slug),
  index("flag_org_idx").on(t.organisationId),
]);

export const flagEnvironment = pgTable("flag_environment", {
  flagId: text("flag_id").notNull().references(() => flag.id, { onDelete: "cascade" }),
  environment: text("environment").$type<EnvironmentKind>().notNull(),
  organisationId: orgId(),
  enabled: boolean("enabled").notNull().default(false),
  offVariant: text("off_variant").notNull(),
  fallthrough: text("fallthrough").notNull(),
  rules: jsonb("rules").$type<FlagRule[]>().notNull().default([]),
  rollout: jsonb("rollout").$type<FlagRollout | null>(),
  updatedAt: timestamp("updated_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.flagId, t.environment] }), index("flag_environment_org_idx").on(t.organisationId)]);

// The read-only token an app reads its flag definitions with, one per app and environment kind. `secret` is in the crypto.ts form so deploys can inject it (task 8.6);
// `token_hash` (sha256 of the token) is what a request is looked up by, so a request never decrypts anything.
export const flagToken = pgTable("flag_token", {
  appId: text("app_id").notNull().references(() => app.id, { onDelete: "cascade" }),
  environment: text("environment").$type<EnvironmentKind>().notNull(),
  organisationId: orgId(),
  projectId: text("project_id").notNull().references(() => project.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull(),
  secret: text("secret").notNull(),
  createdAt: createdAt(),
  rotatedAt: tstz("rotated_at"),
}, (t) => [primaryKey({ columns: [t.appId, t.environment] }), uniqueIndex("flag_token_hash_uq").on(t.tokenHash), index("flag_token_org_idx").on(t.organisationId)]);

// Which server process runs the scheduler. A process takes the row when it is free or expired and renews it each tick, so a second
// server process would wait. Version 1 has one process; the lease is what makes a second safe.
export const schedulerLease = pgTable("scheduler_lease", {
  name: text("name").primaryKey(),
  holder: text("holder").notNull(),
  expiresAt: tstz("expires_at").notNull(),
});

// Things that happened which a person may want to hear about. Task 7.x reads the rows with `handled_at` null and sends them.
// `subject_id` is the row it is about (a cron run); `detail` is short facts, never a secret.
export const appEvent = pgTable("app_event", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  projectId: text("project_id").references(() => project.id, { onDelete: "cascade" }), // null: about the server (backup.failed of the platform's database)
  appId: text("app_id").references(() => app.id, { onDelete: "cascade" }),
  type: text("type").notNull(), // cron.failed, backup.failed
  subjectId: text("subject_id"),
  detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: createdAt(),
  handledAt: tstz("handled_at"),
}, (t) => [
  index("app_event_unhandled_idx").on(t.createdAt).where(sql`${t.handledAt} is null`),
  index("app_event_org_idx").on(t.organisationId),
]);

// A data service of the account (task 6.2, account-wide from 8.3): a Postgres container with its own volume, connected to apps in any project through
// service_attachment. `kind` is an open list (redis joins in 6.3). `slug` is unique in the organisation.
// `credentials` is encrypted with the install key: JSON of what the provisioner for the kind needs (database, user, password, and for Postgres the TLS certificate and key).
// `public_port` is the host port while public access is on, null otherwise. `status_reason` says why it is `failed`.
export const service = pgTable("service", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  kind: text("kind").notNull(),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  version: text("version").notNull(),
  status: text("status").notNull().default("creating"),
  statusReason: text("status_reason"),
  memoryMb: integer("memory_mb").notNull(),
  // Set at create time and never changed: it picks the image, and a volume never moves between images (collation).
  extensions: text("extensions").array().notNull().default([]),
  publicAccess: boolean("public_access").notNull().default(false),
  publicPort: integer("public_port"),
  credentials: text("credentials").notNull(),
  createdAt: createdAt(),
  updatedAt: timestamp("updated_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
  actorType: text("actor_type").$type<"user" | "token">().notNull(),
  actorUserId: text("actor_user_id").references(() => user.id, { onDelete: "set null" }),
  actorTokenId: text("actor_token_id").references(() => token.id, { onDelete: "set null" }),
}, (t) => [
  uniqueIndex("service_org_slug_uq").on(t.organisationId, t.slug),
  index("service_org_idx").on(t.organisationId),
]);

// Which apps get which service's connection string, as which variable. An app has one variable name once; a service may be attached to many apps.
export const serviceAttachment = pgTable("service_attachment", {
  serviceId: text("service_id").notNull().references(() => service.id, { onDelete: "cascade" }),
  appId: text("app_id").notNull().references(() => app.id, { onDelete: "cascade" }),
  organisationId: orgId(),
  variable: text("variable").notNull(),
  // Which of the app's environments get the variable (8.3), and whether it is a secret (hidden in the dashboard and the API).
  inProduction: boolean("in_production").notNull().default(true),
  inPreview: boolean("in_preview").notNull().default(true),
  sensitive: boolean("sensitive").notNull().default(true),
  createdAt: createdAt(),
}, (t) => [
  primaryKey({ columns: [t.serviceId, t.appId] }),
  uniqueIndex("service_attachment_app_variable_uq").on(t.appId, t.variable),
]);

// A backup (task 6.4): one dump of the platform's database (`kind` platform) or of a Postgres service. The file is `local_path` under the data folder,
// the same name with `.json` beside it says what it is (for a restore on a fresh server, which has no rows). `service_id` goes null when the service is
// deleted; `target` keeps its name. `remote_*` is the off-server copy: `none`, `uploaded` or `failed` (the local file is kept either way).
export const backup = pgTable("backup", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  kind: text("kind").notNull(),
  target: text("target").notNull(),
  serviceId: text("service_id").references(() => service.id, { onDelete: "set null" }),
  sourceVersion: text("source_version"),
  trigger: text("trigger").notNull(),
  status: text("status").notNull().default("running"),
  startedAt: timestamp("started_at", { withTimezone: true, precision: 3 }).notNull(),
  finishedAt: timestamp("finished_at", { withTimezone: true, precision: 3 }),
  sizeBytes: bigint("size_bytes", { mode: "number" }),
  localPath: text("local_path"),
  remoteStatus: text("remote_status").notNull().default("none"),
  remoteKey: text("remote_key"),
  remoteError: text("remote_error"),
  error: text("error"),
  createdAt: createdAt(),
}, (t) => [
  index("backup_org_created_idx").on(t.organisationId, t.createdAt),
  index("backup_service_idx").on(t.serviceId),
]);

// One row per organisation, made when the settings are first changed or the daily job first runs. `s3_secret` is encrypted with the install key.
// `last_day` is the server-time date the daily job last claimed, so it runs once a day even across restarts.
export const backupSetting = pgTable("backup_setting", {
  organisationId: text("organisation_id").primaryKey().references(() => organisation.id),
  dailyAt: text("daily_at").notNull().default("03:00"),
  keepDaily: integer("keep_daily").notNull().default(7),
  keepWeekly: integer("keep_weekly").notNull().default(4),
  lastDay: text("last_day"),
  s3Endpoint: text("s3_endpoint"),
  s3Region: text("s3_region"),
  s3Bucket: text("s3_bucket"),
  s3AccessKeyId: text("s3_access_key_id"),
  s3Secret: text("s3_secret"),
  s3Prefix: text("s3_prefix").notNull().default(""),
  // The install key under the owner's passphrase (backups/keyfile.ts), when the owner chose to keep a copy off the server. Never the passphrase, never the key.
  keyEnvelope: text("key_envelope"),
  updatedAt: timestamp("updated_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
});

// A bucket of the account (task 6.5, account-wide from 8.3): S3-compatible storage in the server's one Garage container, connected to apps in any project.
// `name` is unique in the organisation.
// `alias` is the bucket's global name in Garage (`nd-<random part of the id>`), the one apps and the public address use. `garage_id` is Garage's own id, set once it exists there.
// `max_size_mb` is the quota, null for none. `public` turns on Garage's website mode for the whole bucket.
export const bucket = pgTable("bucket", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  name: text("name").notNull(),
  alias: text("alias").notNull(),
  garageId: text("garage_id"),
  public: boolean("public").notNull().default(false),
  maxSizeMb: integer("max_size_mb"),
  status: text("status").notNull().default("creating"),
  statusReason: text("status_reason"),
  createdAt: createdAt(),
  updatedAt: timestamp("updated_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
  actorType: text("actor_type").$type<"user" | "token">().notNull(),
  actorUserId: text("actor_user_id").references(() => user.id, { onDelete: "set null" }),
  actorTokenId: text("actor_token_id").references(() => token.id, { onDelete: "set null" }),
}, (t) => [
  uniqueIndex("bucket_org_name_uq").on(t.organisationId, t.name),
  uniqueIndex("bucket_alias_uq").on(t.alias),
  index("bucket_org_idx").on(t.organisationId),
]);

// One Garage access key per bucket and app, with read and write on that bucket only. `secret` is encrypted with the install key.
// `prefix` is what the injected variables start with (S3_ENDPOINT, ...): an app has each prefix once.
export const bucketAttachment = pgTable("bucket_attachment", {
  bucketId: text("bucket_id").notNull().references(() => bucket.id, { onDelete: "cascade" }),
  appId: text("app_id").notNull().references(() => app.id, { onDelete: "cascade" }),
  organisationId: orgId(),
  prefix: text("prefix").notNull(),
  accessKeyId: text("access_key_id").notNull(),
  secret: text("secret").notNull(),
  // As service_attachment: which environments get the variables, and whether the connection settings are secrets (the access key and secret always are). Attachments made before 8.3 are not.
  inProduction: boolean("in_production").notNull().default(true),
  inPreview: boolean("in_preview").notNull().default(true),
  sensitive: boolean("sensitive").notNull().default(false),
  createdAt: createdAt(),
}, (t) => [
  primaryKey({ columns: [t.bucketId, t.appId] }),
  uniqueIndex("bucket_attachment_app_prefix_uq").on(t.appId, t.prefix),
]);

// Usage of an app's containers (task 7.4), one row per container per minute, kept a day. `cpu` is percent of one core; `net_*` and `blk_*` are the bytes
// moved in that minute (not the container's running totals). `disk` is null until the first 10-minute measurement. Not tied to the deployment row by key:
// deleting an app removes its samples, and a deployment pruned from history leaves its last day to age out.
export const usageSample = pgTable("usage_sample", {
  deploymentId: text("deployment_id").notNull(),
  at: tstz("at").notNull(), // the minute
  appId: text("app_id").notNull().references(() => app.id, { onDelete: "cascade" }),
  environmentId: text("environment_id").notNull().references(() => environment.id, { onDelete: "cascade" }),
  cpu: doublePrecision("cpu").notNull(),
  mem: bigint("mem", { mode: "number" }).notNull(),
  memLimit: bigint("mem_limit", { mode: "number" }).notNull(),
  netRx: bigint("net_rx", { mode: "number" }).notNull(),
  netTx: bigint("net_tx", { mode: "number" }).notNull(),
  blkR: bigint("blk_r", { mode: "number" }).notNull(),
  blkW: bigint("blk_w", { mode: "number" }).notNull(),
  disk: bigint("disk", { mode: "number" }),
}, (t) => [
  primaryKey({ columns: [t.deploymentId, t.at] }),
  index("usage_sample_app_at_idx").on(t.appId, t.at),
  index("usage_sample_at_idx").on(t.at),
]);

// The same per container per hour: averages, and the highest cpu and memory minute. Kept 7 days. `samples` is how many minutes it covers.
export const usageHourly = pgTable("usage_hourly", {
  deploymentId: text("deployment_id").notNull(),
  hour: tstz("hour").notNull(),
  appId: text("app_id").notNull().references(() => app.id, { onDelete: "cascade" }),
  environmentId: text("environment_id").notNull().references(() => environment.id, { onDelete: "cascade" }),
  samples: integer("samples").notNull(),
  cpuAvg: doublePrecision("cpu_avg").notNull(),
  cpuMax: doublePrecision("cpu_max").notNull(),
  memAvg: doublePrecision("mem_avg").notNull(),
  memMax: bigint("mem_max", { mode: "number" }).notNull(),
  memLimit: bigint("mem_limit", { mode: "number" }).notNull(),
  netRxAvg: doublePrecision("net_rx_avg").notNull(),
  netTxAvg: doublePrecision("net_tx_avg").notNull(),
  blkRAvg: doublePrecision("blk_r_avg").notNull(),
  blkWAvg: doublePrecision("blk_w_avg").notNull(),
  diskAvg: doublePrecision("disk_avg"),
}, (t) => [
  primaryKey({ columns: [t.deploymentId, t.hour] }),
  index("usage_hourly_app_hour_idx").on(t.appId, t.hour),
  index("usage_hourly_hour_idx").on(t.hour),
]);

// The server itself, one row a minute, kept 7 days. A week of minutes is about 10,000 rows, so no roll-up: the 7-day chart averages by the hour when read.
export const hostSample = pgTable("host_sample", {
  at: tstz("at").primaryKey(),
  cpu: doublePrecision("cpu").notNull(), // percent of all cores
  memUsed: bigint("mem_used", { mode: "number" }).notNull(),
  memTotal: bigint("mem_total", { mode: "number" }).notNull(),
  diskFree: bigint("disk_free", { mode: "number" }).notNull(),
  diskTotal: bigint("disk_total", { mode: "number" }).notNull(),
});

// Requests as the proxy saw them (task 9.1), one row per app, environment, minute, route and status class (1 to 5 for 1xx to 5xx, 0 for none), kept 7 days; the
// same per hour for 30 days. `hist` is the durations on the log scale of metrics/hist.ts, so rows add up and a percentile is read from the sum. `route` is the
// normalised path (metrics/parse.ts). Nothing about the visitor is in these rows.
export const requestMetric = pgTable("request_metric", {
  appId: text("app_id").notNull().references(() => app.id, { onDelete: "cascade" }),
  environmentId: text("environment_id").notNull().references(() => environment.id, { onDelete: "cascade" }),
  at: tstz("at").notNull(), // the minute
  route: text("route").notNull(),
  statusClass: smallint("status_class").notNull(),
  requests: integer("requests").notNull(),
  bytes: bigint("bytes", { mode: "number" }).notNull(),
  hist: jsonb("hist").$type<Record<string, number>>().notNull(),
}, (t) => [
  primaryKey({ name: "request_metric_pk", columns: [t.appId, t.environmentId, t.at, t.route, t.statusClass] }),
  index("request_metric_at_idx").on(t.at),
]);

export const requestMetricHourly = pgTable("request_metric_hourly", {
  appId: text("app_id").notNull().references(() => app.id, { onDelete: "cascade" }),
  environmentId: text("environment_id").notNull().references(() => environment.id, { onDelete: "cascade" }),
  hour: tstz("hour").notNull(),
  route: text("route").notNull(),
  statusClass: smallint("status_class").notNull(),
  requests: integer("requests").notNull(),
  bytes: bigint("bytes", { mode: "number" }).notNull(),
  hist: jsonb("hist").$type<Record<string, number>>().notNull(),
}, (t) => [
  primaryKey({ name: "request_metric_hourly_pk", columns: [t.appId, t.environmentId, t.hour, t.route, t.statusClass] }),
  index("request_metric_hourly_hour_idx").on(t.hour),
]);

// Where the server is in Caddy's access log: the file's inode and the byte offset of the first line not yet counted for good. A restart reads on from
// there. Minutes still open are held in memory and counted from their first line again, so a line is counted once.
export const requestLogCursor = pgTable("request_log_cursor", {
  name: text("name").primaryKey(),
  inode: text("inode").notNull(),
  offset: bigint("byte_offset", { mode: "number" }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
});

// Speed Insights (task 9.3). A report from one page view, kept 2 days, only so that the day's 75th percentile can be worked out exactly (insights/store.ts).
// What identifies a visitor is not here: no address, no user agent, no cookie. `route` is normalised (metrics/parse.ts); `deployment_id` is what the app's route
// served when the report arrived. Each vital may be null (INP needs an interaction).
export const insightSample = pgTable("insight_sample", {
  appId: text("app_id").notNull().references(() => app.id, { onDelete: "cascade" }),
  environmentId: text("environment_id").notNull().references(() => environment.id, { onDelete: "cascade" }),
  deploymentId: text("deployment_id").notNull().default(""),
  at: tstz("at").notNull(),
  route: text("route").notNull(),
  device: text("device").$type<"mobile" | "desktop">().notNull(),
  lcp: doublePrecision("lcp"),
  inp: doublePrecision("inp"),
  cls: doublePrecision("cls"),
  fcp: doublePrecision("fcp"),
  ttfb: doublePrecision("ttfb"),
}, (t) => [index("insight_sample_app_at_idx").on(t.appId, t.at), index("insight_sample_at_idx").on(t.at)]);

// The 75th percentile of each vital per app, environment, UTC day, route, device and deployment ('' when unknown), and the Real Experience Score they give. Kept 90 days.
export const insightDaily = pgTable("insight_daily", {
  appId: text("app_id").notNull().references(() => app.id, { onDelete: "cascade" }),
  environmentId: text("environment_id").notNull().references(() => environment.id, { onDelete: "cascade" }),
  day: date("day", { mode: "string" }).notNull(),
  route: text("route").notNull(),
  device: text("device").$type<"mobile" | "desktop">().notNull(),
  deploymentId: text("deployment_id").notNull().default(""),
  samples: integer("samples").notNull(),
  lcp: doublePrecision("lcp"),
  inp: doublePrecision("inp"),
  cls: doublePrecision("cls"),
  fcp: doublePrecision("fcp"),
  ttfb: doublePrecision("ttfb"),
  score: smallint("score"),
}, (t) => [
  primaryKey({ name: "insight_daily_pk", columns: [t.appId, t.environmentId, t.day, t.route, t.device, t.deploymentId] }),
  index("insight_daily_day_idx").on(t.day),
]);

// Web Analytics (task 10.6). A page view, kept 2 days, only so that each day can be worked out again (analytics/store.ts). What identifies a visitor is not here: no
// address, no user agent, no cookie; `visitor` is a hash that includes the day's salt, which is deleted after a day, so it cannot be traced back. `path` has no query;
// `referrer` is a host; empty strings mean none (direct, no UTM, country not known).
const analyticsDims = {
  path: text("path").notNull(),
  referrer: text("referrer").notNull().default(""),
  utmSource: text("utm_source").notNull().default(""),
  utmMedium: text("utm_medium").notNull().default(""),
  utmCampaign: text("utm_campaign").notNull().default(""),
  country: text("country").notNull().default(""),
  device: text("device").notNull(),
  browser: text("browser").notNull(),
  os: text("os").notNull(),
};
export const analyticsView = pgTable("analytics_view", {
  appId: text("app_id").notNull().references(() => app.id, { onDelete: "cascade" }),
  environmentId: text("environment_id").notNull().references(() => environment.id, { onDelete: "cascade" }),
  at: tstz("at").notNull(),
  visitor: text("visitor").notNull(),
  ...analyticsDims,
}, (t) => [index("analytics_view_app_at_idx").on(t.appId, t.at), index("analytics_view_at_idx").on(t.at)]);

// Per app, environment, UTC day and every combination of the dimensions: the views, the different visitors and those of them who viewed one page only (bounces).
// Visitors are counted inside one row, so adding rows together counts a visitor once for each row they are in (a visitor who saw two pages is in two rows): good for the lists of
// pages, referrers and UTM values, where a visitor is in one row of the list; the totals, the countries, devices, browsers and systems come from the two tables below.
export const analyticsDaily = pgTable("analytics_daily", {
  appId: text("app_id").notNull().references(() => app.id, { onDelete: "cascade" }),
  environmentId: text("environment_id").notNull().references(() => environment.id, { onDelete: "cascade" }),
  day: date("day", { mode: "string" }).notNull(),
  ...analyticsDims,
  views: integer("views").notNull(),
  visitors: integer("visitors").notNull(),
  bounces: integer("bounces").notNull(),
}, (t) => [
  primaryKey({ name: "analytics_daily_pk", columns: [t.appId, t.environmentId, t.day, t.path, t.referrer, t.utmSource, t.utmMedium, t.utmCampaign, t.country, t.device, t.browser, t.os] }),
  index("analytics_daily_day_idx").on(t.day),
]);

// The same per app, environment, UTC day and the four things that belong to the visitor (country, device, browser and system), whatever pages they saw: a visitor is in
// one row of a day, so the countries, devices, browsers and systems are exact, and so are the totals under a filter on them.
export const analyticsVisitorDaily = pgTable("analytics_visitor_daily", {
  appId: text("app_id").notNull().references(() => app.id, { onDelete: "cascade" }),
  environmentId: text("environment_id").notNull().references(() => environment.id, { onDelete: "cascade" }),
  day: date("day", { mode: "string" }).notNull(),
  country: text("country").notNull().default(""),
  device: text("device").notNull(),
  browser: text("browser").notNull(),
  os: text("os").notNull(),
  views: integer("views").notNull(),
  visitors: integer("visitors").notNull(),
  bounces: integer("bounces").notNull(),
}, (t) => [
  primaryKey({ name: "analytics_visitor_daily_pk", columns: [t.appId, t.environmentId, t.day, t.country, t.device, t.browser, t.os] }),
  index("analytics_visitor_daily_day_idx").on(t.day),
]);

// Exact figures for an app and environment per hour (grain 'hour', `at` the start of the UTC hour) and per day (grain 'day', `at` the start of the UTC day). Kept for as long as the app exists.
export const analyticsTotal = pgTable("analytics_total", {
  appId: text("app_id").notNull().references(() => app.id, { onDelete: "cascade" }),
  environmentId: text("environment_id").notNull().references(() => environment.id, { onDelete: "cascade" }),
  grain: text("grain").$type<"hour" | "day">().notNull(),
  at: tstz("at").notNull(),
  views: integer("views").notNull(),
  visitors: integer("visitors").notNull(),
  bounces: integer("bounces").notNull(),
}, (t) => [
  primaryKey({ name: "analytics_total_pk", columns: [t.appId, t.environmentId, t.grain, t.at] }),
  index("analytics_total_at_idx").on(t.at),
]);

// The salt of one UTC day, in the hash that makes a visitor. A day's row is deleted when the day is over (analytics/store.ts prune).
export const analyticsSalt = pgTable("analytics_salt", {
  day: date("day", { mode: "string" }).primaryKey(),
  salt: text("salt").notNull(),
});

// A place that hears about events (task 7.3, F24). `project_id` null: a server channel, which hears the events that belong to no project and every project's. `config` is encrypted with the
// install key: JSON `{ "url": ... }` for a webhook (the address carries a token) or `{ "to": [...] }` for email. `events` are the ones it is switched on for.
export const notificationChannel = pgTable("notification_channel", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  projectId: text("project_id").references(() => project.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  kind: text("kind").notNull(),
  format: text("format"),
  config: text("config").notNull(),
  events: text("events").array().notNull(),
  createdAt: createdAt(),
  updatedAt: timestamp("updated_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("notification_channel_name_uq").on(t.organisationId, sql`coalesce(${t.projectId}, '')`, t.name),
  index("notification_channel_project_idx").on(t.projectId),
]);

// One row per event and channel it went to: how many tries, and why the last failed (never the address). `pending` rows are retried at `next_attempt_at`.
export const notificationDelivery = pgTable("notification_delivery", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  channelId: text("channel_id").notNull().references(() => notificationChannel.id, { onDelete: "cascade" }),
  eventId: text("event_id").notNull().references(() => appEvent.id, { onDelete: "cascade" }),
  status: text("status").notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
  lastError: text("last_error"),
  createdAt: createdAt(),
  sentAt: tstz("sent_at"),
}, (t) => [
  uniqueIndex("notification_delivery_channel_event_uq").on(t.channelId, t.eventId),
  index("notification_delivery_pending_idx").on(t.nextAttemptAt).where(sql`${t.status} = 'pending'`),
  index("notification_delivery_event_idx").on(t.eventId),
]);

// The owner's switches for notifications: one row per organisation. `allow_private_webhook_targets` lets webhooks go to private and loopback addresses (a receiver on the LAN).
export const notificationSetting = pgTable("notification_setting", {
  organisationId: text("organisation_id").primaryKey().references(() => organisation.id),
  allowPrivateWebhookTargets: boolean("allow_private_webhook_targets").notNull().default(false),
  updatedAt: timestamp("updated_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
});

// What the email channels send through: one row per organisation, set by the owner. `password` is encrypted with the install key.
export const smtpSetting = pgTable("smtp_setting", {
  organisationId: text("organisation_id").primaryKey().references(() => organisation.id),
  host: text("host").notNull(),
  port: integer("port").notNull(),
  tls: text("tls").notNull(),
  username: text("username"),
  password: text("password"),
  fromAddress: text("from_address").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
});

// The server's own updates: the owner's two switches and what the last check of GitHub's releases found, one row per organisation.
// `releases` are those of the last check that worked (a failed one only writes `check_error`), newer than the version that ran then: readers
// filter by the version running now. `notified_version` is the breaking release the owner was last told is waiting, so it is said once.
export const serverUpdate = pgTable("server_update", {
  organisationId: text("organisation_id").primaryKey().references(() => organisation.id),
  checkAutomatically: boolean("check_automatically").notNull().default(true),
  updateAutomatically: boolean("update_automatically").notNull().default(false),
  checkedAt: timestamp("checked_at", { withTimezone: true, precision: 3 }),
  checkError: text("check_error"),
  releases: jsonb("releases").$type<{ version: string; publishedAt: string | null; notes: string; url: string; prerelease: boolean }[]>().notNull().default([]),
  notifiedVersion: text("notified_version"),
  updatedAt: timestamp("updated_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
});

// The app-down monitor's memory (task 7.3): consecutive failed probes of the live production version, and since when an announced outage has lasted
// (null: no open outage). It is in the database so a restart neither forgets an outage nor announces it twice.
export const appHealth = pgTable("app_health", {
  appId: text("app_id").primaryKey().references(() => app.id, { onDelete: "cascade" }),
  organisationId: orgId(),
  failures: integer("failures").notNull().default(0),
  downSince: tstz("down_since"),
  checkedAt: tstz("checked_at"),
});

// A log drain (task 10.8, Q-27): where an account sends its runtime, build and request lines. `config` is the destination as JSON, encrypted with the
// install key (its addresses, headers and keys); `signing_secret` is an HTTPS drain's HMAC secret, encrypted. `project_ids` empty means every project;
// an id of a deleted project stays in the list and matches nothing. The last five columns are the delivery status the dashboard shows.
export const logDrain = pgTable("log_drain", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  name: text("name").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  kind: text("kind").notNull(),
  config: text("config").notNull(),
  signingSecret: text("signing_secret"),
  projectIds: text("project_ids").array().notNull(),
  sources: text("sources").array().notNull(),
  environments: text("environments").array().notNull(),
  lastSuccessAt: tstz("last_success_at"),
  lastAttemptAt: tstz("last_attempt_at"),
  lastError: text("last_error"),
  sentLines: bigint("sent_lines", { mode: "number" }).notNull().default(0),
  droppedLines: bigint("dropped_lines", { mode: "number" }).notNull().default(0),
  createdAt: createdAt(),
  updatedAt: timestamp("updated_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
}, (t) => [uniqueIndex("log_drain_name_uq").on(t.organisationId, t.name)]);

// A DNS connection (task 12.1, phase 12): the account's link to a DNS provider. `credentials` is the provider and its token (or Porkbun's key pair) as JSON,
// encrypted with the install key. `zones` is what the token reached at the last check, kept so the connection list and the "a zone in two connections" rule
// need no call to the provider; `last_error` is that check's failure, in the provider's words and never the token.
export const dnsConnection = pgTable("dns_connection", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  name: text("name").notNull(),
  provider: text("provider").notNull(),
  credentials: text("credentials").notNull(),
  zones: jsonb("zones").$type<{ name: string; writable: boolean; note: string | null; servedElsewhere?: string | null }[]>().notNull().default([]),
  zonesCheckedAt: tstz("zones_checked_at"),
  lastError: text("last_error"),
  createdAt: createdAt(),
  updatedAt: timestamp("updated_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
}, (t) => [uniqueIndex("dns_connection_name_uq").on(t.organisationId, t.name)]);

// The provider records Basecamp made for a domain (task 12.3), so removing the domain removes those and never others. `provider_record_id` is the provider's own id; `name`, `type` and
// `value` are what was made, compared with what the provider holds at removal: a record changed since is left. Both parents cascade: a domain that is gone has nothing to remove,
// and a disconnected provider cannot be asked (its records stay where they are, as 12.1 says).
export const domainDnsRecord = pgTable("domain_dns_record", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  domainId: text("domain_id").notNull().references(() => domain.id, { onDelete: "cascade" }),
  connectionId: text("connection_id").notNull().references(() => dnsConnection.id, { onDelete: "cascade" }),
  zone: text("zone").notNull(),
  providerRecordId: text("provider_record_id").notNull(),
  name: text("name").notNull(), // relative to the zone: `@`, `www`, `*`
  type: text("type").notNull(),
  value: text("value").notNull(),
  createdAt: createdAt(),
}, (t) => [index("domain_dns_record_domain_idx").on(t.domainId)]);

// A project's firewall (task 10.3, Q-27). Rules run in `position` order (1 first; kept gap-free by the API). `conditions` and `rate_limit` are the shapes of
// @onenomad/schema/entities/firewall. The block list is checked before the rules; `firewall_setting` holds attack challenge mode.
export const firewallRule = pgTable("firewall_rule", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  projectId: text("project_id").notNull().references(() => project.id, { onDelete: "cascade" }),
  position: integer("position").notNull(),
  name: text("name").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  action: text("action").notNull(),
  conditions: jsonb("conditions").$type<FirewallCondition[]>().notNull(),
  rateLimit: jsonb("rate_limit").$type<FirewallRateLimit | null>(),
  createdAt: createdAt(),
  updatedAt: timestamp("updated_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
}, (t) => [index("firewall_rule_project_idx").on(t.projectId, t.position)]);

export const firewallBlock = pgTable("firewall_block", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  projectId: text("project_id").notNull().references(() => project.id, { onDelete: "cascade" }),
  value: text("value").notNull(), // an address or a CIDR range, as parseAddressOrRange keeps it
  note: text("note").notNull().default(""),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("firewall_block_project_value_uq").on(t.projectId, t.value)]);

export const firewallSetting = pgTable("firewall_setting", {
  projectId: text("project_id").primaryKey().references(() => project.id, { onDelete: "cascade" }),
  organisationId: orgId(),
  attackChallenge: boolean("attack_challenge").notNull().default(false),
  updatedAt: timestamp("updated_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
});

// What the firewall did, by minute, kept 7 days (firewall/counts.ts): one row per project, minute, what decided (a rule's id, or `block_list` or `attack_mode`; a rule
// since deleted keeps its row, so there is no foreign key) and action.
export const firewallCount = pgTable("firewall_count", {
  projectId: text("project_id").notNull().references(() => project.id, { onDelete: "cascade" }),
  at: tstz("at").notNull(),
  decidedBy: text("decided_by").notNull(),
  action: text("action").notNull(),
  count: integer("count").notNull(),
}, (t) => [
  primaryKey({ name: "firewall_count_pk", columns: [t.projectId, t.at, t.decidedBy, t.action] }),
  index("firewall_count_at_idx").on(t.at),
]);

// A rolling release (task 10.5): the new version and the one it replaces, both running, and where the release stands. The state is here, not in memory, so a restart
// carries on (the proxy's route is rebuilt from it). The stages are the app's at the start. `requests` and `errors` are the new version's in the current stage (the 5xx rule).
// `previous_deployment_id` has no foreign key: retention may delete that row, and the history stays. At most one release per environment is active (progressing or held).
export const rollout = pgTable("rollout", {
  id: text("id").primaryKey(),
  organisationId: orgId(),
  appId: text("app_id").notNull().references(() => app.id, { onDelete: "cascade" }),
  environmentId: text("environment_id").notNull().references(() => environment.id, { onDelete: "cascade" }),
  deploymentId: text("deployment_id").notNull(),
  previousDeploymentId: text("previous_deployment_id").notNull(),
  status: text("status").$type<RolloutStatus>().notNull(),
  stages: jsonb("stages").$type<RolloutStage[]>().notNull(),
  autoAdvance: boolean("auto_advance").notNull(),
  stageIndex: integer("stage_index").notNull().default(0),
  stageStartedAt: tstz("stage_started_at").notNull().defaultNow(),
  requests: integer("requests").notNull().default(0),
  errors: integer("errors").notNull().default(0),
  reason: text("reason"),
  createdAt: createdAt(),
  finishedAt: tstz("finished_at"),
}, (t) => [
  uniqueIndex("rollout_deployment_uq").on(t.deploymentId),
  uniqueIndex("rollout_one_active_uq").on(t.environmentId).where(sql`${t.status} in ('progressing', 'held')`),
  index("rollout_app_idx").on(t.appId, t.createdAt.desc()),
]);
