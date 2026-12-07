import { z } from "zod";
import { tokenScopes } from "./entities/token.ts";
import { diagnosisKinds, deploymentStepNames } from "./entities/deployment.ts";
import { projectRoles } from "./entities/project-role.ts";
import { openEnum } from "./open-enum.ts";

// What an error's `detail` holds, per code. A client that branches on a detail reads it through these shapes, not by
// guessing keys. The server builds every detail through `apiError`, which only accepts a `reason` listed here, so a
// reason cannot be emitted without being published. A `reason` is an open enum: a newer server may add one.
//
// Where a code stands for several situations (conflict, forbidden, not_found, rollback_target_unusable, upload_unsafe,
// validation_failed) the `reason` tells them apart; the `message` and `hint` stay the words to show a person.

const str = z.string();
const id = z.string().describe("An id, for example dep_...");

export const forbiddenReasons = [
  "cross_site", // a cookie request that did not come from the server's own pages
  "role_too_low", // the person's role on the project is below what the action needs (`needs` is the role)
  "owner_only", // only the owner may do it
  "person_only", // a token was used on a route for signed-in people (`needs` is "person")
  "token_only", // a browser session was used on a route that ends the calling token (`needs` is "token")
  "token_project_limit", // the token is limited to other projects
  "token_needs_all_projects", // a project-limited token cannot do an organisation-wide action
  "elevated_scope", // the scopes asked for are above what the person may hand out (`scopes`; `needs` is who may)
] as const;
export type ForbiddenReason = (typeof forbiddenReasons)[number];
/** Who or what the action needed: a project role, `owner`, `person` (a signed-in human), or the token limits above. */
export const forbiddenNeeds = [...projectRoles, "owner", "person", "token", "project", "unlimited_token"] as const;

export const conflictReasons = [
  "slug_taken", // a project or app with that slug exists (`slug`)
  "setup_finished", // the server already has an owner
  "setup_not_complete", // the server has no owner yet (the server-only command)
  "no_server", // the organisation has no server to run the app on
  "no_environment", // the app has no environment of the kind asked for (`environment`)
  "no_running_version", // the app has nothing running to read logs from
  "deployment_ended", // the deployment already ended, so it cannot be cancelled (`status`)
  "already_live", // a rollback to the deployment that is live now, or a sync whose latest commit is live (`liveDeploymentId`)
  "same_image", // a rollback to a deployment whose image the live one already runs
  "rollback_running", // the rollback is still starting (`status`): do not retry
  "rollback_not_switched", // the rollback ended without going live, for example because a newer deployment won (`status`)
  "domain_taken", // the name is already used by another app
  "domain_exists", // the name is already on this app
  "domain_redirect_target", // other domains redirect to this one, so it cannot be removed (`redirectedFrom`: their names)
  "source_removed", // a redeploy from an earlier deployment whose source is no longer kept (`deploymentId`)
  "github_connected", // GitHub is already connected: remove the connection before connecting again
  "not_github_source", // a sync of an app whose source is an upload, not a GitHub repository
  "github_access_lost", // GitHub no longer lets this server read the repository (the app was uninstalled or its access removed)
  "github_access_removed", // the GitHub App was uninstalled from the account that owns the repository
  "too_many_previews", // the app already has the most previews allowed (`limit`): remove one first
  "too_many_cron_jobs", // the app already has the most cron jobs allowed (`limit`): delete one first
  "not_a_preview", // the environment is production, which goes when the app is deleted
  "too_many_services", // the project already has the most data services allowed (`limit`): delete one first
  "service_attached", // the service is already attached to this app
  "variable_taken", // the app already gets a variable of that name from another service (`variable`)
  "service_busy", // the service is still being set up or changed (`status`): wait for it, then try again
  "too_many_buckets", // the project already has the most buckets allowed (`limit`): delete one first
  "bucket_exists", // the project already has a bucket of that name
  "bucket_attached", // the bucket is attached to apps (`apps`): detach them, or delete with force
  "bucket_already_attached", // the bucket is already attached to this app
  "bucket_prefix_taken", // the app already gets variables with that prefix from another bucket (`prefix`)
  "bucket_busy", // the bucket is still being set up or changed (`status`): wait for it, then try again
  "never_public", // this kind of service (Redis) is never published on the server: it is reached on the private network only
  "backup_running", // the backup has not finished (`status`): wait for it
  "backup_unusable", // the backup cannot be restored here: it failed, its file is gone, it is of another database or of a newer Postgres major (the message says which)
  "no_backup_target", // no off-server target is saved
  "channel_limit", // a project (or the server) already has the most notification channels it may
  "channel_name_taken", // another notification channel of the project (or the server) has this name
  "drain_limit", // the account already has the most log drains it may
  "drain_name_taken", // another log drain has this name
  "dns_name_taken", // another DNS connection has this name
  "dns_connection_limit", // the account already has the most DNS connections it may
  "dns_zone_in_two_connections", // a zone of this connection is already reached through another one
  "dns_zone_read_only", // the provider lets this token see the zone but not change it
  "dns_record_read_only", // the record is an apex NS, an SOA or a type that is not edited from here
  "dns_record_clash", // a CNAME beside other records of its name, or a record at a name that has a CNAME
  "dns_zone_create_unsupported", // the provider's zones are not made through its API (a Porkbun zone is a domain registered there; Cloudflare's are not made from here yet)
  "dns_zone_exists", // the connection already holds a zone of that name
  "dns_zone_not_at_target", // the connection the nameservers are to point at does not hold the zone: copy it there first
  "dns_dnssec_on", // DNSSEC records are set at the registry: switching the nameservers would break the domain, so turn DNSSEC off first
  "dns_no_registrar", // no connected registrar lists the domain, so its nameservers cannot be changed from here
  "dns_answering_unknown", // the nameservers answering now are not a connected provider's, so Basecamp cannot check the new provider has what they serve (switch anyway with force)
  "dns_records_missing", // the new provider lacks records that answer now, so switching would stop them answering (copy them first, or switch anyway with force)
  "dns_zone_not_live", // the only connection with the zone is not the one answering, so its records are not the live ones (name `from` to copy them anyway)
  "domain_dns_unmanaged", // no connected DNS zone can change the domain's name: make its record at the provider by hand
  "firewall_limit", // the project already has the most firewall rules or blocked addresses it may (`limit`)
  "firewall_duplicate", // the address or range is already on the block list
  "gate_unavailable", // the server has no edge gate (installed before it): a firewall cannot be switched on until it is upgraded
  "rollout_over", // the release is already over (completed, aborted or rolled back): nothing to change
  "rollout_held", // the release is held: resume it first
  "rollout_not_held", // the release is not held
  "smtp_not_configured", // email needs SMTP settings and the owner has not saved any
  "no_storage_address", // the server has no address a storage name can be made from, so no signed address can be made
  "owner_not_removable", // the owner cannot be removed or changed this way
  "two_factor_on", // two-factor sign-in is already on for this account
  "two_factor_off", // two-factor sign-in is not on for this account
  "two_factor_not_started", // there is no enrolment waiting for a code: start one first
  "own_account", // the owner cannot do this to their own account (turn two-factor off from the Account screen instead)
  "too_many_flags", // the project already has the most flags allowed (`limit`)
  "flag_archived", // an archived flag cannot be changed: unarchive it first
  "protection_unavailable", // deployment protection cannot be enforced: the server was installed before the edge gate and does not know its own address for the proxy (run the upgrade)
  "protection_needs_password", // the password method is chosen and no shared password is saved
  "insights_unavailable", // Speed Insights cannot be routed: the server was installed before it and does not know its own address for the proxy (run the upgrade)
  "analytics_unavailable", // Web Analytics cannot be routed, for the same reason as Speed Insights (run the upgrade)
  "update_in_progress", // a server update is already requested or running: wait for it
  "update_not_offered", // the version is not one of the newer releases the last check found, or there is none newer
  "update_breaking", // the update crosses releases with breaking changes (`versions`): read their notes, then send `acceptBreaking`
  "update_no_updater", // the host has no updater, so the update is run on the server (the hint has the command)
] as const;
export type ConflictReason = (typeof conflictReasons)[number];

export const notFoundReasons = [
  "log_removed", // retention removed this deployment's log; the deployment stays
  "upload_not_found", // no such upload for this app (`uploadId`)
  "no_login_waiting", // no CLI login is waiting under that code
  "projects_missing", // the server-only command was given projects that do not exist (`missing`)
  "github_not_connected", // this server has no GitHub connection
  "repository_not_visible", // no repository by that name or id is visible to the connected GitHub App
  "repository_gone", // the repository no longer exists at that name (deleted or renamed)
  "branch_not_found", // the repository has no such branch
  "root_directory_not_found", // the repository has no such folder at that branch
] as const;
export type NotFoundReason = (typeof notFoundReasons)[number];

export const validationReasons = [
  "invalid_request", // the usual one: fields of the request are wrong, listed in `issues`
  "password_policy", // the password is too short or too long (`field`)
  "bad_cursor", // the paging cursor is not one this server made (`field`)
  "bad_id", // an id in the path is not an id of that kind (`field`)
  "server_address", // the server's address is a name, not an IP, so no automatic address can be made (`serverIp`)
  "bad_state", // the GitHub connect step's `state` is wrong, used already, expired or belongs to someone else
] as const;
export type ValidationReason = (typeof validationReasons)[number];

export const rollbackReasons = [
  "no_environment", // the app has no production environment
  "not_in_this_app", // the deployment is not one of this app's production deployments (`deploymentId`)
  "never_live", // it never served traffic (`deploymentId`, `status`)
  "image_removed", // retention removed its image (`deploymentId`)
  "image_missing", // its image is no longer on the server (`deploymentId`)
  "no_previous", // there is no earlier deployment with a kept image
  "preview", // the deployment is a preview's: a preview is deployed again, not rolled back
  "did_not_start", // the old version started and failed its check; carries the diagnosis
] as const;
export type RollbackReason = (typeof rollbackReasons)[number];

export const uploadUnsafeReasons = [
  "not_gzip", // the file is not a gzip-compressed tar
  "empty", // the upload has no bytes
  "corrupt_archive", // the archive is damaged or cut short
  "too_many_entries", // more entries than allowed (`maxEntries`)
  "file_too_large", // one file is larger than allowed (`path`, `maxFileBytes`)
  "unpacked_too_large", // everything unpacked is larger than allowed (`maxTotalBytes`)
  "bad_name", // an entry name holds a NUL byte, or a file or link has no name (`path`)
  "backslash", // an entry path contains a backslash
  "absolute_path", // an entry path is absolute
  "parent_path", // an entry path escapes the folder with `..`
  "escapes_folder", // an entry would land outside the folder
  "duplicate_path", // the same path twice
  "link_outside", // a symbolic link points outside the folder (`path`, `target`)
  "hard_link", // a hard link
  "special_entry", // a device file, FIFO or similar
] as const;
export type UploadUnsafeReason = (typeof uploadUnsafeReasons)[number];

const issue = z.object({
  in: openEnum(["params", "query", "body"]).optional(),
  path: str.describe('Where in the request, as dotted keys; "" is the whole body.'),
  message: str,
  scope: str.optional().describe("For a scope that cannot be given."),
});

/** The shape of `detail` for each error code that has one. Codes not listed carry no detail. */
export const errorDetailSchemas = {
  missing_scope: z.object({ scope: openEnum(tokenScopes).describe("The scope the action needs.") }),
  forbidden: z.object({
    reason: openEnum(forbiddenReasons),
    needs: openEnum(forbiddenNeeds).optional(),
    scopes: z.array(str).optional().describe("For `elevated_scope`: the scopes that cannot be given."),
  }),
  not_found: z.object({
    reason: openEnum(notFoundReasons),
    uploadId: id.optional(),
    missing: z.array(str).optional(),
  }),
  validation_failed: z.object({
    reason: openEnum(validationReasons),
    issues: z.array(issue).optional(),
    field: str.optional(),
    serverIp: str.optional(),
  }),
  conflict: z.object({
    reason: openEnum(conflictReasons),
    slug: str.optional(),
    status: str.optional().describe("The deployment's status now."),
    environment: str.optional(),
    deploymentId: id.optional(),
    liveDeploymentId: id.nullable().optional(),
    targetDeploymentId: id.optional(),
    limit: z.number().int().optional().describe("For `too_many_previews`, `too_many_cron_jobs`, `too_many_services`, `too_many_buckets` and `too_many_flags`: how many an app (or project) may have."),
    variable: str.optional().describe("For `variable_taken`: the variable name."),
    prefix: str.optional().describe("For `bucket_prefix_taken`: the prefix."),
    apps: z.array(str).optional().describe("For `bucket_attached`: the slugs of the apps it is attached to."),
    redirectedFrom: z.array(str).optional().describe("For `domain_redirect_target`: the domains that redirect to the one being removed."),
    versions: z.array(str).optional().describe("For `update_breaking`: the releases with breaking changes."),
  }),
  rate_limited: z.object({ retryAfterSeconds: z.number().int().positive() }),
  two_factor_required: z.object({ challenge: str.optional().describe("From a password sign-in: send it back with the code to `authSignInTwoFactor`. Absent when the sign-in step has expired and the password must be entered again.") }),
  two_factor_locked: z.object({ retryAfterSeconds: z.number().int().positive() }),
  upload_unsafe: z.object({
    reason: openEnum(uploadUnsafeReasons),
    path: str.optional(),
    target: str.optional(),
    maxEntries: z.number().int().optional(),
    maxFileBytes: z.number().int().optional(),
    maxTotalBytes: z.number().int().optional(),
    cause: str.optional(),
  }),
  rollback_target_unusable: z.object({
    reason: openEnum(rollbackReasons),
    deploymentId: id.optional(),
    status: str.optional(),
    // For `did_not_start`: why the old version failed. `lastLines` is log output: empty, with `logsHidden` true, for a caller who may not read logs.
    targetDeploymentId: id.optional(),
    servingDeploymentId: id.nullable().optional(),
    step: openEnum(deploymentStepNames).optional(),
    kind: openEnum(diagnosisKinds).optional(),
    failureReason: str.optional(),
    nextAction: str.optional(),
    command: str.nullable().optional(),
    lastLines: z.array(str).optional(),
    logsHidden: z.boolean().optional(),
  }),
  internal: z.object({ cause: str.optional().describe("A short code for what failed, for example a Docker error code. Never a message or a path.") }),
} as const;

export type ErrorDetailSchemas = typeof errorDetailSchemas;
/** Codes whose `detail` is always sent: `apiError` requires it for them. */
export const detailRequiredCodes = ["missing_scope", "forbidden", "validation_failed", "conflict", "rate_limited", "two_factor_locked", "upload_unsafe", "rollback_target_unusable"] as const;

/** What a client reads: the detail of a code, with open enums. */
export type ErrorDetail<C extends keyof ErrorDetailSchemas> = z.output<ErrorDetailSchemas[C]>;
/** What a server writes: the same shape, but every enumerated field is one of the listed values. */
export type ErrorDetailInput<C extends keyof ErrorDetailSchemas> = { [K in keyof ErrorDetail<C>]: Strip<ErrorDetail<C>[K]> };
type Same<A, B> = (<X>() => X extends A ? 1 : 2) extends <X>() => X extends B ? 1 : 2 ? true : false;
/** Takes the "any other string" member out of an open enum, and leaves a plain string alone. */
type Strip<T> = T extends string ? (Same<T, string> extends true ? T : string extends T ? never : T) : T;
