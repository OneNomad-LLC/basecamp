# Error codes

<!-- Generated from packages/schema/src/errors.ts and error-details.ts by `pnpm --filter @onenomad/schema reference`. Do not edit by hand: a test fails when this file is out of date. -->

Every error of the API, SDK and CLI (21 codes). An error is a JSON object with `code`, `message`, `hint`, `status` and sometimes `detail`. Branch on `code` and, where a code lists reasons, on `detail.reason`; show `message` and `hint` to a person. A newer server may send a code or reason not listed here: show it as it is. The routes that can return each code are in the [API reference](reference.md).

| Code | HTTP status | Reasons |
| --- | --- | --- |
| [`auth_required`](#auth_required) | 401 | none |
| [`session_expired`](#session_expired) | 401 | none |
| [`invalid_credentials`](#invalid_credentials) | 401 | none |
| [`two_factor_required`](#two_factor_required) | 401 | none |
| [`two_factor_invalid`](#two_factor_invalid) | 401 | none |
| [`two_factor_locked`](#two_factor_locked) | 429 | none |
| [`token_invalid`](#token_invalid) | 401 | none |
| [`setup_link_invalid`](#setup_link_invalid) | 410 | none |
| [`invite_invalid`](#invite_invalid) | 410 | none |
| [`missing_scope`](#missing_scope) | 403 | none |
| [`forbidden`](#forbidden) | 403 | 8 |
| [`not_found`](#not_found) | 404 | 9 |
| [`validation_failed`](#validation_failed) | 400 | 6 |
| [`conflict`](#conflict) | 409 | 78 |
| [`rate_limited`](#rate_limited) | 429 | none |
| [`upload_too_large`](#upload_too_large) | 413 | none |
| [`upload_unsafe`](#upload_unsafe) | 422 | 15 |
| [`rollback_target_unusable`](#rollback_target_unusable) | 409 | 8 |
| [`github_needs_https`](#github_needs_https) | 422 | none |
| [`github_error`](#github_error) | 502 | none |
| [`internal`](#internal) | 500 | none |

## auth_required

HTTP status 401.

Meaning: This request needs you to be signed in.

Hint: Sign in with `camp login`, or send a token in the Authorization header as `Bearer <token>`.

No detail.

## session_expired

HTTP status 401.

Meaning: Your session has expired.

Hint: Sign in again with `camp login` or from the dashboard.

No detail.

## invalid_credentials

HTTP status 401.

Meaning: The email or password is wrong.

Hint: Check both and try again. Someone who is still signed in can change their password on the Account screen.

No detail.

## two_factor_required

HTTP status 401.

Meaning: This account needs a two-factor code.

Hint: Enter the 6-digit code from your authenticator app, or one of your recovery codes.

Detail:

- `challenge` (string): From a password sign-in: send it back with the code to `authSignInTwoFactor`. Absent when the sign-in step has expired and the password must be entered again.

## two_factor_invalid

HTTP status 401.

Meaning: The code is wrong, or it was already used.

Hint: Wait for the next code in your authenticator app and try again, or use a recovery code. A code works once.

No detail.

## two_factor_locked

HTTP status 429.

Meaning: Too many wrong codes. Two-factor sign-in is locked for this account for a while.

Hint: Try again in 15 minutes, or ask the owner to reset your two-factor sign-in.

Detail:

- `retryAfterSeconds` (integer, required)

## token_invalid

HTTP status 401.

Meaning: The token is not valid. It may be mistyped, revoked or expired.

Hint: Create a new token under Tokens in the dashboard, or on the server with `camp-admin token create --name <name>`, then use it instead.

No detail.

## setup_link_invalid

HTTP status 410.

Meaning: The setup link has already been used or has expired.

Hint: Run the install script again on the server to print a fresh setup link.

No detail.

## invite_invalid

HTTP status 410.

Meaning: The invite link has already been used, was revoked or has expired.

Hint: Ask whoever invited you for a new link.

No detail.

## missing_scope

HTTP status 403.

Meaning: The token does not have the scope this action needs.

Hint: Ask the account owner to add the "required" scope to this token, or use a token that has it. An agent should stop and report this rather than retry.

Detail:

- `scope` (string, required): The scope the action needs.

## forbidden

HTTP status 403.

Meaning: Your role does not allow this action.

Hint: Ask a project admin or the owner to do it, or to change your role.

Detail:

- `reason` (string, required): One of the known values (cross_site, role_too_low, owner_only, person_only, token_only, token_project_limit, token_needs_all_projects, elevated_scope). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `needs` (string): One of the known values (admin, developer, viewer, owner, person, token, project, unlimited_token). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `scopes` (array of string): For `elevated_scope`: the scopes that cannot be given.

Reasons (`detail.reason`):

- `cross_site`: A cookie request that did not come from the server's own pages. Hint: Make the request from the dashboard, or use a token in the Authorization header.
- `role_too_low`: The person's role on the project is below what the action needs (`needs` is the role). Hint: This needs the required role on the project or higher. Ask a project admin or the owner to change your role.
- `owner_only`: Only the owner may do it. Hint: Only the owner can do this. Ask the owner to do it.
- `person_only`: A token was used on a route for signed-in people (`needs` is "person"). Hint: This needs a person signed in to the dashboard. Tokens cannot do it (to manage tokens with a token, the owner grants it the tokens:manage scope). To make a token on the server itself, run "camp-admin token create --name <name>".
- `token_only`: A browser session was used on a route that ends the calling token (`needs` is "token"). Hint: This ends the token that makes the request, so it needs a token and you are signed in with a browser session. To end the session, sign out: POST /v1/auth/sign-out, or Sign out in the dashboard.
- `token_project_limit`: The token is limited to other projects. Hint: This token is limited to other projects. Create a token that includes this project.
- `token_needs_all_projects`: A project-limited token cannot do an organisation-wide action. Hint: A token limited to certain projects cannot create new projects. Use a token made without a project limit.
- `elevated_scope`: The scopes asked for are above what the person may hand out (`scopes`; `needs` is who may). Hint: Ask for the default scopes only, or ask the owner to do it.

## not_found

HTTP status 404.

Meaning: That item does not exist, or you do not have access to it.

Hint: Check the ID or name. List the items with the matching `camp ... list` command to see what you can reach.

Detail:

- `reason` (string, required): One of the known values (log_removed, upload_not_found, no_login_waiting, projects_missing, github_not_connected, repository_not_visible, repository_gone, branch_not_found, root_directory_not_found). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `uploadId` (string): An id, for example dep_...
- `missing` (array of string)

Reasons (`detail.reason`):

- `log_removed`: Retention removed this deployment's log; the deployment stays.
- `upload_not_found`: No such upload for this app (`uploadId`).
- `no_login_waiting`: No CLI login is waiting under that code.
- `projects_missing`: The server-only command was given projects that do not exist (`missing`).
- `github_not_connected`: This server has no GitHub connection.
- `repository_not_visible`: No repository by that name or id is visible to the connected GitHub App.
- `repository_gone`: The repository no longer exists at that name (deleted or renamed).
- `branch_not_found`: The repository has no such branch.
- `root_directory_not_found`: The repository has no such folder at that branch.

## validation_failed

HTTP status 400.

Meaning: The request is not valid.

Hint: Fix the fields named in `detail.issues` and send the request again.

Detail:

- `reason` (string, required): One of the known values (invalid_request, password_policy, bad_cursor, bad_id, server_address, bad_state). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `issues` (array of object)
  - `issues[].in` (string): One of the known values (params, query, body). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `issues[].path` (string, required): Where in the request, as dotted keys; "" is the whole body.
  - `issues[].message` (string, required)
  - `issues[].scope` (string): For a scope that cannot be given.
- `field` (string)
- `serverIp` (string)

Reasons (`detail.reason`):

- `invalid_request`: The usual one: fields of the request are wrong, listed in `issues`.
- `password_policy`: The password is too short or too long (`field`).
- `bad_cursor`: The paging cursor is not one this server made (`field`).
- `bad_id`: An id in the path is not an id of that kind (`field`).
- `server_address`: The server's address is a name, not an IP, so no automatic address can be made (`serverIp`).
- `bad_state`: The GitHub connect step's `state` is wrong, used already, expired or belongs to someone else.

## conflict

HTTP status 409.

Meaning: This conflicts with the current state of the item.

Hint: Fetch the item again to see its current state, then retry. Pick a different name if it is already taken.

Detail:

- `reason` (string, required): One of the known values (slug_taken, setup_finished, setup_not_complete, no_server, no_environment, no_running_version, deployment_ended, already_live, same_image, rollback_running, rollback_not_switched, domain_taken, domain_exists, domain_redirect_target, source_removed, github_connected, not_github_source, github_access_lost, github_access_removed, too_many_previews, too_many_cron_jobs, not_a_preview, too_many_services, service_attached, variable_taken, service_busy, too_many_buckets, bucket_exists, bucket_attached, bucket_already_attached, bucket_prefix_taken, bucket_busy, never_public, backup_running, backup_unusable, no_backup_target, channel_limit, channel_name_taken, drain_limit, drain_name_taken, dns_name_taken, dns_connection_limit, dns_zone_in_two_connections, dns_zone_read_only, dns_record_read_only, dns_record_clash, dns_zone_create_unsupported, dns_zone_exists, dns_zone_not_at_target, dns_dnssec_on, dns_no_registrar, dns_answering_unknown, dns_records_missing, dns_zone_not_live, domain_dns_unmanaged, firewall_limit, firewall_duplicate, gate_unavailable, rollout_over, rollout_held, rollout_not_held, smtp_not_configured, no_storage_address, owner_not_removable, two_factor_on, two_factor_off, two_factor_not_started, own_account, too_many_flags, flag_archived, protection_unavailable, protection_needs_password, insights_unavailable, analytics_unavailable, update_in_progress, update_not_offered, update_breaking, update_no_updater). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `slug` (string)
- `status` (string): The deployment's status now.
- `environment` (string)
- `deploymentId` (string): An id, for example dep_...
- `liveDeploymentId` (string or null)
- `targetDeploymentId` (string): An id, for example dep_...
- `limit` (integer): For `too_many_previews`, `too_many_cron_jobs`, `too_many_services`, `too_many_buckets` and `too_many_flags`: how many an app (or project) may have.
- `variable` (string): For `variable_taken`: the variable name.
- `prefix` (string): For `bucket_prefix_taken`: the prefix.
- `apps` (array of string): For `bucket_attached`: the slugs of the apps it is attached to.
- `redirectedFrom` (array of string): For `domain_redirect_target`: the domains that redirect to the one being removed.
- `versions` (array of string): For `update_breaking`: the releases with breaking changes.

Reasons (`detail.reason`):

- `slug_taken`: A project or app with that slug exists (`slug`).
- `setup_finished`: The server already has an owner.
- `setup_not_complete`: The server has no owner yet (the server-only command).
- `no_server`: The organisation has no server to run the app on.
- `no_environment`: The app has no environment of the kind asked for (`environment`).
- `no_running_version`: The app has nothing running to read logs from.
- `deployment_ended`: The deployment already ended, so it cannot be cancelled (`status`).
- `already_live`: A rollback to the deployment that is live now, or a sync whose latest commit is live (`liveDeploymentId`).
- `same_image`: A rollback to a deployment whose image the live one already runs.
- `rollback_running`: The rollback is still starting (`status`): do not retry.
- `rollback_not_switched`: The rollback ended without going live, for example because a newer deployment won (`status`).
- `domain_taken`: The name is already used by another app.
- `domain_exists`: The name is already on this app.
- `domain_redirect_target`: Other domains redirect to this one, so it cannot be removed (`redirectedFrom`: their names).
- `source_removed`: A redeploy from an earlier deployment whose source is no longer kept (`deploymentId`).
- `github_connected`: GitHub is already connected: remove the connection before connecting again.
- `not_github_source`: A sync of an app whose source is an upload, not a GitHub repository.
- `github_access_lost`: GitHub no longer lets this server read the repository (the app was uninstalled or its access removed).
- `github_access_removed`: The GitHub App was uninstalled from the account that owns the repository.
- `too_many_previews`: The app already has the most previews allowed (`limit`): remove one first.
- `too_many_cron_jobs`: The app already has the most cron jobs allowed (`limit`): delete one first.
- `not_a_preview`: The environment is production, which goes when the app is deleted.
- `too_many_services`: The project already has the most data services allowed (`limit`): delete one first.
- `service_attached`: The service is already attached to this app.
- `variable_taken`: The app already gets a variable of that name from another service (`variable`).
- `service_busy`: The service is still being set up or changed (`status`): wait for it, then try again.
- `too_many_buckets`: The project already has the most buckets allowed (`limit`): delete one first.
- `bucket_exists`: The project already has a bucket of that name.
- `bucket_attached`: The bucket is attached to apps (`apps`): detach them, or delete with force.
- `bucket_already_attached`: The bucket is already attached to this app.
- `bucket_prefix_taken`: The app already gets variables with that prefix from another bucket (`prefix`).
- `bucket_busy`: The bucket is still being set up or changed (`status`): wait for it, then try again.
- `never_public`: This kind of service (Redis) is never published on the server: it is reached on the private network only.
- `backup_running`: The backup has not finished (`status`): wait for it.
- `backup_unusable`: The backup cannot be restored here: it failed, its file is gone, it is of another database or of a newer Postgres major (the message says which).
- `no_backup_target`: No off-server target is saved.
- `channel_limit`: A project (or the server) already has the most notification channels it may.
- `channel_name_taken`: Another notification channel of the project (or the server) has this name.
- `drain_limit`: The account already has the most log drains it may.
- `drain_name_taken`: Another log drain has this name.
- `dns_name_taken`: Another DNS connection has this name.
- `dns_connection_limit`: The account already has the most DNS connections it may.
- `dns_zone_in_two_connections`: A zone of this connection is already reached through another one.
- `dns_zone_read_only`: The provider lets this token see the zone but not change it.
- `dns_record_read_only`: The record is an apex NS, an SOA or a type that is not edited from here.
- `dns_record_clash`: A CNAME beside other records of its name, or a record at a name that has a CNAME.
- `dns_zone_create_unsupported`: The provider's zones are not made through its API (a Porkbun zone is a domain registered there; Cloudflare's are not made from here yet).
- `dns_zone_exists`: The connection already holds a zone of that name.
- `dns_zone_not_at_target`: The connection the nameservers are to point at does not hold the zone: copy it there first.
- `dns_dnssec_on`: DNSSEC records are set at the registry: switching the nameservers would break the domain, so turn DNSSEC off first.
- `dns_no_registrar`: No connected registrar lists the domain, so its nameservers cannot be changed from here.
- `dns_answering_unknown`: The nameservers answering now are not a connected provider's, so Basecamp cannot check the new provider has what they serve (switch anyway with force).
- `dns_records_missing`: The new provider lacks records that answer now, so switching would stop them answering (copy them first, or switch anyway with force).
- `dns_zone_not_live`: The only connection with the zone is not the one answering, so its records are not the live ones (name `from` to copy them anyway).
- `domain_dns_unmanaged`: No connected DNS zone can change the domain's name: make its record at the provider by hand.
- `firewall_limit`: The project already has the most firewall rules or blocked addresses it may (`limit`).
- `firewall_duplicate`: The address or range is already on the block list.
- `gate_unavailable`: The server has no edge gate (installed before it): a firewall cannot be switched on until it is upgraded.
- `rollout_over`: The release is already over (completed, aborted or rolled back): nothing to change.
- `rollout_held`: The release is held: resume it first.
- `rollout_not_held`: The release is not held.
- `smtp_not_configured`: Email needs SMTP settings and the owner has not saved any.
- `no_storage_address`: The server has no address a storage name can be made from, so no signed address can be made.
- `owner_not_removable`: The owner cannot be removed or changed this way.
- `two_factor_on`: Two-factor sign-in is already on for this account.
- `two_factor_off`: Two-factor sign-in is not on for this account.
- `two_factor_not_started`: There is no enrolment waiting for a code: start one first.
- `own_account`: The owner cannot do this to their own account (turn two-factor off from the Account screen instead).
- `too_many_flags`: The project already has the most flags allowed (`limit`).
- `flag_archived`: An archived flag cannot be changed: unarchive it first.
- `protection_unavailable`: Deployment protection cannot be enforced: the server was installed before the edge gate and does not know its own address for the proxy (run the upgrade).
- `protection_needs_password`: The password method is chosen and no shared password is saved.
- `insights_unavailable`: Speed Insights cannot be routed: the server was installed before it and does not know its own address for the proxy (run the upgrade).
- `analytics_unavailable`: Web Analytics cannot be routed, for the same reason as Speed Insights (run the upgrade).
- `update_in_progress`: A server update is already requested or running: wait for it.
- `update_not_offered`: The version is not one of the newer releases the last check found, or there is none newer.
- `update_breaking`: The update crosses releases with breaking changes (`versions`): read their notes, then send `acceptBreaking`.
- `update_no_updater`: The host has no updater, so the update is run on the server (the hint has the command).

## rate_limited

HTTP status 429.

Meaning: Too many requests.

Hint: Wait a minute, then try again.

Detail:

- `retryAfterSeconds` (integer, required)

## upload_too_large

HTTP status 413.

Meaning: The upload is larger than the server allows.

Hint: Leave out build output and dependencies (add them to your ignore file) and upload again.

No detail.

## upload_unsafe

HTTP status 422.

Meaning: The upload was rejected because the archive is unsafe.

Hint: Pack the folder again with `camp deploy`. Archives with paths outside the folder, links or device files are refused.

Detail:

- `reason` (string, required): One of the known values (not_gzip, empty, corrupt_archive, too_many_entries, file_too_large, unpacked_too_large, bad_name, backslash, absolute_path, parent_path, escapes_folder, duplicate_path, link_outside, hard_link, special_entry). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `path` (string)
- `target` (string)
- `maxEntries` (integer)
- `maxFileBytes` (integer)
- `maxTotalBytes` (integer)
- `cause` (string)

Reasons (`detail.reason`):

- `not_gzip`: The file is not a gzip-compressed tar.
- `empty`: The upload has no bytes.
- `corrupt_archive`: The archive is damaged or cut short.
- `too_many_entries`: More entries than allowed (`maxEntries`).
- `file_too_large`: One file is larger than allowed (`path`, `maxFileBytes`).
- `unpacked_too_large`: Everything unpacked is larger than allowed (`maxTotalBytes`).
- `bad_name`: An entry name holds a NUL byte, or a file or link has no name (`path`).
- `backslash`: An entry path contains a backslash.
- `absolute_path`: An entry path is absolute.
- `parent_path`: An entry path escapes the folder with `..`.
- `escapes_folder`: An entry would land outside the folder.
- `duplicate_path`: The same path twice.
- `link_outside`: A symbolic link points outside the folder (`path`, `target`).
- `hard_link`: A hard link.
- `special_entry`: A device file, FIFO or similar.

## rollback_target_unusable

HTTP status 409.

Meaning: That version cannot be rolled back to.

Hint: Pick another recent deployment from `camp deployments list`. Traffic stays on the current version.

Detail:

- `reason` (string, required): One of the known values (no_environment, not_in_this_app, never_live, image_removed, image_missing, no_previous, preview, did_not_start). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `deploymentId` (string): An id, for example dep_...
- `status` (string)
- `targetDeploymentId` (string): An id, for example dep_...
- `servingDeploymentId` (string or null)
- `step` (string): One of the known values (build, start_container, health_check, switch_traffic). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `kind` (string): One of the known values (cancelled, server_restarted, address_unavailable, proxy_unavailable, address_conflict, route_not_serving, certificate_not_issued, source_unavailable, source_too_large, disk_full, image_missing, out_of_memory, build_out_of_memory, build_timeout, no_build_method, package_manager_unavailable, lockfile_missing, lockfile_out_of_step, install_network, install_package_missing, build_script_missing, start_command_missing, compile_error, dockerfile_step_failed, port_in_use, missing_env_var, missing_module, start_command_not_found, exited_early, wrong_port, localhost_only, health_path_not_found, health_status_error, health_timeout, health_refused, unrecognised). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `failureReason` (string)
- `nextAction` (string)
- `command` (string or null)
- `lastLines` (array of string)
- `logsHidden` (boolean)

Reasons (`detail.reason`):

- `no_environment`: The app has no production environment.
- `not_in_this_app`: The deployment is not one of this app's production deployments (`deploymentId`).
- `never_live`: It never served traffic (`deploymentId`, `status`).
- `image_removed`: Retention removed its image (`deploymentId`).
- `image_missing`: Its image is no longer on the server (`deploymentId`).
- `no_previous`: There is no earlier deployment with a kept image.
- `preview`: The deployment is a preview's: a preview is deployed again, not rolled back.
- `did_not_start`: The old version started and failed its check; carries the diagnosis.

## github_needs_https

HTTP status 422.

Meaning: GitHub needs this server to have a public HTTPS address, and it has none.

Hint: Give this server a domain name so that its address starts with https://, then connect GitHub again. GitHub sends its webhooks to that address, and HTTPS keeps the webhook secret's signature meaningful.

No detail.

## github_error

HTTP status 502.

Meaning: GitHub did not accept the request or could not be reached.

Hint: Try again in a moment. If it keeps happening, check that this server can reach GitHub and, if GitHub was reached, that the app is still installed.

No detail.

## internal

HTTP status 500.

Meaning: Something went wrong on the server.

Hint: Try again. If it keeps happening, check the server logs and report it with the time of the request.

Detail:

- `cause` (string): A short code for what failed, for example a Docker error code. Never a message or a path.
