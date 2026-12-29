# MCP tool reference

<!-- Generated from the tool definitions by `pnpm --filter @onenomad/mcp reference`. Do not edit by hand: a test fails when this file is out of date. -->

Every tool of the MCP server (162 in all, counting `deploy_folder`, which only `camp mcp` offers). Each is one or two calls of the API, so a token's scopes, project list and the person's role apply: a refused call answers `isError` with the code `missing_scope` or `forbidden`. Every tool that changes something also takes `dry_run: true`, which answers with a plan and changes nothing. How to connect a client is in [agents/MCP.md](../agents/MCP.md); the routes are in the [API reference](../api/reference.md).

## Tools

- [`whoami`](#whoami): Who am I
- [`list_projects`](#list_projects): List projects
- [`list_apps`](#list_apps): List apps
- [`get_app`](#get_app): Get an app
- [`list_deployments`](#list_deployments): List deployments
- [`get_deployment`](#get_deployment): Get a deployment
- [`list_environments`](#list_environments): List environments
- [`redeploy`](#redeploy): Redeploy
- [`sync_from_git`](#sync_from_git): Deploy the latest commit from GitHub
- [`cancel_deployment`](#cancel_deployment): Cancel a deployment
- [`rollback`](#rollback): Roll back an app
- [`get_build_logs`](#get_build_logs): Get a deployment's log
- [`get_app_logs`](#get_app_logs): Get the running app's log
- [`get_app_usage`](#get_app_usage): Get an app's CPU, memory, network and disk
- [`get_project_usage`](#get_project_usage): Get the usage of a project's apps
- [`get_app_metrics`](#get_app_metrics): Get an app's requests, errors and response times
- [`get_account_metrics`](#get_account_metrics): Get requests and errors of every project
- [`get_uptime`](#get_uptime): Get the uptime and outages of every app
- [`get_app_insights`](#get_app_insights): Get an app's Speed Insights
- [`get_account_insights`](#get_account_insights): Get Speed Insights of every project
- [`set_app_insights`](#set_app_insights): Turn Speed Insights on or off for an app
- [`get_app_analytics`](#get_app_analytics): Get an app's Web Analytics
- [`get_account_analytics`](#get_account_analytics): Get Web Analytics of every project
- [`set_app_analytics`](#set_app_analytics): Turn Web Analytics on or off for an app
- [`update_app`](#update_app): Change an app's settings
- [`create_project`](#create_project): Create a project
- [`create_app`](#create_app): Create an app
- [`list_env_vars`](#list_env_vars): List environment variables
- [`set_env_vars`](#set_env_vars): Set environment variables
- [`delete_env_var`](#delete_env_var): Delete an environment variable
- [`list_shared_env_vars`](#list_shared_env_vars): List shared environment variables
- [`set_shared_env_vars`](#set_shared_env_vars): Set shared environment variables
- [`delete_shared_env_var`](#delete_shared_env_var): Delete a shared environment variable
- [`list_domains`](#list_domains): List domains
- [`list_all_domains`](#list_all_domains): List domains across projects
- [`add_domain`](#add_domain): Add a custom domain
- [`update_domain`](#update_domain): Change what a custom domain does
- [`verify_domain`](#verify_domain): Verify a custom domain
- [`check_domain_dns`](#check_domain_dns): Check a domain's DNS at the connected providers
- [`set_domain_dns_record`](#set_domain_dns_record): Make an added domain's DNS record
- [`remove_domain`](#remove_domain): Remove a custom domain
- [`remove_preview`](#remove_preview): Remove a preview
- [`list_cron_jobs`](#list_cron_jobs): List cron jobs
- [`create_cron_job`](#create_cron_job): Create a cron job
- [`update_cron_job`](#update_cron_job): Change a cron job
- [`delete_cron_job`](#delete_cron_job): Delete a cron job
- [`run_cron_job`](#run_cron_job): Run a cron job now
- [`list_cron_runs`](#list_cron_runs): List a cron job's runs
- [`list_flags`](#list_flags): List feature flags
- [`get_flag`](#get_flag): Show a feature flag
- [`create_flag`](#create_flag): Create a feature flag
- [`update_flag`](#update_flag): Change a feature flag's description or variants
- [`configure_flag`](#configure_flag): Change a feature flag in one environment
- [`archive_flag`](#archive_flag): Archive a feature flag
- [`unarchive_flag`](#unarchive_flag): Bring back an archived feature flag
- [`evaluate_flags`](#evaluate_flags): Evaluate feature flags for a context
- [`list_notification_channels`](#list_notification_channels): List notification channels
- [`add_notification_channel`](#add_notification_channel): Add a notification channel
- [`test_notification_channel`](#test_notification_channel): Send a test notification
- [`remove_notification_channel`](#remove_notification_channel): Remove a notification channel
- [`list_databases`](#list_databases): List databases
- [`create_database`](#create_database): Create a database
- [`get_database`](#get_database): Get a database
- [`attach_database`](#attach_database): Connect a database to an app
- [`detach_database`](#detach_database): Disconnect a database from an app
- [`delete_database`](#delete_database): Delete a database
- [`restart_database`](#restart_database): Restart a database
- [`list_backups`](#list_backups): List backups
- [`run_backup`](#run_backup): Back up now
- [`restore_database`](#restore_database): Restore a database from a backup
- [`list_buckets`](#list_buckets): List buckets
- [`create_bucket`](#create_bucket): Create a bucket
- [`attach_bucket`](#attach_bucket): Connect a bucket to an app
- [`detach_bucket`](#detach_bucket): Disconnect a bucket from an app
- [`delete_bucket`](#delete_bucket): Delete a bucket
- [`list_objects`](#list_objects): List the objects in a bucket
- [`get_project`](#get_project): Get a project
- [`update_project`](#update_project): Rename a project
- [`list_members`](#list_members): List a project's members
- [`set_member_role`](#set_member_role): Change a member's role
- [`remove_member`](#remove_member): Remove a member from a project
- [`create_invite`](#create_invite): Invite someone
- [`list_invites`](#list_invites): List pending invites
- [`revoke_invite`](#revoke_invite): Revoke an invite
- [`list_users`](#list_users): List everyone with a login
- [`remove_user`](#remove_user): Remove a user
- [`server_doctor`](#server_doctor): Check the server's health
- [`get_server_update`](#get_server_update): Get the server's update state
- [`check_server_update`](#check_server_update): Check for a newer release now
- [`set_server_update_settings`](#set_server_update_settings): Change the server's update switches
- [`start_server_update`](#start_server_update): Update the server
- [`get_host_usage`](#get_host_usage): Get the server's CPU, memory and disk
- [`get_backup`](#get_backup): Get a backup
- [`get_backup_settings`](#get_backup_settings): Get the backup settings
- [`update_backup_settings`](#update_backup_settings): Change the backup settings
- [`test_backup_target`](#test_backup_target): Test the off-server backup bucket
- [`delete_backup`](#delete_backup): Delete a backup
- [`update_notification_channel`](#update_notification_channel): Change a notification channel
- [`list_notification_deliveries`](#list_notification_deliveries): List a project's notification deliveries
- [`list_server_notification_channels`](#list_server_notification_channels): List the server's notification channels
- [`add_server_notification_channel`](#add_server_notification_channel): Add a server notification channel
- [`update_server_notification_channel`](#update_server_notification_channel): Change a server notification channel
- [`remove_server_notification_channel`](#remove_server_notification_channel): Remove a server notification channel
- [`test_server_notification_channel`](#test_server_notification_channel): Send a test to a server channel
- [`list_server_notification_deliveries`](#list_server_notification_deliveries): List the server channels' deliveries
- [`get_smtp_settings`](#get_smtp_settings): Get the SMTP settings
- [`update_smtp_settings`](#update_smtp_settings): Set the SMTP settings
- [`remove_smtp_settings`](#remove_smtp_settings): Remove the SMTP settings
- [`test_smtp_settings`](#test_smtp_settings): Send a test email
- [`get_notification_settings`](#get_notification_settings): Get the notification settings
- [`update_notification_settings`](#update_notification_settings): Change the notification settings
- [`update_database`](#update_database): Change a database's memory
- [`get_bucket`](#get_bucket): Get a bucket
- [`update_bucket`](#update_bucket): Change a bucket's access or size limit
- [`list_log_drains`](#list_log_drains): List the log drains
- [`add_log_drain`](#add_log_drain): Add a log drain
- [`update_log_drain`](#update_log_drain): Change a log drain
- [`remove_log_drain`](#remove_log_drain): Remove a log drain
- [`test_log_drain`](#test_log_drain): Send a sample line to a log drain
- [`list_dns_connections`](#list_dns_connections): List the DNS connections
- [`connect_dns_provider`](#connect_dns_provider): Connect a DNS provider
- [`update_dns_connection`](#update_dns_connection): Rename a DNS connection or replace its token
- [`disconnect_dns_provider`](#disconnect_dns_provider): Disconnect a DNS provider
- [`test_dns_connection`](#test_dns_connection): Test a DNS connection
- [`list_dns_zones`](#list_dns_zones): List the DNS zones
- [`list_dns_records`](#list_dns_records): List a DNS zone's records
- [`add_dns_record`](#add_dns_record): Add a DNS record
- [`update_dns_record`](#update_dns_record): Change a DNS record
- [`delete_dns_record`](#delete_dns_record): Delete a DNS record
- [`import_dns_zone`](#import_dns_zone): Import a zone file into a DNS zone
- [`export_dns_zone`](#export_dns_zone): Export a DNS zone as a zone file
- [`create_dns_zone`](#create_dns_zone): Make a DNS zone at a provider
- [`copy_dns_zone`](#copy_dns_zone): Copy a DNS zone to another connection
- [`get_dns_nameservers`](#get_dns_nameservers): Read a domain's nameservers
- [`set_dns_nameservers`](#set_dns_nameservers): Switch a domain's nameservers
- [`get_protection`](#get_protection): Get a project's deployment protection
- [`set_protection`](#set_protection): Change a project's deployment protection
- [`get_firewall`](#get_firewall): Show a project's firewall
- [`get_firewall_traffic`](#get_firewall_traffic): Show what a project's firewall did
- [`add_firewall_rule`](#add_firewall_rule): Add a firewall rule
- [`update_firewall_rule`](#update_firewall_rule): Change a firewall rule
- [`remove_firewall_rule`](#remove_firewall_rule): Delete a firewall rule
- [`reorder_firewall_rules`](#reorder_firewall_rules): Put a project's firewall rules in a new order
- [`block_ip`](#block_ip): Block an IP address or range
- [`unblock_ip`](#unblock_ip): Take an IP address or range off the block list
- [`set_attack_challenge_mode`](#set_attack_challenge_mode): Switch attack challenge mode on or off
- [`list_rollouts`](#list_rollouts): List rolling releases
- [`get_rollout_settings`](#get_rollout_settings): Get an app's rolling release settings
- [`update_rollout_settings`](#update_rollout_settings): Change an app's rolling release settings
- [`hold_rollout`](#hold_rollout): Hold a rolling release
- [`resume_rollout`](#resume_rollout): Resume a held rolling release
- [`promote_rollout`](#promote_rollout): Promote a rolling release
- [`abort_rollout`](#abort_rollout): Abort a rolling release
- [`github_status`](#github_status): Check the GitHub connection
- [`start_github_install`](#start_github_install): Install the GitHub app on another account or organisation
- [`list_github_repositories`](#list_github_repositories): List GitHub repositories
- [`list_github_branches`](#list_github_branches): List a repository's branches
- [`inspect_github_repository`](#inspect_github_repository): Inspect a repository
- [`import_github_app`](#import_github_app): Create an app from a GitHub repository
- [`import_github_project`](#import_github_project): Create a project and an app from a GitHub repository
- [`list_audit_events`](#list_audit_events): List audit events
- [`deploy_folder`](#deploy_folder): Deploy a folder from this machine

### whoami

Show who these credentials act as: the user, the organisation, and the token's scopes (`token` is null for a full browser session). Needs no scope. Call it first to learn which tools will be refused (`missing_scope`).

Kind: reads.

Inputs:

- none

Calls: `GET /v1/auth/me`.

### list_projects

List the projects you can reach, each with its apps (slug, name, url, `downSince`, and the status of the newest deployment: live, building, failed, or null if never deployed). `downSince` is set while an app's live version does not answer its health check: a deployment stays `live` through an outage, so read it to know whether a site is up. One call gives an overview of everything. Returns `{ items, nextCursor }`.

Kind: reads.

Inputs:

- `limit` (integer): How many items, 1 to 100. Default 50.
- `cursor` (string): The previous page's `nextCursor`; leave out for the first page.

Calls: `GET /v1/projects`.

### list_apps

List the apps in a project with their settings, source, live url (null when nothing is live) and `downSince` (set while the live version does not answer its health check). Returns `{ items, nextCursor }`.

Kind: reads.

Inputs:

- `project` (string, required): Project slug or id.
- `limit` (integer): How many items, 1 to 100. Default 50.
- `cursor` (string): The previous page's `nextCursor`; leave out for the first page.

Calls: `GET /v1/projects/{project}/apps`.

### get_app

Get one app: its live url (null when nothing is live), `downSince` (set while the live version does not answer its health check; null when it does), source (an upload, or a GitHub repository and its production branch), port, health check path, cpu and memory limits, build settings, which branches get previews (`previewBranches`) and whether previews from forks are on.

Kind: reads.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.

Calls: `GET /v1/projects/{project}/apps/{app}`.

### list_deployments

List an app's deployments, newest first, each with status, environment, url and steps. A failed one has `failure`. Filter by `status` or `environment`. Returns `{ items, nextCursor }`; use get_deployment for one in full.

Kind: reads.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `limit` (integer): How many items, 1 to 100. Default 50.
- `cursor` (string): The previous page's `nextCursor`; leave out for the first page.
- `status` ("queued" | "building" | "starting" | "checking" | "live" | "failed" | "superseded" | "cancelled"): Only deployments in this status, for example `failed` or `live`.
- `environment` ("production" | "preview"): Only production deployments, or only previews.

Calls: `GET /v1/projects/{project}/apps/{app}/deployments`.

### get_deployment

Get one deployment: status, the four steps (build, start_container, health_check, switch_traffic) with their status, and, when it failed, `failure` with the failing step, a stable `kind`, the `reason`, the `nextAction`, one fixing `command` when there is one, and the last log lines. Read `failure` to diagnose a failed deploy before changing anything.

Kind: reads.

Inputs:

- `deployment_id` (string, required): Deployment id (starts with `dpl_`), from list_deployments.

Calls: `GET /v1/deployments/{deployment}`.

### list_environments

List an app's environments: production, then one preview per deployed branch, each with its address while live and its live deployment. The `id` of a preview is what remove_preview needs.

Kind: reads.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.

Calls: `GET /v1/projects/{project}/apps/{app}/environments`.

### redeploy

Build and deploy again from the source of an earlier deployment of this app (its newest by default), with the app's settings and variables as they are now. Use it after update_app or set_env_vars, which only take effect on the next deploy. Returns at once with status `queued`; poll get_deployment, then read get_build_logs if it fails. A source that is no longer kept answers `conflict` (reason `source_removed`).

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `deployment_id` (string): An earlier deployment whose source is still kept. Default: the app's newest deployment.
- `preview_branch` (string): Deploy to this branch's preview environment instead of production.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/projects/{project}/apps/{app}/deployments`, `GET /v1/projects/{project}/apps/{app}/deployments` (the first does the work, the rest are lookups).

### sync_from_git

For an app whose source is a GitHub repository: deploy the latest commit of its production branch. Answers `conflict` (reason `already_live`) when that commit is already live, unless `force` is true. Returns at once with status `queued`; poll get_deployment.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `force` (boolean): Deploy even when the latest commit is already live.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/projects/{project}/apps/{app}/sync`.

### cancel_deployment

Cancel a deployment that is still queued, building or starting. Traffic stays on the current version; the cancelled build is discarded. Call with `dry_run: true` first. One that is already live or finished answers `conflict`.

Kind: changes state, destructive (dry-run it first).

Inputs:

- `deployment_id` (string, required): Deployment id (starts with `dpl_`), from list_deployments.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/deployments/{deployment}/cancel`.

### rollback

Make an earlier deployment live again without rebuilding: the current version stops serving. Needs the `rollback` scope. Call with `dry_run: true` first: the plan names the version that would go live and the one that would stop. A target whose image is gone answers `rollback_target_unusable`. The result has a `note` when the app's saved settings differ from the ones that version runs with.

Kind: changes state, destructive (dry-run it first).

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `deployment_id` (string): The deployment to make live again. Default: the one that was live before the current one.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/projects/{project}/apps/{app}/rollback`.

### get_build_logs

Recent build and deploy log lines of a deployment (the most recent `tail`, default 200, at most 1000), optionally only one step. Needs the `logs:read` scope. Returns `{ lines: [{ timestamp, stream, line, step }] }`. Use it after get_deployment shows a failure.

Kind: reads.

Inputs:

- `deployment_id` (string, required): Deployment id (starts with `dpl_`), from list_deployments.
- `tail` (integer): How many of the most recent lines. Default 200.
- `step` ("build" | "start_container" | "health_check" | "switch_traffic"): Keep only the lines of this step. Applied after `tail`, so raise `tail` for an older step.

Calls: `GET /v1/deployments/{deployment}/logs`.

### get_app_logs

Recent log lines from the running app's container (the most recent `tail`, default 200, at most 1000), optionally from `since`. Needs the `logs:read` scope. Answers `conflict` when nothing is running. Returns `{ lines: [{ timestamp, stream, line }] }`.

Kind: reads.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `tail` (integer): How many of the most recent lines. Default 200.
- `since` (string): Only lines from this moment on (UTC, ISO 8601), inclusive.

Calls: `GET /v1/projects/{project}/apps/{app}/logs`.

### get_app_usage

An app's usage, sampled every minute: CPU percent (100 is one core), memory in use against its limit, network bytes in and out per minute, block IO and disk, summed over the containers counted. Returns `{ points, latest, peak, resolution, ... }`; `latest` is null when nothing was sampled (the app is not running). Kept by the minute for a day and by the hour for 7 days.

Kind: reads.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `range` ("1h" | "24h" | "7d"): How far back: `1h` or `24h` by the minute, `7d` by the hour. Default: `"1h"`.
- `environment` (string): `production` (the default), `all` (previews and kept older versions too) or an environment id from list_environments.

Calls: `GET /v1/projects/{project}/apps/{app}/usage`.

### get_project_usage

The newest production usage of every app in a project, one row each: CPU percent, memory against its limit, network and disk. `latest` is null for an app with no running, sampled container. For one app over time use get_app_usage. Returns `{ items }`.

Kind: reads.

Inputs:

- `project` (string, required): Project slug or id.

Calls: `GET /v1/projects/{project}/usage`.

### get_app_metrics

An app's requests as the proxy saw them: how many, by status (2xx to 5xx), bytes sent, and how long the answers took (median, 95th and 99th percentile, milliseconds), over time and for the busiest routes (paths with ids and numbers replaced by `:id`). Use it to see that a deploy broke a route or made one slow: compare the range before and after. Returns `{ points, totals, routes, ... }`. Kept by the minute for 7 days and by the hour for 30. Nothing about the visitors is kept.

Kind: reads.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `range` ("1h" | "6h" | "24h" | "7d" | "30d"): How far back: `1h` and `6h` by the minute, `24h` and `7d` by the hour, `30d` by 6 hours. Default: `"1h"`.
- `environment` (string): `production` (the default), `preview` (every preview), `all`, or an environment id from list_environments.

Calls: `GET /v1/projects/{project}/apps/{app}/metrics`.

### get_account_metrics

Requests of every project the token can see: the totals over time, and each project's requests, 5xx and 95th percentile time to answer, busiest first. Returns `{ points, totals, projects, ... }`.

Kind: reads.

Inputs:

- `range` ("1h" | "6h" | "24h" | "7d" | "30d"): How far back: `1h` and `6h` by the minute, `24h` and `7d` by the hour, `30d` by 6 hours. Default: `"1h"`.
- `environment` (string): `production` (the default), `preview`, `all`, or an environment id.

Calls: `GET /v1/metrics`.

### get_uptime

How much of the range each app with a live production version answered its health check, and each outage: when it began and ended (`endedAt` null: it is still down), how long it lasted and whether the server restarted the container. Read from the app-down monitor, which checks once a minute and counts an outage from the third failed check in a row. Use it to answer how reliable a site has been, or what happened and when. Returns `{ apps, incidents, ... }`: `apps` least uptime first (`uptime` is 0 to 1), `incidents` newest first.

Kind: reads.

Inputs:

- `range` ("1h" | "6h" | "24h" | "7d" | "30d"): How far back: `1h`, `6h`, `24h`, `7d` or `30d`. Default: `"30d"`.

Calls: `GET /v1/metrics/uptime`.

### get_app_insights

Page speed as real visitors' browsers measured it: the 75th percentile of LCP, INP, CLS, FCP and TTFB and the Real Experience Score (0 to 100: 90 and up good, 50 to 89 needs improvement, below 50 poor), for the range, by day, by route (paths with ids replaced by `:id`), by device and by deployment. Use it to see that a deploy made a page slower: compare `deployments` or `days`. `enabled: false` means the app's switch is off (turn it on with set_app_insights). Nothing about the visitors is kept. Returns `{ totals, devices, days, routes, deployments, ... }`.

Kind: reads.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `range` ("1d" | "7d" | "30d" | "90d"): How many days back, today included. Default: `"7d"`.
- `environment` (string): `production` (the default), `preview`, `all`, or an environment id from list_environments.
- `device` ("all" | "mobile" | "desktop"): Default: `"all"`.

Calls: `GET /v1/projects/{project}/apps/{app}/insights`.

### get_account_insights

Page speed of every project the token can see: the Real Experience Score and the 75th percentile of LCP, INP, CLS, FCP and TTFB for all of them, and for each project and its apps, busiest first. Returns `{ totals, projects, enabledApps, ... }`.

Kind: reads.

Inputs:

- `range` ("1d" | "7d" | "30d" | "90d"): How many days back, today included. Default: `"7d"`.
- `environment` (string): `production` (the default), `preview`, `all`, or an environment id.
- `device` ("all" | "mobile" | "desktop"): Default: `"all"`.

Calls: `GET /v1/insights`.

### set_app_insights

Turn Speed Insights on or off for an app. On: every address of the app (its own, previews, custom domains) sends `/_basecamp/insights/*` to the server, and nothing is collected until the app's pages carry the script tag the answer gives (or the SpeedInsights component of @onenomad/insights). Off: the route is removed and reports are refused; kept figures stay until they expire. Needs the `deploy` scope and the developer role.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `enabled` (boolean, required): true to turn it on, false to turn it off.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `PATCH /v1/projects/{project}/apps/{app}/insights`.

### get_app_analytics

Who visits an app, without a cookie: visitors, page views and bounce rate over the range (by hour for `1d`, else by day), and the top pages, referrers, UTM sources, mediums and campaigns, countries, device classes, browsers and operating systems. Each filter keeps only the views with that value and applies to the totals and every list, so call it again with a value from a list to drill down. A visitor is a hash that changes every day: over several days the days' visitors add up. Bounce rate is the share of visitors who saw one page. `enabled: false` means the switch is off (turn it on with set_app_analytics). Countries come from DB-IP (IP geolocation by DB-IP, CC BY 4.0, https://db-ip.com): say so when you show them. Returns `{ totals, series, pages, referrers, utmSources, utmMediums, utmCampaigns, countries, devices, browsers, systems, ... }`; a list entry with `value: null` is direct (referrers) or unknown (countries).

Kind: reads.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `range` ("1d" | "7d" | "30d" | "90d" | "all"): How many days back, today included. `1d` is today, by hour; `all` is everything since the first view. Default: `"7d"`.
- `environment` (string): `production` (the default), `preview`, `all`, or an environment id from list_environments.
- `limit` (integer): How many entries in each top list. Default: `10`.
- `page` (string): Keep only views of this path, in the totals and in every list.
- `referrer` (string): Keep only views from this referrer host (empty string: direct), in the totals and in every list.
- `utm_source` (string): Keep only views with this utm_source, in the totals and in every list.
- `utm_medium` (string): Keep only views with this utm_medium, in the totals and in every list.
- `utm_campaign` (string): Keep only views with this utm_campaign, in the totals and in every list.
- `country` (string): Keep only views from this country (two letters; empty string: not known), in the totals and in every list.
- `device` (string): Keep only views on this device class: desktop, mobile or tablet, in the totals and in every list.
- `browser` (string): Keep only views in this browser, in the totals and in every list.
- `os` (string): Keep only views on this operating system, in the totals and in every list.

Calls: `GET /v1/projects/{project}/apps/{app}/analytics`.

### get_account_analytics

Web Analytics of every project the token can see: visitors, page views and bounce rate for all of them by day, and for each project and its apps, busiest first. Returns `{ totals, series, projects, enabledApps, ... }`.

Kind: reads.

Inputs:

- `range` ("1d" | "7d" | "30d" | "90d" | "all"): How many days back, today included. `1d` is today, by hour; `all` is everything since the first view. Default: `"7d"`.
- `environment` (string): `production` (the default), `preview`, `all`, or an environment id from list_environments.

Calls: `GET /v1/analytics`.

### set_app_analytics

Turn Web Analytics on or off for an app. On: the server takes page views from the app's pages, and nothing is collected until the pages carry the script tag the answer gives (the same tag as Speed Insights, which stays off unless set_app_insights turns it on). Off: page views are refused; kept figures stay. Needs the `deploy` scope and the developer role. `dry_run` available.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `enabled` (boolean, required): true to turn it on, false to turn it off.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `PATCH /v1/projects/{project}/apps/{app}/analytics`.

### update_app

Change an app's name, port, health check path, cpu and memory limits, skew protection (how long the previous version keeps running), how many earlier versions are kept for rollback, build settings, production branch, whether a push to the production branch deploys it (deploy_on_push), which branches get previews, or whether previews are built from forks. Fields left out are kept. Port, health path, limits and build settings only reach the running app with the next deploy: call redeploy afterwards (the answer's `appliesOnNextDeploy` says so). The production branch and previews apply at once. Needs the `deploy` scope.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `name` (string)
- `port` (integer): The port the app listens on.
- `health_check_path` (string): Path that answers 200 when the app is healthy, starting with /.
- `cpu_limit` (number): CPU cores.
- `memory_limit_mb` (integer)
- `skew_protection_minutes` (integer): Next.js apps: how many minutes the previous version keeps running after a deploy, so browser tabs opened on it keep working (skew protection). 0 turns it off. Applies from the next deploy.
- `rollback_versions_kept` (integer): How many earlier versions that were live keep their image so a rollback can reach them (default 10). Older ones are removed to save disk space. Applies from the next deploy.
- `previews_from_forks` (boolean): Whether a pull request from a fork gets a preview. A fork's code is built with the preview variables, so this needs a project admin.
- `deploy_on_push` (boolean): GitHub apps: whether a push to the production branch deploys it (default true). False: a push builds nothing for production; deploy with sync_from_git. Needs the owner or a project admin. Applies at once.
- `production_branch` (string): GitHub apps: the branch that deploys to production. Deploys nothing by itself: the next push to it, or sync_from_git, does. Needs the owner or a project admin.
- `preview_branches` (object): Which branches get a preview. Fields left out are kept. Needs the owner or a project admin. Applies at once.
  - `preview_branches.enabled` (boolean): Whether a push to another branch, or a pull request, deploys a preview. Off: only a branch with a domain gets one.
  - `preview_branches.patterns` (array of string): Which branches get a preview. Empty: every branch. `*` matches anything, including `/`; `!` leaves branches out, for example ["*", "!dependabot/*"].
- `build_settings` (object): Build settings. Fields left out are kept.
  - `build_settings.builder` ("auto" | "dockerfile")
  - `build_settings.root_directory` (string): Folder to build, relative to the source root; `.` for the top.
  - `build_settings.install_command` (string or null): null uses what the builder detected.
  - `build_settings.build_command` (string or null)
  - `build_settings.start_command` (string or null)
  - `build_settings.build_memory_limit_mb` (integer or null)
  - `build_settings.build_timeout_minutes` (integer or null)
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `PATCH /v1/projects/{project}/apps/{app}`.

### create_project

Create a project, the folder that groups apps. Needs the `deploy` scope, and a token limited to certain projects cannot create one. A taken slug answers `conflict`.

Kind: changes state.

Inputs:

- `name` (string, required)
- `slug` (string): Lowercase letters, digits and dashes. Derived from the name when left out; it cannot change later.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/projects`.

### create_app

Create an app that takes uploaded folders. It has nothing deployed yet: its first deploy comes from a folder (deploy_folder, in local mode) or a CLI `camp deploy`. To create an app from a GitHub repository use `camp apps import`. Needs the `deploy` scope. A taken name answers `conflict`.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `name` (string, required): The app's name; its slug is derived from it and cannot change.
- `port` (integer)
- `health_check_path` (string)
- `cpu_limit` (number)
- `memory_limit_mb` (integer)
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/projects/{project}/apps`.

### list_env_vars

List an app's variables for production or for previews, by name. A preview variable may be for one git branch (`branch`; null for a general one): a preview of that branch gets it in place of the general preview variable of the same name. A plain variable's value is shown; a secret's `value` is null unless the caller is an owner, a project admin, or holds `secrets:read`. The text summary never contains a value. Needs the developer role.

Kind: reads.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `environment` ("production" | "preview", required): `production`, or `preview` (the variables every preview of the app uses).
- `branch` (string): Only the variables set for this git branch (preview only). Leave out for all, general and per-branch.

Calls: `GET /v1/projects/{project}/apps/{app}/env/{kind}`.

### set_env_vars

Create or replace one or several variables, all or none. Variables not listed are kept. Mark credentials `secret: true`. The answer does not echo values. Takes effect on the next deploy, not on the running app: call redeploy afterwards. Needs the `deploy` scope, which also replaces an existing secret without reading it (the old value is never shown).

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `environment` ("production" | "preview", required): `production`, or `preview` (the variables every preview of the app uses).
- `branch` (string): Preview only: set these for the preview of this git branch. A preview of that branch gets them in place of the general preview variables of the same name; other previews do not. Leave out for general variables. Refused for production.
- `variables` (array of object, required): One or many variables; all are set or none.
  - `variables[].key` (string, required): Letters, digits and underscores; not starting with a digit. `PORT` is reserved.
  - `variables[].value` (string, required)
  - `variables[].secret` (boolean): Encrypt it and hide its value from most readers. Leave out to keep what it is now (a new variable is plain).
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `PATCH /v1/projects/{project}/apps/{app}/env/{kind}`.

### delete_env_var

Delete one variable: the general one, or with `branch` the one for that git branch. The running app keeps it until the next deploy. Deleting a secret needs a project admin, the owner, or `secrets:read`. Call with `dry_run: true` first.

Kind: changes state, destructive (dry-run it first).

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `environment` ("production" | "preview", required): `production`, or `preview` (the variables every preview of the app uses).
- `key` (string, required)
- `branch` (string): Delete the variable for this git branch (preview only). Leave out for the general variable of that name.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `DELETE /v1/projects/{project}/apps/{app}/env/{kind}/{key}`.

### list_shared_env_vars

List the account's shared variables, by name, each with where it applies (`environments`) and the projects it is linked to. The owner sees all; anyone else sees those linked to projects they may see. A plain value is shown; a secret's `value` is always null. Every app of a linked project gets them at its next deploy, unless the app has its own variable of the same name.

Kind: reads.

Inputs:

- none

Calls: `GET /v1/env/shared`.

### set_shared_env_vars

Create or replace shared (account-level) variables, all or none, and link them to projects: every app of a linked project gets them at its next deploy, and an app's own variable of the same name wins. Variables not listed are kept. The answer does not echo values. Takes effect on the next deploy: call redeploy afterwards. Owner only; needs the `deploy` scope and a token with no project list.

Kind: changes state.

Inputs:

- `variables` (array of object, required): One or many; all are set or none.
  - `variables[].key` (string, required): Letters, digits and underscores; not starting with a digit. `PORT` is reserved.
  - `variables[].value` (string): Leave out to keep an existing variable's value (to change only where it applies). Required for a new one.
  - `variables[].secret` (boolean): Encrypt it and never show it again. Leave out to keep what it is now (a new variable is plain).
  - `variables[].environments` (array of "production" | "preview", required): `production`, `preview` or both.
  - `variables[].projects` (array of string, required): Project slugs to link it to. Replaces the current links; an empty list unlinks it.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `PATCH /v1/env/shared`.

### delete_shared_env_var

Delete a shared variable and its links. Apps keep it until their next deploy. Owner only. Call with `dry_run: true` first.

Kind: changes state, destructive (dry-run it first).

Inputs:

- `key` (string, required)
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `DELETE /v1/env/shared/{key}`.

### list_domains

List an app's custom domains, each with its status (`pending` or `verified`), the DNS record to create, `check` (the last DNS check by the server, which checks on its own: when, whether it passed, what DNS answered and, when wrong, the record to fix), `misconfiguredSince` (set when a verified domain's DNS no longer points at the server: `Invalid configuration`; it keeps serving) and, `branch` (the git branch whose preview it serves; null for production) and, for a domain that redirects instead of serving the app, `redirect` (where to, and the HTTP status).

Kind: reads.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.

Calls: `GET /v1/projects/{project}/apps/{app}/domains`.

### list_all_domains

List the custom domains of every project the caller can see (or of one project), each with its project, app, environment, DNS status (`pending` or `verified`), certificate state, the last DNS `check`, `misconfiguredSince` (`Invalid configuration`: verified, but DNS no longer points at the server), where it redirects (null when it serves the app) and when it was added. Use list_domains for one app's DNS records.

Kind: reads.

Inputs:

- `project` (string): Project slug or id.

Calls: `GET /v1/domains`.

### add_domain

Add a custom domain to an app's production environment, or with `branch` to the preview of a git branch. It starts `pending`. The answer holds the DNS `record` to create at the DNS provider (and, for a subdomain, an `alternative` CNAME), and with `pair` the same for the other half as `companion`; after the records exist, call verify_domain for each. A domain either serves the app or, with redirect_to, redirects to another domain of the same app (path and query kept, answered by the proxy). Needs the `domains` scope and a project admin. A name that belongs to another app answers `conflict`. A wildcard (`*.example.com`) is added the same way: the record to create is named `*.example.com`; verify_domain checks a random name under it. When the name's zone is managed in Basecamp the A record is created at the provider too (`dnsRecords` in the answer lists what was created, kept, replaced or left as a conflict, and a `warning` says when the provider refused: the domain is added all the same) and the domain is checked at once; otherwise create the record by hand. Call with `dry_run: true` first to see which records would be created or replaced.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `hostname` (string, required): For example shop.example.com, or a wildcard such as *.example.com (every name one label below example.com serves the app; it needs a wildcard DNS record named *.example.com, each name gets a certificate on its first visit, and a domain added on its own wins over it). Lowercase, no IP address. A wildcard can redirect but cannot be a redirect target and has no pair.
- `redirect_to` (string): Make the name redirect to this other domain of the app (it must already be added and serve the app) instead of serving the app.
- `redirect_status` (301 | 302 | 307 | 308): The redirect's HTTP status (default 308). Only with redirect_to or a pair that redirects.
- `branch` (string or null): Serve this git branch's preview instead of production (null or omitted: production). Both halves of a pair get it; a redirect takes its target's branch unless given. A branch domain follows the branch's live deployment, has no route while it has none, and is protected as a preview address. For an app from GitHub, a branch the repository does not have (and with no preview yet) is added anyway, and the answer carries a `warning`.
- `pair` ("apex-to-www" | "www-to-apex" | "both"): For an apex (example.com) or its www: add the other half too, in the same call. `apex-to-www` makes the apex redirect to www (the usual choice), `www-to-apex` the reverse, `both` serves the app on both. Not with redirect_to.
- `dns_record` (boolean): Create the DNS record at the provider when the name's zone is managed in Basecamp (a DNS connection holds it; see list_dns_zones). Default true there. Only the account owner changes DNS: for anyone else leave it out.
- `replace_dns_record` (boolean): Replace what the name already has at the provider (another A or AAAA, a CNAME) with the record this domain needs. Default false: those are reported in `dnsRecords.conflicts` and left.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/projects/{project}/apps/{app}/domains`.

### update_domain

Make a domain redirect to another domain of the same app (301, 302, 307 or 308; the path and query are kept; the proxy answers, the app is not reached), or serve the app again with redirect_to null, or change the environment it serves with `branch` (a git branch's preview, or null for production; a redirect stays in its target's environment). The target must serve the app: not itself, not a redirecting domain, not another app's. A domain that others redirect to cannot become a redirect. A verified domain changes at once. Needs the `domains` scope and a project admin. Call with `dry_run: true` first.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `domain` (string, required): The domain name, or its id.
- `redirect_to` (string or null): Redirect to this other domain of the app, or null to serve the app again. Omit to keep what it does now.
- `redirect_status` (301 | 302 | 307 | 308): The redirect's HTTP status (a new redirect gets 308). Omit to keep it.
- `branch` (string or null): Serve this git branch's preview, or null for production. Omit to keep the current one. A domain that others redirect to cannot leave their environment.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `PATCH /v1/projects/{project}/apps/{app}/domains/{domain}`.

### verify_domain

Check from the server that the domain's DNS points at it. The server also checks on its own (every minute for the first hour, then every 15 minutes for 14 days, then hourly; verified domains hourly), so a pending domain verifies itself once its record is in place; this checks now. On a pass the domain becomes `verified`, serves the live version and gets a certificate; on a miss it stays `pending` and `check` says what DNS returned and what was expected (DNS can take minutes to spread). Safe to repeat. Needs the `domains` scope.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `domain` (string, required): The domain name, or its id.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/projects/{project}/apps/{app}/domains/{domain}/verify`.

### check_domain_dns

Before add_domain (or for a domain already added): whether a connected DNS provider holds the name's zone and what is at the name now. Each name is `missing` (Basecamp can make the A record), `right` (already there), `conflict` (other records are at the name, listed in `found`: ask the person before replacing them), `unmanaged` (no connected zone can change it; `note` says why, for example a zone whose nameservers are elsewhere) or `unreadable`. A name in no known zone makes Basecamp ask the providers again, so a zone added there since is found. Changes nothing. Only the account owner.

Kind: reads.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `hostname` (string, required): The domain name, added or not yet, for example shop.example.com.
- `pair` (boolean): Also check its apex or www half, as add_domain with `pair` would add it.

Calls: `GET /v1/projects/{project}/apps/{app}/domains/dns-check`.

### set_domain_dns_record

Make the A record of a domain that is already added, at the connected provider that holds its zone: for a domain added before the zone was connected, or one whose name had other records. Without `replace` a name that has others is left alone and reported in `dnsRecords.conflicts`. The domain is checked right after. A name no connected zone can change answers `conflict` (`domain_dns_unmanaged`). Only the account owner. Call with `dry_run: true` first.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `domain` (string, required): The domain name, or its id.
- `replace` (boolean): Delete the other A, AAAA, CNAME or ALIAS records at the name first (a CNAME or ALIAS before the A record is made: the name has no address for a moment, and it is put back if the A is refused). Only with the person's yes: check_domain_dns shows what would go.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/projects/{project}/apps/{app}/domains/{domain}/dns-record`.

### remove_domain

Remove a custom domain: it stops answering at once. The app's automatic address is not affected. The DNS records Basecamp made for it at the provider (when its zone is managed here) are deleted too and no others; the answer's `dns` lists what was deleted and what was left and why (dns_records false leaves them all). Needs the `domains` scope. Call with `dry_run: true` first.

Kind: changes state, destructive (dry-run it first).

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `domain` (string, required): The domain name, or its id.
- `dns_records` (boolean): Also delete the DNS records Basecamp made for the domain at the provider (default true). Records it did not make are never deleted; one changed at the provider since is left, with a note. False keeps them all.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `DELETE /v1/projects/{project}/apps/{app}/domains/{domain}`.

### remove_preview

Remove a preview environment: its containers, address, images, logs and sources, and its deployments. Its address stops answering at once. Production is untouched. Needs the `deploy` scope. Call with `dry_run: true` first: the plan lists what would be removed.

Kind: changes state, destructive (dry-run it first).

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `environment_id` (string, required): The preview's id (`env_...`), from list_environments. Production cannot be removed here.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `DELETE /v1/projects/{project}/apps/{app}/environments/{environment}`.

### list_cron_jobs

List an app's cron jobs: schedule, time zone, path, whether it is enabled, when it runs next and its latest run. `source` is `api` or `vercel.json` (a deploy keeps those in step with the file). Returns `{ items, limit }`.

Kind: reads.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.

Calls: `GET /v1/projects/{project}/apps/{app}/cron`.

### create_cron_job

Create a cron job: on the schedule the server calls `path` on the app's live production version with GET and `Authorization: Bearer <CRON_SECRET>`. The app's first job makes its secret, which reaches the app with its next deploy (the answer's `note` says so). At most 20 per app. Needs the `deploy` scope. Use `dry_run: true` to see the next run first.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `schedule` (string, required): Five fields, `minute hour day-of-month month day-of-week`, for example `*/15 * * * *`; also @hourly @daily @weekly @monthly @yearly.
- `time_zone` (string): An IANA time zone such as Europe/London. Default UTC.
- `path` (string, required): The path called with GET, starting with /, for example /api/cron/cleanup.
- `enabled` (boolean): Default true.
- `timeout_seconds` (integer): How long a call may take. Default 60.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/projects/{project}/apps/{app}/cron`.

### update_cron_job

Change a cron job's schedule, time zone, path, timeout, or turn it on or off with `enabled`. Fields left out are kept. Changing the timing works out the next run from now. Needs the `deploy` scope.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `job_id` (string, required): Cron job id (starts with `crn_`), from list_cron_jobs.
- `schedule` (string): Five fields, `minute hour day-of-month month day-of-week`, for example `*/15 * * * *`; also @hourly @daily @weekly @monthly @yearly.
- `time_zone` (string): An IANA time zone such as Europe/London. Default UTC.
- `path` (string): The path called with GET, starting with /, for example /api/cron/cleanup.
- `enabled` (boolean): Default true.
- `timeout_seconds` (integer): How long a call may take. Default 60.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `PATCH /v1/projects/{project}/apps/{app}/cron/{job}`.

### delete_cron_job

Delete a cron job and its run history. A call already in progress is not stopped. A job from `vercel.json` comes back on the next production deploy unless it is removed from the file. Needs the `deploy` scope. Call with `dry_run: true` first.

Kind: changes state, destructive (dry-run it first).

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `job_id` (string, required): Cron job id (starts with `crn_`), from list_cron_jobs.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `DELETE /v1/projects/{project}/apps/{app}/cron/{job}`.

### run_cron_job

Call the job's path now, once, whether or not it is enabled. Returns at once with the run, `running` until the app answers: read it with list_cron_runs. It is recorded as `skipped` (with the reason) when the previous run is still going or the app has no live version. Needs the `deploy` scope.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `job_id` (string, required): Cron job id (starts with `crn_`), from list_cron_jobs.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/projects/{project}/apps/{app}/cron/{job}/run`.

### list_cron_runs

A cron job's runs, newest first: when, outcome (`running`, `succeeded`, `failed`, `timed_out`, `skipped`, `missed`), the app's status code, duration and a short `error`. Runs are kept 30 days. Returns `{ items, nextCursor }`.

Kind: reads.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `job_id` (string, required): Cron job id (starts with `crn_`), from list_cron_jobs.
- `limit` (integer): How many items, 1 to 100. Default 50.
- `cursor` (string): The previous page's `nextCursor`; leave out for the first page.

Calls: `GET /v1/projects/{project}/apps/{app}/cron/{job}/runs`.

### list_flags

List a project's feature flags with their variants and their settings (on or off, off variant, fallthrough, rules, rollout) in production and preview. Needs the `flags:read` scope. Returns `{ items, limit }`.

Kind: reads.

Inputs:

- `project` (string, required): Project slug or id.
- `archived` (boolean): Also list archived flags.

Calls: `GET /v1/projects/{project}/flags`.

### get_flag

One flag with its variants and its full settings in each environment: the ordered rules (with their ids) and the rollout. Needs the `flags:read` scope.

Kind: reads.

Inputs:

- `project` (string, required): Project slug or id.
- `flag` (string, required): The flag's slug or id (`flg_...`).

Calls: `GET /v1/projects/{project}/flags/{flag}`.

### create_flag

Create a feature flag, off in production and preview. Then change it with configure_flag. At most 200 per project; a slug stays taken after archiving. Needs the developer role and the `flags:write` scope. Use `dry_run: true` to check the input first.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `slug` (string, required): What the app asks for, for example `new-checkout`. Lowercase letters, digits, dashes and underscores. Unique in the project.
- `type` ("boolean" | "string" | "number" | "json", required)
- `description` (string)
- `variants` (array of object): Left out for a boolean flag (`off` is false, `on` is true). Needed for the other types: each variant's value is of the flag's type.
  - `variants[].name` (string, required): What rules and rollouts call this value, for example `on`.
  - `variants[].value` (any, required): The value the app gets: a boolean, string or number as the flag's type says, or any JSON for a `json` flag.
- `off_variant` (string): What it serves while off. Default: the first variant.
- `fallthrough` (string): What it serves when on and no rule applies. Default: the second variant.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/projects/{project}/flags`.

### update_flag

Change a flag's description, or replace its variants. The type and slug never change. Needs the developer role and the `flags:write` scope.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `flag` (string, required): The flag's slug or id (`flg_...`).
- `description` (string)
- `variants` (array of object): The whole list, replacing the old one. A variant that an off value, fallthrough, rule or rollout uses cannot be left out.
  - `variants[].name` (string, required): What rules and rollouts call this value, for example `on`.
  - `variants[].value` (any, required): The value the app gets: a boolean, string or number as the flag's type says, or any JSON for a `json` flag.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `PATCH /v1/projects/{project}/flags/{flag}`.

### configure_flag

Turn a flag on or off in an environment and change its off variant, fallthrough, rules or percentage rollout. Fields left out are kept. Apps see the change within seconds, with no redeploy. Needs the developer role and the `flags:write` scope. Use `dry_run: true` first for a change to production.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `flag` (string, required): The flag's slug or id (`flg_...`).
- `environment` ("production" | "preview", required): `production` or `preview`: a flag has its own settings in each.
- `enabled` (boolean): Off serves `off_variant` to everyone and ignores rules and rollout.
- `off_variant` (string)
- `fallthrough` (string): Served when on and no rule matched and there is no rollout (or the context lacks the rollout's key).
- `rules` (array of object): The whole ordered list, replacing the old; the first rule that matches decides. Leave out `id` for a new rule. Operators: is, is_not, one_of, contains, starts_with, greater_than, less_than, semver_equal, semver_greater, semver_less. Values are compared as text.
  - `rules[].id` (string): Names the rule in answers (`ruleId`). Made by the server when left out.
  - `rules[].attribute` (string, required): The context attribute to look at, for example `plan`.
  - `rules[].operator` ("is" | "is_not" | "one_of" | "contains" | "starts_with" | "greater_than" | "less_than" | "semver_equal", required): `is`, `is_not` (one value), `one_of`, `contains`, `starts_with` (any of the values), `greater_than`, `less_than` (a number), `semver_equal`, `semver_greater`, `semver_less` (a version such as 1.4.0). Values are compared as text, so `true` and "true" are equal. An attribute the context lacks matches nothing, except under `is_not`.
  - `rules[].values` (array of string or number or boolean, required)
  - `rules[].variant` (string, required): The variant served when the rule matches.
- `rollout` (object or null): After the rules: `{ by, split: [{ variant, percent }] }` with percentages adding up to 100, by a stable attribute (default `userId`). Null removes it.
  - `rollout.by` (string): The context attribute that decides which share a caller is in; the same value always lands in the same share. Default `userId`. Default: `"userId"`.
  - `rollout.split` (array of object, required): A percentage for each variant; they add up to 100.
    - `rollout.split[].variant` (string, required)
    - `rollout.split[].percent` (number, required)
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `PATCH /v1/projects/{project}/flags/{flag}/environments/{environment}`.

### archive_flag

Archive a flag: apps stop receiving it at once (their code falls back to its default) and it cannot be changed. Its slug stays taken; unarchive_flag brings it back. Needs the developer role and the `flags:write` scope. Call with `dry_run: true` first.

Kind: changes state, destructive (dry-run it first).

Inputs:

- `project` (string, required): Project slug or id.
- `flag` (string, required): The flag's slug or id (`flg_...`).
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/projects/{project}/flags/{flag}/archive`.

### unarchive_flag

Bring an archived flag back with the settings it had; apps receive it again. Needs the developer role and the `flags:write` scope.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `flag` (string, required): The flag's slug or id (`flg_...`).
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/projects/{project}/flags/{flag}/unarchive`.

### evaluate_flags

Say what each flag serves for a context in an environment, and why (`off`, `rule` with its id, `rollout`, `fallthrough`, or `error`): the same answer an app's SDK computes. Changes nothing. Needs the `flags:read` scope. Returns `{ environment, results }`.

Kind: reads.

Inputs:

- `project` (string, required): Project slug or id.
- `environment` ("production" | "preview", required): `production` or `preview`: a flag has its own settings in each.
- `flags` (array of string): Only these slugs. Default: every flag that is not archived.
- `context` (object): Attributes of whoever is asking, for example `{ "userId": "u_1", "plan": "pro" }`.

Calls: `POST /v1/flags/evaluate`.

### list_notification_channels

List a project's notification channels (webhooks and email): what each is, where it goes (a webhook's address is masked, never shown) and which of `deploy.failed`, `app.down` (also sends the recovery), `cron.failed`, `backup.failed`, `domain.misconfigured` (also sends the recovery) `update.waiting` and `disk.high` (the server's channels only) it hears about. Needs the `deploy` scope and a project admin (or the owner) behind the token. Returns `{ items }`.

Kind: reads.

Inputs:

- `project` (string, required): Project slug or id.

Calls: `GET /v1/projects/{project}/notifications/channels`.

### add_notification_channel

Add a channel that hears about the project's deploy failures, apps going down and recovering, cron failures and backup failures. A webhook posts a Slack, Discord or plain JSON message; email needs the owner's SMTP settings (otherwise `conflict`, reason `smtp_not_configured`). Run test_notification_channel afterwards. At most 20 per project. Needs the `deploy` scope and a project admin. Use `dry_run: true` to check the input first.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `name` (string, required): A name for the channel, unique in the project.
- `kind` ("webhook" | "email", required)
- `url` (string): A webhook's address (it carries a token and is never shown again). Required for `webhook`.
- `format` ("slack" | "discord" | "json"): A webhook's message format. Default `json`.
- `to` (array of string): An email channel's recipients. Required for `email`; the owner must have saved SMTP settings.
- `events` (array of "deploy.failed" | "app.down" | "cron.failed" | "backup.failed" | "domain.misconfigured" | "update.waiting" | "disk.high"): The events it hears about. Default: all of them.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/projects/{project}/notifications/channels`.

### test_notification_channel

Send a test message to a channel now. Returns `{ ok, error }`: `error` says why it did not arrive (never the address). Needs the `deploy` scope and a project admin.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `channel` (string, required): The channel's name or id (`ntf_...`), from list_notification_channels.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/projects/{project}/notifications/channels/{channel}/test`.

### remove_notification_channel

Delete a notification channel and its delivery history. Whatever it was sent to stops hearing about the project. Needs the `deploy` scope and a project admin. Call with `dry_run: true` first.

Kind: changes state, destructive (dry-run it first).

Inputs:

- `project` (string, required): Project slug or id.
- `channel` (string, required): The channel's name or id (`ntf_...`).
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `DELETE /v1/projects/{project}/notifications/channels/{channel}`.

### list_databases

List the account's databases (Postgres and Redis, which runs Valkey), each with its kind, version, status (`creating`, `running`, `failed` with `statusReason`), memory and the projects and apps it is connected to. The owner sees all of them, anyone else those connected to their projects. Never shows a password: use get_database for the connection.

Kind: reads.

Inputs:

- `project` (string): Only the databases connected to this project. Leave out for the whole account.

Calls: `GET /v1/storage`.

### create_database

Create a database in its own container on a private network, with a generated password; it is not reachable from the internet. Returns at once with status `creating`: poll get_database until `running` (a `failed` one says why). Needs the owner and the `deploy` scope. Then attach_database gives an app its connection string.

Kind: changes state.

Inputs:

- `kind` ("postgres" | "redis", required): `postgres`, or `redis` (runs Valkey 9, same protocol).
- `name` (string, required): What to call it; the slug made from it is also its host name on the private network.
- `version` (string): The major: 16, 17 or 18 for Postgres (default 18); 9 for Redis.
- `memory_mb` (integer): Memory limit in MiB. Default 256 (Redis 128).
- `extensions` (array of "vector"): Postgres only: `["vector"]` runs the pgvector image and makes the `vector` extension in the database. Fixed at creation: it cannot be added or removed later.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/storage/services`.

### get_database

One database: status, memory, public access, the projects and apps it is connected to and `connection` (host, port, user, password, the connection string). The connection is non-null only if these credentials may read secrets (the owner, a project admin of a connected project, or a token with `secrets:read`); for anyone else it is null. The password is in the structured result only, never in the text.

Kind: reads.

Inputs:

- `database` (string, required): The database's slug or id (`svc_...`).

Calls: `GET /v1/storage/services/{service}`.

### attach_database

Connect a database to an app in any project: the connection string is injected as a secret variable (unless `sensitive` is false), from the app's next deploy, into the environments named (both by default; a preview shares the production database in this version). Redeploy the app afterwards. Needs the developer role on the app's project and the `deploy` scope; anyone but the owner connects only one already connected to a project they belong to.

Kind: changes state.

Inputs:

- `database` (string, required): The database's slug or id.
- `app` (string, required): The app: its id (`app_...`), or its slug together with `project`.
- `project` (string): The app's project (slug or id). Needed when `app` is a slug; not when it is an id.
- `variable` (string): The variable to inject. Default `DATABASE_URL` (Postgres) or `REDIS_URL` (Redis).
- `environments` (array of "production" | "preview"): Which environments of the app get the variables. Default both.
- `sensitive` (boolean): Whether the values are secrets. Default true.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/storage/services/{service}/attachments`.

### detach_database

Take the connection string away from an app, from its next deploy. The data stays in the database. Call with `dry_run: true` first. Needs the developer role on the app's project and the `deploy` scope.

Kind: changes state, destructive (dry-run it first).

Inputs:

- `database` (string, required): The database's slug or id.
- `app` (string, required): The app: its id (`app_...`), or its slug together with `project`.
- `project` (string): The app's project (slug or id). Needed when `app` is a slug; not when it is an id.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `DELETE /v1/storage/services/{service}/attachments/{app}`.

### delete_database

Delete a database: its container, its volume and every row in it, and its connections. Cannot be undone. Needs the owner and the `delete` scope. Call with `dry_run: true` first, and list_backups to see whether a backup exists.

Kind: changes state, destructive (dry-run it first).

Inputs:

- `database` (string, required): The database's slug or id.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `DELETE /v1/storage/services/{service}`.

### restart_database

Recreate the database's container on the same volume. Connections drop for a few seconds and the status is `creating` until it answers again: poll get_database. Needs the owner and the `deploy` scope.

Kind: changes state.

Inputs:

- `database` (string, required): The database's slug or id.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/storage/services/{service}/restart`.

### list_backups

List backups, newest first: target, status, size, when, and whether the copy off the server worked (`remote.status`). Postgres databases and the server's own database are backed up daily; Redis is not dumped. Owner only. Returns `{ items, nextCursor }`.

Kind: reads.

Inputs:

- `limit` (integer): How many items, 1 to 100. Default 50.
- `cursor` (string): The previous page's `nextCursor`; leave out for the first page.
- `kind` ("platform" | "service"): `platform` (the server's own database) or `service` (a database).
- `database` (string): Only this database's backups: its id (`svc_...`).
- `status` ("running" | "succeeded" | "failed")

Calls: `GET /v1/backups`.

### run_backup

Take a backup now: the server's own database and every Postgres database, or one target. Returns at once with the backups `running`: poll list_backups until each is `succeeded` or `failed`. Owner only.

Kind: changes state.

Inputs:

- `target` (string): `platform`, or a database by its name. Leave out for all of them.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/backups/run`.

### restore_database

Replace what a Postgres database holds with one of its backups, in one transaction (if it fails, nothing changes). Anything written since the backup is lost for the tables the backup has. Connected apps keep running. Needs the owner or a project admin of a connected project, and the `delete` scope. Call with `dry_run: true` first: it refuses a backup that cannot be restored and says what is replaced.

Kind: changes state, destructive (dry-run it first).

Inputs:

- `database` (string, required): The database's slug or id.
- `backup_id` (string, required): One of this database's own backups (`bak_...`), from list_backups.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/storage/services/{service}/restore`.

### list_buckets

List the account's buckets (S3-compatible object storage), each public or private, with its size limit, status and the projects and apps it is connected to. The owner sees all of them, anyone else those connected to their projects. Never shows access keys.

Kind: reads.

Inputs:

- `project` (string): Only the buckets connected to this project. Leave out for the whole account.

Calls: `GET /v1/storage`.

### create_bucket

Create a bucket, private unless `public`. Returns at once with status `creating` (the first bucket on a server also starts the storage, which takes longer): poll list_buckets until `running`. Needs the owner and the `deploy` scope. Then attach_bucket gives an app its `S3_*` variables.

Kind: changes state.

Inputs:

- `name` (string, required): Lowercase letters, digits and dashes. Unique in the account.
- `public` (boolean): Default false. Public means every object is readable by anyone who knows its address.
- `max_size_mb` (integer): A size limit in MiB. Default none.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/storage/buckets`.

### attach_bucket

Connect a bucket to an app in any project: give the app its own access key for the bucket and the variables `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` (and `S3_FORCE_PATH_STYLE`, `S3_PUBLIC_URL`) from the app's next deploy, and allow the app's addresses in the bucket's CORS rule. Redeploy the app afterwards. Needs the developer role on the app's project and the `deploy` scope; anyone but the owner connects only one already connected to a project they belong to.

Kind: changes state.

Inputs:

- `bucket` (string, required): The bucket's name or id (`bkt_...`).
- `app` (string, required): The app: its id (`app_...`), or its slug together with `project`.
- `project` (string): The app's project (slug or id). Needed when `app` is a slug; not when it is an id.
- `prefix` (string): What the variables start with, capital letters. Default `S3`.
- `environments` (array of "production" | "preview"): Which environments of the app get the variables. Default both.
- `sensitive` (boolean): Whether the values are secrets. Default true.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/storage/buckets/{bucket}/attachments`.

### detach_bucket

Delete the app's access key for the bucket (the running app loses access at once) and remove its variables from the next deploy. The objects stay. Call with `dry_run: true` first. Needs the developer role on the app's project and the `deploy` scope.

Kind: changes state, destructive (dry-run it first).

Inputs:

- `bucket` (string, required): The bucket's name or id.
- `app` (string, required): The app: its id (`app_...`), or its slug together with `project`.
- `project` (string): The app's project (slug or id). Needed when `app` is a slug; not when it is an id.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `DELETE /v1/storage/buckets/{bucket}/attachments/{app}`.

### delete_bucket

Delete a bucket and every object in it. Cannot be undone, and there is no backup of the objects unless one was made. Refused while apps are connected unless `force`. Needs the owner and the `delete` scope. Call with `dry_run: true` first: it says how many objects and how much data would be lost.

Kind: changes state, destructive (dry-run it first).

Inputs:

- `bucket` (string, required): The bucket's name or id.
- `force` (boolean): Delete even though apps are connected: they lose their storage.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `DELETE /v1/storage/buckets/{bucket}`.

### list_objects

List one folder level of a bucket: `folders` (prefixes ending in `/`) and `items` (key, size, last modified), in key order, a page at a time. Needs the bucket running. Returns `{ prefix, folders, items, nextCursor }`.

Kind: reads.

Inputs:

- `bucket` (string, required): The bucket's name or id.
- `prefix` (string): The folder to list: empty for the top, else ending in `/`.
- `limit` (integer): How many entries, 1 to 1000. Default 100.
- `cursor` (string): The previous page's `nextCursor`; leave out for the first page.

Calls: `GET /v1/storage/buckets/{bucket}/objects`.

### get_project

One project: its id, name, slug and when it was made. list_projects gives every project with its apps in one call.

Kind: reads.

Inputs:

- `project` (string, required): Project slug or id.

Calls: `GET /v1/projects/{project}`.

### update_project

Rename a project. Its slug, which addresses and commands use, is stable. Needs the `deploy` scope and a project admin (or the owner).

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `name` (string, required): The new name. The slug never changes.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `PATCH /v1/projects/{project}`.

### list_members

List the people in a project with their role (`admin`, `developer`, `viewer`). Any member of the project may read it. Returns `{ items }`.

Kind: reads.

Inputs:

- `project` (string, required): Project slug or id.

Calls: `GET /v1/projects/{project}/members`.

### set_member_role

Change a member's role on a project; it applies from their next request. A project admin may set developer or viewer on a developer or viewer; anything that involves the admin role is the owner's. Needs the elevated `members:manage` scope.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `user` (string, required): The member's user id (`usr_...`) or email.
- `role` ("admin" | "developer" | "viewer", required): `admin`, `developer` or `viewer`.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `PATCH /v1/projects/{project}/members/{user}`.

### remove_member

Take a person out of a project: from their next request they cannot see it, a token of theirs limited to it grants nothing, and the invites they made for it that are still waiting stop working. Their login and their other projects are untouched. Removing an admin is the owner's. Needs the elevated `members:manage` scope. Call with `dry_run: true` first.

Kind: changes state, destructive (dry-run it first).

Inputs:

- `project` (string, required): Project slug or id.
- `user` (string, required): The member's user id (`usr_...`) or email.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `DELETE /v1/projects/{project}/members/{user}`.

### create_invite

Invite someone by email with a role on each of one or more projects. No email is sent: the answer's `link` (valid seven days, single use) is shown once, and only in the structured result, never in the text; hand it to the person. The owner may invite to any project as any role; an admin only to their own projects as developer or viewer. Needs the elevated `members:manage` scope.

Kind: changes state.

Inputs:

- `email` (string, required): Who to invite.
- `projects` (array of object, required): The projects to join and the role on each.
  - `projects[].project` (string, required): Project slug or id.
  - `projects[].role` ("admin" | "developer" | "viewer", required): `admin`, `developer` or `viewer`.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/invites`.

### list_invites

List the invites still waiting (not used, revoked or expired) that you may manage: all for the owner, those that name only projects you administer for an admin. The links are not shown again. Needs the elevated `members:manage` scope. Returns `{ items }`.

Kind: reads.

Inputs:

- none

Calls: `GET /v1/invites`.

### revoke_invite

Revoke an invite that has not been used: its link stops working at once. Needs the elevated `members:manage` scope. Call with `dry_run: true` first.

Kind: changes state, destructive (dry-run it first).

Inputs:

- `invite` (string, required): Invite id (`inv_...`), from list_invites.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `DELETE /v1/invites/{invite}`.

### list_users

List everyone with a login, each with their projects and roles. Owner only, and the token needs the elevated `members:manage` scope and no project list. Returns `{ items }`.

Kind: reads.

Inputs:

- none

Calls: `GET /v1/users`.

### remove_user

Remove a person's login: their sessions and tokens stop working at once, their memberships go and the invites they made that are still waiting stop working; the audit history stays. The owner cannot be removed. Owner only, and the token needs the elevated `members:manage` scope and no project list. Call with `dry_run: true` first.

Kind: changes state, destructive (dry-run it first).

Inputs:

- `user` (string, required): User id (`usr_...`), from list_users.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `DELETE /v1/users/{user}`.

### server_doctor

Check the server: disk, memory, Docker, the builder image, certificates, the latest backup and its off-server copy, the version, migrations, services and object storage. Each check is `ok`, `warn` or `fail` with what was found and what to do. It answers whatever it finds: read `ok`. Owner only; needs the `deploy` scope.

Kind: reads.

Inputs:

- none

Calls: `GET /v1/server/doctor`.

### get_server_update

The server's version, the releases newer than it (`releases`, newest first, each with its notes and whether it has breaking changes), whether the update to the newest crosses a breaking release (`breaking`), the two switches (`checkAutomatically`, `updateAutomatically`), whether an update can be started from here (`canUpdate`; when false, `command` is what a person runs on the server) and how the last update went (`update.state`: none, requested, running, succeeded or failed, with the end of its log). Owner only; needs the `deploy` scope.

Kind: reads.

Inputs:

- none

Calls: `GET /v1/server/update`.

### check_server_update

Ask GitHub's public releases for a newer version now, instead of waiting for the 6-hourly check, and answer with the state as get_server_update does. A check that fails says why in `checkError` and keeps the releases of the last one that worked. With `updateAutomatically` on, a newer release without breaking changes is started by this check. Owner only; needs the `deploy` scope.

Kind: changes state.

Inputs:

- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/server/update/check`.

### set_server_update_settings

Turn the 6-hourly check for new releases and automatic updates on or off; a switch left out is kept. Turn automatic updates on only when the owner asked for it: the server then restarts on its own. Owner only; needs the `deploy` scope.

Kind: changes state.

Inputs:

- `check_automatically` (boolean): Ask GitHub for new releases every 6 hours. Default on.
- `update_automatically` (boolean): Install a newer release by itself when a check finds one. Default off. A release with breaking changes is never installed automatically.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `PATCH /v1/server/update`.

### start_server_update

Replace the running server with a newer release. The updater on the server does it and the server restarts, so calls fail for a moment: poll get_server_update until `update.state` is `succeeded` or `failed` (a failed update puts the old version back). Refused with `conflict` when an update is already requested or running, when the version is not on offer, when a release on the way has breaking changes and `accept_breaking` is not true (show the owner the notes of the releases in `detail.versions` first), and when the server has no updater: then tell the owner the command in the hint (`sudo camp-admin upgrade --version <version>`), which only a person on the server can run. Owner only; needs the `deploy` scope. Call with `dry_run: true` first.

Kind: changes state, destructive (dry-run it first).

Inputs:

- `version` (string): One of the versions in get_server_update's `releases`. Default: the newest.
- `accept_breaking` (boolean): Go ahead although a release on the way has breaking changes. Only after the owner has read those notes and agreed.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/server/update/start`.

### get_host_usage

The server's own CPU, memory and the free disk of its data directory over the last hour, day or 7 days. Returns `{ points, latest, resolution, ... }`. Owner only.

Kind: reads.

Inputs:

- `range` ("1h" | "24h" | "7d"): How far back: `1h` or `24h` by the minute, `7d` by the hour. Default: `"1h"`.

Calls: `GET /v1/usage/host`.

### get_backup

One backup: target, status, size, when, whether the copy off the server worked (`remote`) and why it failed. Owner only; needs the `deploy` scope.

Kind: reads.

Inputs:

- `backup_id` (string, required): Backup id (`bak_...`), from list_backups.

Calls: `GET /v1/backups/{backup}`.

### get_backup_settings

The backup schedule (`dailyAt`, server time), how many daily and weekly backups are kept, and the off-server S3 target (never its secret key). Owner only; needs the `deploy` scope.

Kind: reads.

Inputs:

- none

Calls: `GET /v1/backups/settings`.

### update_backup_settings

Change the daily backup time, how many are kept, or the off-server S3 target. Fields left out are kept. The target's secret key goes in and is never returned. Run test_backup_target after changing the target. Owner only; needs the `deploy` scope.

Kind: changes state.

Inputs:

- `daily_at` (string): `HH:MM`, 24 hours, server time.
- `keep_daily` (integer)
- `keep_weekly` (integer)
- `off_server` (object or null): The off-server target; null removes it. Leave the field out to keep it as it is.
  - `off_server.endpoint` (string, required): An S3-compatible address, for example `https://s3.eu-central-1.amazonaws.com`.
  - `off_server.region` (string, required)
  - `off_server.bucket` (string, required)
  - `off_server.access_key_id` (string, required)
  - `off_server.secret_access_key` (string): Write-only: it is never shown again. Leave out to keep the one saved.
  - `off_server.prefix` (string): Every object key starts with this. No leading slash.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `PATCH /v1/backups/settings`.

### test_backup_target

Write a small object to the saved off-server bucket and delete it again. Answers `{ ok, error }` either way: read `ok`. Owner only; needs the `deploy` scope.

Kind: changes state.

Inputs:

- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/backups/settings/test-target`.

### delete_backup

Delete a backup: its local file and its record. The copy in the off-server bucket is left to that bucket's own rules. Cannot be undone. Owner only; needs the `delete` scope. Call with `dry_run: true` first.

Kind: changes state, destructive (dry-run it first).

Inputs:

- `backup_id` (string, required): Backup id (`bak_...`), from list_backups.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `DELETE /v1/backups/{backup}`.

### update_notification_channel

Change a project channel's name, address, format, recipients or events; fields left out are kept, and `events` replaces the list (empty silences it). Needs the `deploy` scope and a project admin. Run test_notification_channel afterwards.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `channel` (string, required): The channel's name or id (`ntf_...`).
- `name` (string)
- `url` (string): A webhook's address (it carries a token and is never shown again).
- `format` ("slack" | "discord" | "json"): A webhook's message format.
- `to` (array of string): An email channel's recipients; the owner must have saved SMTP settings.
- `events` (array of "deploy.failed" | "app.down" | "cron.failed" | "backup.failed" | "domain.misconfigured" | "update.waiting" | "disk.high"): The events it hears about: `deploy.failed`, `app.down` (also sends the recovery), `cron.failed`, `backup.failed`, `domain.misconfigured` (also sends the recovery), `update.waiting` (a server channel only: a newer release with breaking changes that automatic updates did not install), `disk.high` (a server channel only: the disk is 85% full).
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `PATCH /v1/projects/{project}/notifications/channels/{channel}`.

### list_notification_deliveries

The project's most recent notification deliveries (up to 50, newest first): which event went to which channel, whether it arrived, how many tries and why it failed. Needs the `deploy` scope and a project admin. Returns `{ items }`.

Kind: reads.

Inputs:

- `project` (string, required): Project slug or id.

Calls: `GET /v1/projects/{project}/notifications/deliveries`.

### list_server_notification_channels

List the server's own notification channels. They hear the server's own events (such as a platform backup failure) and every project's. A webhook's address is masked. Owner only; needs the `deploy` scope. Returns `{ items }`.

Kind: reads.

Inputs:

- none

Calls: `GET /v1/notifications/channels`.

### add_server_notification_channel

Add a server channel (a Slack, Discord or JSON webhook, or an email list). It hears the server's own events and every project's: one channel with `app.down` tells you when any app on the server stops answering, with no channel to add per project. A webhook needs `url`, an email channel needs `to` and the SMTP settings (otherwise `conflict`, reason `smtp_not_configured`). Run test_server_notification_channel afterwards. Owner only; needs the `deploy` scope.

Kind: changes state.

Inputs:

- `name` (string, required): A name for the channel, unique among the server's.
- `kind` ("webhook" | "email", required)
- `url` (string): A webhook's address (it carries a token and is never shown again).
- `format` ("slack" | "discord" | "json"): A webhook's message format.
- `to` (array of string): An email channel's recipients; the owner must have saved SMTP settings.
- `events` (array of "deploy.failed" | "app.down" | "cron.failed" | "backup.failed" | "domain.misconfigured" | "update.waiting" | "disk.high"): The events it hears about: `deploy.failed`, `app.down` (also sends the recovery), `cron.failed`, `backup.failed`, `domain.misconfigured` (also sends the recovery), `update.waiting` (a server channel only: a newer release with breaking changes that automatic updates did not install), `disk.high` (a server channel only: the disk is 85% full).
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/notifications/channels`.

### update_server_notification_channel

Change a server channel's name, address, format, recipients or events; fields left out are kept, and `events` replaces the list. Owner only; needs the `deploy` scope.

Kind: changes state.

Inputs:

- `channel` (string, required): The channel's name or id (`ntf_...`).
- `name` (string)
- `url` (string): A webhook's address (it carries a token and is never shown again).
- `format` ("slack" | "discord" | "json"): A webhook's message format.
- `to` (array of string): An email channel's recipients; the owner must have saved SMTP settings.
- `events` (array of "deploy.failed" | "app.down" | "cron.failed" | "backup.failed" | "domain.misconfigured" | "update.waiting" | "disk.high"): The events it hears about: `deploy.failed`, `app.down` (also sends the recovery), `cron.failed`, `backup.failed`, `domain.misconfigured` (also sends the recovery), `update.waiting` (a server channel only: a newer release with breaking changes that automatic updates did not install), `disk.high` (a server channel only: the disk is 85% full).
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `PATCH /v1/notifications/channels/{channel}`.

### remove_server_notification_channel

Delete a server channel and its delivery history. Owner only; needs the `deploy` scope. Call with `dry_run: true` first.

Kind: changes state, destructive (dry-run it first).

Inputs:

- `channel` (string, required): The channel's name or id (`ntf_...`).
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `DELETE /v1/notifications/channels/{channel}`.

### test_server_notification_channel

Send a test message to a server channel now. Returns `{ ok, error }`: `error` says why it did not arrive (never the address). Owner only; needs the `deploy` scope.

Kind: changes state.

Inputs:

- `channel` (string, required): The channel's name or id (`ntf_...`).
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/notifications/channels/{channel}/test`.

### list_server_notification_deliveries

The most recent deliveries of the server's channels (up to 50, newest first). Owner only; needs the `deploy` scope. Returns `{ items }`.

Kind: reads.

Inputs:

- none

Calls: `GET /v1/notifications/deliveries`.

### get_smtp_settings

The SMTP settings that email channels send through: host, port, TLS mode, user, sender, and `passwordSet`. The password is never shown. `smtp` is null until the owner has set it up. Owner only; needs the `deploy` scope.

Kind: reads.

Inputs:

- none

Calls: `GET /v1/notifications/smtp`.

### update_smtp_settings

Set the SMTP settings email channels send through. The password goes in and is never returned. Run test_smtp_settings afterwards. Owner only; needs the `deploy` scope.

Kind: changes state.

Inputs:

- `host` (string, required)
- `port` (integer, required)
- `tls` ("none" | "starttls" | "tls", required): `tls`: encrypted from the first byte (port 465). `starttls`: upgrade after hello (port 587). `none`: plain text, for a relay on a trusted network.
- `username` (string or null)
- `password` (string): Write-only: never shown again. Leave out to keep the one saved.
- `from` (string, required): The sender address of every email.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `PATCH /v1/notifications/smtp`.

### remove_smtp_settings

Remove the SMTP settings, password included. Email channels stay but cannot send until settings are saved again. Owner only; needs the `deploy` scope. Call with `dry_run: true` first.

Kind: changes state, destructive (dry-run it first).

Inputs:

- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `DELETE /v1/notifications/smtp`.

### test_smtp_settings

Send a test email through the saved SMTP settings. Returns `{ ok, to, error }`. Owner only; needs the `deploy` scope.

Kind: changes state.

Inputs:

- `to` (string): Where to send it. Default: the caller's own address.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/notifications/smtp/test`.

### get_notification_settings

The owner's notification switch: whether webhooks may go to private, loopback and link-local addresses (off by default). Owner only; needs the `deploy` scope.

Kind: reads.

Inputs:

- none

Calls: `GET /v1/notifications/settings`.

### update_notification_settings

Allow or refuse webhooks to private, loopback and link-local addresses. Owner only; needs the `deploy` scope. Call with `dry_run: true` first when turning it on.

Kind: changes state.

Inputs:

- `allow_private_webhook_targets` (boolean, required): Allow webhooks to private network addresses. Turn on only for a receiver on your own network: otherwise a project admin could aim one at the server's internal services.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `PATCH /v1/notifications/settings`.

### update_database

Change a database's memory limit. The container is recreated on its volume, so it restarts and connections drop for a few seconds; poll get_database until `running`. Owner only; needs the `deploy` scope. Call with `dry_run: true` first.

Kind: changes state.

Inputs:

- `database` (string, required): The database's slug or id (`svc_...`).
- `memory_mb` (integer, required): The container's memory limit in MiB.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `PATCH /v1/storage/services/{service}`.

### get_bucket

One bucket: status, size limit, endpoint, region, its name on the endpoint, public address, what it holds and the apps it is connected to. `credentials` (the apps' access keys, secrets included) is non-null only if these credentials may read secrets (the owner, a project admin of a connected project, or a token with `secrets:read`). The keys are in the structured result only, never in the text.

Kind: reads.

Inputs:

- `bucket` (string, required): The bucket's name or id (`bkt_...`).

Calls: `GET /v1/storage/buckets/{bucket}`.

### update_bucket

Make a bucket public or private, or change its size limit; say at least one. Public means every object is readable by anyone: call with `dry_run: true` and get the person's agreement before turning it on. Owner only; needs the `deploy` scope.

Kind: changes state.

Inputs:

- `bucket` (string, required): The bucket's name or id.
- `public` (boolean): true: every object readable by anyone who knows its address. false: closed again at once.
- `max_size_mb` (integer or null): A size limit in MiB, or null for none.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `PATCH /v1/storage/buckets/{bucket}`.

### list_log_drains

The account's log drains: where each sends (an address is masked; keys and header values are never shown), which projects, sources and environments it carries, and its delivery status: when it last delivered, its last error, how many lines it sent and how many it dropped (thrown away, oldest first, because the receiver was down or slow). Needs the `deploy` scope and the owner or a project admin; an admin sees only drains set for projects they administer. Returns `{ items }`.

Kind: reads.

Inputs:

- none

Calls: `GET /v1/drains`.

### add_log_drain

Add a log drain. Lines are batched, retried, and never slow an app: when the receiver is down the oldest are dropped and counted. A private network address is refused unless the owner allowed it (update_notification_settings). An `https` drain is signed: the structured result's `signingSecret` (every delivery carries `X-Basecamp-Signature: sha256=<HMAC-SHA256 of the body>`) is shown only there, once, and never in the text, so tell the person to store it. Run test_log_drain afterwards. At most 10 drains. Needs the `deploy` scope and the owner or a project admin (an admin names projects they administer; only the owner may carry every project). Call with `dry_run: true` first.

Kind: changes state.

Inputs:

- `name` (string, required): A name, unique in the account.
- `destination` (object, required): Where it sends. `https`: `url` (an https address), `format` (`ndjson` or `json`), optional `headers`; signed. `datadog`: `site` and `apiKey`. `axiom`: `dataset`, `token`, optional `host`. `betterstack`: `host` (the source's ingesting host) and `token`. `syslog`: `host` and `port` (RFC 5424 over TLS, a certificate the system trusts). Keys are never shown again.
  - `destination.kind` ("https", required)
  - `destination.url` (string (uri), required)
  - `destination.format` ("ndjson" | "json"): `ndjson`: one JSON line per log line. `json`: one JSON array per delivery. Default: `"ndjson"`.
  - `destination.headers` (object): Extra headers, for example an Authorization header. Write-only: only their names are shown.
- `projects` (array of string): The projects it carries, by slug or id. Empty: every project (only the owner may). Left out: unchanged on update; every project on add.
- `sources` (array of "runtime" | "build" | "request"): `runtime` (what the app prints), `build` (the deployment's build and start log), `request` (one line per request). Default: all three.
- `environments` (array of "production" | "preview"): `production`, `preview`. Default: both.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/drains`.

### update_log_drain

Change a drain's name, destination, projects, sources or environments, or switch it off or on. Fields left out are kept. An https drain keeps its signing secret when its address changes. Needs the `deploy` scope and the owner or a project admin. Call with `dry_run: true` first.

Kind: changes state.

Inputs:

- `drain` (string, required): The drain's name or id (`drn_...`), from list_log_drains.
- `name` (string)
- `destination` (object): A new destination replaces the old one whole, keys included. A drain of another kind cannot become an `https` one (add a new drain).
  - `destination.kind` ("https", required)
  - `destination.url` (string (uri), required)
  - `destination.format` ("ndjson" | "json"): `ndjson`: one JSON line per log line. `json`: one JSON array per delivery. Default: `"ndjson"`.
  - `destination.headers` (object): Extra headers, for example an Authorization header. Write-only: only their names are shown.
- `projects` (array of string): The projects it carries, by slug or id. Empty: every project (only the owner may). Left out: unchanged on update; every project on add.
- `sources` (array of "runtime" | "build" | "request"): `runtime` (what the app prints), `build` (the deployment's build and start log), `request` (one line per request). Default: all three.
- `environments` (array of "production" | "preview"): `production`, `preview`. Default: both.
- `enabled` (boolean): false switches it off and keeps its settings.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `PATCH /v1/drains/{drain}`.

### remove_log_drain

Delete a drain; lines still waiting in its buffer are lost. Needs the `deploy` scope and the owner or a project admin. Call with `dry_run: true` first.

Kind: changes state, destructive (dry-run it first).

Inputs:

- `drain` (string, required): The drain's name or id (`drn_...`), from list_log_drains.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `DELETE /v1/drains/{drain}`.

### test_log_drain

Send one sample line to a drain now. Returns `{ ok, error, note }`: `error` says why it did not arrive (never the address or a key); `note` is set for a Datadog, Axiom or Better Stack drain, whose format is not verified against a live account yet: a sent line is not proof the service shows it. Needs the `deploy` scope and the owner or a project admin.

Kind: changes state.

Inputs:

- `drain` (string, required): The drain's name or id (`drn_...`), from list_log_drains.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/drains/{drain}/test`.

### list_dns_connections

The account's DNS connections: each one's provider (DigitalOcean, Porkbun or Cloudflare), the zones it reached when last checked (a zone marked read-only is visible but cannot be changed, for example a Porkbun domain with API Access off) and its last error. Tokens are never shown. Needs the `domains` scope and the owner. Returns `{ items }`.

Kind: reads.

Inputs:

- none

Calls: `GET /v1/dns/connections`.

### connect_dns_provider

Connect a DigitalOcean, Porkbun or Cloudflare account so its zones can be managed from here. The token is checked with the provider first (a refused token comes back with the provider's reason) and stored encrypted. A zone another connection already reaches is refused. Basecamp only calls the provider's API; it never answers DNS. Needs the `domains` scope and the owner. Call with `dry_run: true` first.

Kind: changes state.

Inputs:

- `name` (string, required): A name, unique in the account.
- `credentials` (object, required): `provider` and its secret: `digitalocean` or `cloudflare` with `token`; `porkbun` with `apiKey` and `secretKey` (API Access must also be switched on at Porkbun, for the whole account or for each domain, or the domain is listed read-only). The secret is stored encrypted and never shown again, so do not repeat it in a reply.
  - `credentials.provider` ("digitalocean", required)
  - `credentials.token` (string, required): A DigitalOcean personal access token with read and write scope on domains. Write-only: it is stored encrypted and never shown again.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/dns/connections`.

### update_dns_connection

Rename a connection, or replace its token. Fields left out are kept. Needs the `domains` scope and the owner. Call with `dry_run: true` first.

Kind: changes state.

Inputs:

- `connection` (string, required): The connection's name or id (`dns_...`), from list_dns_connections.
- `name` (string)
- `credentials` (object): A new token for the same provider; it is checked first.
  - `credentials.provider` ("digitalocean", required)
  - `credentials.token` (string, required): A DigitalOcean personal access token with read and write scope on domains. Write-only: it is stored encrypted and never shown again.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `PATCH /v1/dns/connections/{connection}`.

### disconnect_dns_provider

Forget a connection's token. Every record stays at the provider; Basecamp changes nothing there. Needs the `domains` scope and the owner. Call with `dry_run: true` first.

Kind: changes state, destructive (dry-run it first).

Inputs:

- `connection` (string, required): The connection's name or id (`dns_...`), from list_dns_connections.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `DELETE /v1/dns/connections/{connection}`.

### test_dns_connection

Check a connection's token with its provider now and list its zones. Returns `{ ok, error, zones }`; `error` is the provider's reason and never the token. Needs the `domains` scope and the owner.

Kind: changes state.

Inputs:

- `connection` (string, required): The connection's name or id (`dns_...`), from list_dns_connections.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/dns/connections/{connection}/test`.

### list_dns_zones

The zones of every connection with their provider, as each reached them when it was last checked; with `refresh: true`, asking each provider now. A connection whose last check failed, or that cannot be asked, is in `problems` and its zones are not listed. Needs the `domains` scope and the owner. Returns `{ items, problems }`.

Kind: reads.

Inputs:

- `refresh` (boolean): Ask every provider now and keep what it says. Default false: the zones each connection reached when it was last checked (connecting, test_dns_connection, replacing the token).

Calls: `GET /v1/dns/zones`.

### list_dns_records

A zone's records, read from the provider now: id, name (relative to the zone, `@` for the apex), type, value, TTL, priority, and `usedBy`, the app domain Basecamp serves on that name. `editable: false` records (the apex NS, SOA, types other than A, AAAA, CNAME, MX, TXT, CAA, SRV, NS and Porkbun's ALIAS) are shown and cannot be changed. Needs the `domains` scope and the owner. Returns `{ zone, items }`.

Kind: reads.

Inputs:

- `zone` (string, required): The zone's name, for example `example.com`, from list_dns_zones.

Calls: `GET /v1/dns/zones/{zone}/records`.

### add_dns_record

Add a record to a managed zone, applied at the provider at once. The value is checked first and nothing is sent when it is wrong: an IP for A and AAAA, a hostname for CNAME, MX, NS and ALIAS, no CNAME beside other records of the same name, no record at a name that has a CNAME, no A, AAAA, CNAME or second ALIAS beside an ALIAS, the provider's lowest TTL. ALIAS (a name, the apex included, pointing at a hostname) is Porkbun's only: DigitalOcean and Cloudflare refuse it. Needs the `domains` scope and the owner. Call with `dry_run: true` first.

Kind: changes state.

Inputs:

- `zone` (string, required): The zone's name, for example `example.com`, from list_dns_zones.
- `name` (string, required): The name relative to the zone: `@` for the apex, `www`, `_sip._tcp`, `*`. Never the full name, never a trailing dot.
- `type` ("A" | "AAAA" | "CNAME" | "MX" | "TXT" | "CAA" | "SRV" | "NS", required): One of A, AAAA, CNAME, MX, TXT, CAA, SRV, NS, ALIAS (ALIAS at Porkbun only). The apex's NS records, SOA and any other type cannot be changed from here.
- `value` (string, required): The record's value: an IP address for A and AAAA; a hostname without a trailing dot for CNAME, NS, ALIAS and the mail host of an MX; the text for TXT (no quotes); `weight port target` for SRV; `flags tag "value"` for CAA.
- `ttl` (integer or null): Seconds. Null or omitted lets the provider choose. The providers' lowest: DigitalOcean 30, Porkbun 600, Cloudflare 60.
- `priority` (integer or null): MX and SRV only (MX defaults to 10, SRV to 0); null for the other types.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/dns/zones/{zone}/records`.

### update_dns_record

Change a record of a managed zone; fields left out keep their value. Checked like add_dns_record, and applied at the provider at once. The apex NS and SOA cannot be changed. The plan warns when the name is an address of an app. Needs the `domains` scope and the owner. Call with `dry_run: true` first.

Kind: changes state.

Inputs:

- `zone` (string, required): The zone's name, for example `example.com`, from list_dns_zones.
- `record` (string, required): The record's id, from list_dns_records.
- `name` (string): The name relative to the zone: `@` for the apex, `www`, `_sip._tcp`, `*`. Never the full name, never a trailing dot.
- `type` ("A" | "AAAA" | "CNAME" | "MX" | "TXT" | "CAA" | "SRV" | "NS"): One of A, AAAA, CNAME, MX, TXT, CAA, SRV, NS, ALIAS (ALIAS at Porkbun only). The apex's NS records, SOA and any other type cannot be changed from here.
- `value` (string): The record's value: an IP address for A and AAAA; a hostname without a trailing dot for CNAME, NS, ALIAS and the mail host of an MX; the text for TXT (no quotes); `weight port target` for SRV; `flags tag "value"` for CAA.
- `ttl` (integer or null): Seconds. Null or omitted lets the provider choose. The providers' lowest: DigitalOcean 30, Porkbun 600, Cloudflare 60.
- `priority` (integer or null): MX and SRV only (MX defaults to 10, SRV to 0); null for the other types.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `PATCH /v1/dns/zones/{zone}/records/{record}`.

### delete_dns_record

Delete a record at the provider at once. The apex NS and SOA cannot be deleted. The plan warns when the name is an address of an app. Needs the `domains` scope and the owner. Call with `dry_run: true` first.

Kind: changes state, destructive (dry-run it first).

Inputs:

- `zone` (string, required): The zone's name, for example `example.com`, from list_dns_zones.
- `record` (string, required): The record's id, from list_dns_records.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `DELETE /v1/dns/zones/{zone}/records/{record}`.

### import_dns_zone

Import a BIND zone file (what Vercel, Cloudflare and most hosts export, or export_dns_zone) into a managed zone, for moving a zone off a host Basecamp cannot reach. Each record is added, changed (one A, AAAA, CNAME or ALIAS value for another) or left alone when the zone already has it; the apex SOA and NS and other types are skipped and listed, and so is an ALIAS anywhere but Porkbun or one that clashes with the zone. Every record is checked first and a bad line is refused with its line number before anything is sent. Applied record by record: one provider failure is reported and the rest go on. Needs the `domains` scope and the owner. Call with `dry_run: true` first: the plan lists what would be added, changed and left alone, and the skipped lines.

Kind: changes state.

Inputs:

- `zone` (string, required): The zone's name, for example `example.com`, from list_dns_zones.
- `zone_file` (string, required): The text of a BIND zone file, as Vercel, Cloudflare and most hosts export it: `$ORIGIN`, `$TTL`, relative or absolute names, `@`, a blank name for the same as above, comments, parentheses across lines, quoted TXT strings. A, AAAA, CNAME, MX, TXT, CAA, SRV and NS below the apex are imported, and ALIAS into a Porkbun zone; the apex SOA and NS and other types are skipped and listed, and so is an ALIAS another provider cannot hold or that clashes with the zone. One bad line refuses the whole import, and so does a file of more than 1000 records (import it in parts).
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/dns/zones/{zone}/import`.

### export_dns_zone

A zone's records, read from the provider now, as a BIND zone file: every record it lists, the apex NS, SOA and types Basecamp does not edit included, with names relative to the zone and hostnames ending in a dot. import_dns_zone reads the file back. Changes nothing. Needs the `domains` scope and the owner. Returns `{ zone, provider, connection, exportedAt, records, zoneFile }`.

Kind: reads.

Inputs:

- `zone` (string, required): The zone's name, for example `example.com`, from list_dns_zones.

Calls: `GET /v1/dns/zones/{zone}/export`.

### create_dns_zone

Make an empty zone at a DigitalOcean connection, ready for records before the domain's nameservers point there. A Porkbun zone is a domain registered at Porkbun, and Cloudflare zones are not made from here, so both are refused. copy_dns_zone makes the zone itself when needed. Needs the `domains` scope and the owner. Call with `dry_run: true` first.

Kind: changes state.

Inputs:

- `connection` (string, required): The connection to make the zone at (DigitalOcean only), by name or id.
- `name` (string, required): The zone's name, for example `example.com`.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/dns/connections/{connection}/zones`.

### copy_dns_zone

Copy a zone's records to another connection, making the zone there first when it has none (DigitalOcean only). Records are added, changed or left alone, never deleted. The apex NS and SOA, types Basecamp does not copy and records the target refuses are skipped with the reason; an ALIAS is copied as it is into Porkbun, and for another target it (or Cloudflare's CNAME at the apex) is resolved now to A and AAAA records, listed in `converted`, which do not follow later changes to the target's addresses. Nothing is seen until the nameservers move (set_dns_nameservers). Needs the `domains` scope and the owner. Call with `dry_run: true` first.

Kind: changes state.

Inputs:

- `zone` (string, required): The zone's name, for example `example.com`, from list_dns_zones.
- `to` (string, required): The connection to copy into.
- `from` (string): The connection to copy from. Default: the one whose provider answers for the zone now; when only a provider that does not answer has the zone, the copy is refused (its records are not the live ones) unless you name it here.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/dns/zones/{zone}/copy`.

### get_dns_nameservers

Where a domain's DNS is answered from: the nameservers set at its registrar (a connected Porkbun that lists it) and whether DNSSEC is on there, the nameservers answering publicly now, and each connection's nameservers for the zone and whether it has the zone. Needs the `domains` scope and the owner. Returns `{ zone, registrar, answering, providers }`.

Kind: reads.

Inputs:

- `zone` (string, required): The zone's name, for example `example.com`, from list_dns_zones.

Calls: `GET /v1/dns/zones/{zone}/nameservers`.

### set_dns_nameservers

Set a domain's nameservers at its registrar (a connected Porkbun that lists it): `to` a connection, or `nameservers` by name. Refused when the target does not have the zone, when DNSSEC is on at the registry, and when no connected registrar lists the domain; also, unless `force`, when the new provider lacks records that answer now (`dns_records_missing`: copy them first) or the nameservers answering now are not a connected provider's (`dns_answering_unknown`). The plan lists the records the provider answering now has and the new one lacks. Resolvers follow within hours. Ask the person before switching. Needs the `domains` scope and the owner. Call with `dry_run: true` first.

Kind: changes state, destructive (dry-run it first).

Inputs:

- `zone` (string, required): The zone's name, for example `example.com`, from list_dns_zones.
- `to` (string): The connection whose provider is to answer for the domain. It must have the zone (copy_dns_zone first).
- `nameservers` (array of string): The nameservers to set instead, for a provider that is not connected.
- `force` (boolean): Only when the person has seen the missing records and said to go ahead: switches even when the new provider lacks records that answer now, or Basecamp cannot read what answers now.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `PATCH /v1/dns/zones/{zone}/nameservers`.

### get_protection

How the project's addresses are protected: `mode` (`off`, `previews`, or `all` = previews and production, custom domains included), `method` (`signin`: a member of the project signs in to Basecamp, the owner counts; `password`: one shared password), `passwordSet` (the password itself is never shown) and `available` (false when the server was installed before protection existed and cannot enforce it). New projects start with previews protected by sign-in; older projects are off. Any member may read. Returns `{ mode, method, passwordSet, available, updatedAt }`.

Kind: reads.

Inputs:

- `project` (string, required): Project slug or id.

Calls: `GET /v1/projects/{project}/protection`.

### set_protection

Change a project's deployment protection; fields left out are kept. Changing the method or the password signs everyone out of the protected addresses. Refused when the server cannot enforce protection yet (the answer's `available` is false: it needs the upgrade) and when the `password` method has no password saved. The password is stored hashed and is never returned. Needs the `deploy` scope and a project admin. Call with `dry_run: true` first, especially for `all`.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `mode` ("off" | "previews" | "all"): `off`, `previews` (every preview address), or `all` (previews, production and custom domains: anything that calls the app without a browser, such as a webhook, is turned away).
- `method` ("signin" | "password"): `signin` (members of the project) or `password` (one shared password).
- `password` (string): The shared password for the `password` method, write-only. Never repeat it in your answer.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `PATCH /v1/projects/{project}/protection`.

### get_firewall

A project's firewall: its rules in the order they run (the first whose conditions all hold decides), the IP block list (checked before the rules), and whether attack challenge mode is on (after the rules). It covers every address of the project's apps. `active` is false on a server with no edge gate. Needs the `deploy` scope. Returns `{ attackChallenge, rules, blocked, limits, active }`.

Kind: reads.

Inputs:

- `project` (string, required): Project slug or id.

Calls: `GET /v1/projects/{project}/firewall`.

### get_firewall_traffic

Counts of denied, allowed, challenged and rate-limited requests over the last hour, day or week, over time and by what decided (each rule, the block list, attack challenge mode). Requests that pass with nothing deciding are not counted. Counted by the minute and kept 7 days; the last few seconds may be missing. Needs the `deploy` scope.

Kind: reads.

Inputs:

- `project` (string, required): Project slug or id.
- `range` ("1h" | "24h" | "7d"): `1h` (by the minute), `24h` (default) or `7d` (by the hour).

Calls: `GET /v1/projects/{project}/firewall/traffic`.

### add_firewall_rule

Add a firewall rule. Rules run in order; the first whose conditions all hold decides. A rule that denies or challenges can lock visitors out of the project's apps, so call with `dry_run: true` first and keep an `allow` rule above it for the address of whoever is administering. At most 100 rules. Refused (conflict `gate_unavailable`) when the server was installed before the edge gate; it must be upgraded first. Needs the project admin role and the `deploy` scope.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `name` (string, required)
- `action` ("deny" | "allow" | "challenge" | "rate_limit", required): `deny` (403), `allow` (let through and skip the rules after it and attack challenge mode), `challenge` (a proof-of-work page; a visitor who passed it goes on), `rate_limit` (needs `rate_limit`: past the limit 429 with Retry-After; under it, the next rule is tried).
- `conditions` (array of object, required): All must hold; an empty list matches every request. `{ field, op, values }`: fields `ip` (address or CIDR range), `country` (two-letter code), `path`, `method`, `host`, `user_agent`; ops `is` and `is_not` (any of / none of the values), `starts_with`, `ends_with`, `contains` (not every field takes every op: ip, country and method take is and is_not; host adds ends_with; user_agent takes is, is_not, starts_with, contains).
  - `conditions[].field` ("ip" | "country" | "path" | "method" | "host" | "user_agent", required): `ip` (the visitor's address; an address or a range such as `203.0.113.0/24`), `country` (two-letter code, for example `NL`), `path` (without the query string), `method`, `host` (the address the visitor used), `user_agent`.
  - `conditions[].op` ("is" | "is_not" | "starts_with" | "ends_with" | "contains", required): `is` (any of the values), `is_not` (none of them), `starts_with`, `ends_with`, `contains` (any of the values). Which go with which field: ip, country and method take `is` and `is_not`; host adds `ends_with`; path takes all five; user_agent takes `is`, `is_not`, `starts_with` and `contains`. A path is compared as sent; the rest ignore case (a country or method as upper case).
  - `conditions[].values` (array of string, required)
- `rate_limit` (object): `{ requests, windowSeconds }`: how many requests one address may make in a window.
  - `rate_limit.requests` (integer, required): How many requests one address may make in a window.
  - `rate_limit.windowSeconds` (integer, required): The window, in seconds. Past the limit a visitor gets 429 with `Retry-After`.
- `position` (integer): Where in the order (1 runs first). Default: last. An `allow` rule for a trusted address belongs above the rules it should override.
- `enabled` (boolean): Default true; false adds it switched off.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/projects/{project}/firewall/rules`.

### update_firewall_rule

Change a rule's name, action, conditions or limit, or switch it off or on. Fields left out are kept. Changing a rule to another action drops its limit; changing it to rate_limit needs `rate_limit`. To move it use reorder_firewall_rules. Call with `dry_run: true` first. Refused (conflict `gate_unavailable`) when the server was installed before the edge gate; it must be upgraded first. Needs the project admin role and the `deploy` scope.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `rule` (string, required): The rule's id (`fwr_...`), from get_firewall.
- `name` (string)
- `action` ("deny" | "allow" | "challenge" | "rate_limit"): `deny` (403), `allow` (let through and skip the rules after it and attack challenge mode), `challenge` (a proof-of-work page; a visitor who passed it goes on), `rate_limit` (needs `rate_limit`: past the limit 429 with Retry-After; under it, the next rule is tried).
- `conditions` (array of object): Replaces all the rule's conditions.
  - `conditions[].field` ("ip" | "country" | "path" | "method" | "host" | "user_agent", required): `ip` (the visitor's address; an address or a range such as `203.0.113.0/24`), `country` (two-letter code, for example `NL`), `path` (without the query string), `method`, `host` (the address the visitor used), `user_agent`.
  - `conditions[].op` ("is" | "is_not" | "starts_with" | "ends_with" | "contains", required): `is` (any of the values), `is_not` (none of them), `starts_with`, `ends_with`, `contains` (any of the values). Which go with which field: ip, country and method take `is` and `is_not`; host adds `ends_with`; path takes all five; user_agent takes `is`, `is_not`, `starts_with` and `contains`. A path is compared as sent; the rest ignore case (a country or method as upper case).
  - `conditions[].values` (array of string, required)
- `rate_limit` (object or null)
  - `rate_limit.requests` (integer, required): How many requests one address may make in a window.
  - `rate_limit.windowSeconds` (integer, required): The window, in seconds. Past the limit a visitor gets 429 with `Retry-After`.
- `enabled` (boolean): false switches it off and keeps it; true switches it on.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `PATCH /v1/projects/{project}/firewall/rules/{rule}`.

### remove_firewall_rule

Delete a rule. Its past counts stay for their seven days. Prefer update_firewall_rule with `enabled: false` if it may be wanted again. Call with `dry_run: true` first. Needs the project admin role and the `deploy` scope.

Kind: changes state, destructive (dry-run it first).

Inputs:

- `project` (string, required): Project slug or id.
- `rule` (string, required): The rule's id (`fwr_...`), from get_firewall.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `DELETE /v1/projects/{project}/firewall/rules/{rule}`.

### reorder_firewall_rules

Put the rules in a new order. The order decides which rule wins, so call with `dry_run: true` first. Needs the project admin role and the `deploy` scope.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `order` (array of string, required): Every rule's id from get_firewall, in the order they should run (first runs first). All of them, once each.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/projects/{project}/firewall/rules/order`.

### block_ip

Put an address or range on the project's block list: every request from it is answered 403, before any rule (an allow rule does not override the list). A wide range can lock out real visitors, so call with `dry_run: true` first. At most 1000 entries. Refused (conflict `gate_unavailable`) when the server was installed before the edge gate; it must be upgraded first. Needs the project admin role and the `deploy` scope.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `value` (string, required): An IPv4 or IPv6 address, or a range in CIDR form (`203.0.113.0/24`).
- `note` (string): Why.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/projects/{project}/firewall/blocks`.

### unblock_ip

Take an entry off the block list. Call with `dry_run: true` first. Needs the project admin role and the `deploy` scope.

Kind: changes state, destructive (dry-run it first).

Inputs:

- `project` (string, required): Project slug or id.
- `value` (string, required): The address or range as it is on the list, or the entry's id (`fwb_...`).
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `DELETE /v1/projects/{project}/firewall/blocks/{block}`.

### set_attack_challenge_mode

Switch attack challenge mode for a project. While on, browsers pass the check by themselves in a moment, but an API client or a crawler that cannot run scripts is turned away; an `allow` rule above lets a trusted address through. Call with `dry_run: true` first. Refused (conflict `gate_unavailable`) when the server was installed before the edge gate; it must be upgraded first. Needs the project admin role and the `deploy` scope.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `enabled` (boolean, required): true: every visitor without a pass answers a proof-of-work page first (a pass lasts an hour). false: back to the rules alone.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `PATCH /v1/projects/{project}/firewall`.

### list_rollouts

An app's rolling releases, newest first: status (`progressing`, `held`, `completed`, `aborted`, `rolled_back`), the share of visitors on the new version, the stage, the new version's 5xx count, when the next stage starts and why a release ended. Needs any role. Returns `{ items }`.

Kind: reads.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.

Calls: `GET /v1/projects/{project}/apps/{app}/rollouts`.

### get_rollout_settings

Whether the app's production deploys go out in stages, whether each stage advances by itself, and the stages. Needs any role.

Kind: reads.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.

Calls: `GET /v1/projects/{project}/apps/{app}/rollouts/settings`.

### update_rollout_settings

Change an app's rolling release settings; fields left out are kept. It applies to the next production deploy. While a release runs both versions serve and each visitor stays on one (a cookie); if the new version's 5xx rate is over 5% with at least 20 requests in a stage, the release rolls back by itself (this needs request metrics on). Needs the `deploy` scope and the admin role on the project. Call with `dry_run: true` first.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `enabled` (boolean): true: release production deploys in stages. false: switch all traffic at once, as before.
- `auto_advance` (boolean): true: each stage moves on by itself after its wait. false: a release waits at its first stage until promote_rollout.
- `stages` (array of object): The stages, each `{ percent, waitMinutes }` with percent 1 to 99 and rising; the release completes after the last stage's wait, so 100% is implied.
  - `stages[].percent` (integer, required): The share of new visitors sent to the new version in this stage, 1 to 99.
  - `stages[].waitMinutes` (integer, required): How long to stay in this stage before the next one (with auto-advance on).
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `PATCH /v1/projects/{project}/apps/{app}/rollouts/settings`.

### hold_rollout

Hold a running release where it is: both versions keep their share and the stage stops advancing. The 5xx rollback rule still applies. Needs the `deploy` scope and the admin role on the project. Call with `dry_run: true` first.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `rollout` (string, required): The release id (`rol_...`), from list_rollouts.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/projects/{project}/apps/{app}/rollouts/{rollout}/hold`.

### resume_rollout

Resume a held release: the current stage's wait starts again. Needs the `deploy` scope and the admin role on the project. Call with `dry_run: true` first.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `rollout` (string, required): The release id (`rol_...`), from list_rollouts.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/projects/{project}/apps/{app}/rollouts/{rollout}/resume`.

### promote_rollout

Move a running release to its next stage, or with `complete: true` finish it now. Needs the `deploy` scope and the admin role on the project. Call with `dry_run: true` first.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `rollout` (string, required): The release id (`rol_...`), from list_rollouts.
- `complete` (boolean): true: skip the stages left, send everyone to the new version and stop the old one. Default: move to the next stage (the last one ends the release).
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/projects/{project}/apps/{app}/rollouts/{rollout}/promote`.

### abort_rollout

Abort a running release: everyone goes back to the old version and the new one stops. Needs the `deploy` scope and the admin role on the project. Call with `dry_run: true` first.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `rollout` (string, required): The release id (`rol_...`), from list_rollouts.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/projects/{project}/apps/{app}/rollouts/{rollout}/abort`.

### github_status

Whether this server's GitHub App is connected, whether its address needs https first, and the accounts it is installed on (each with `installationId` and its settings page). Never a key or secret. Connecting GitHub is a browser step for the owner (the dashboard's `/github/connect`).

Kind: reads.

Inputs:

- none

Calls: `GET /v1/github/connection`.

### start_github_install

Issue a single-use install state (valid half an hour, bound to the caller) and return GitHub's install page for the connected app as `installUrl`. Give the address to the person: they open it in a browser signed in to this server as the same person, pick the account or organisation and install; only an install finished that way is recorded (then list_github_repositories shows its repositories). An organisation can install the app only when it is public on GitHub: `note` says how to make it public. Needs the owner or a project admin and the `deploy` scope. Use `dry_run: true` to check without issuing a state.

Kind: changes state.

Inputs:

- `next` (string): A path on the server to return to after GitHub's install screen, for example `/new`. Default `/`.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/github/install/start`.

### list_github_repositories

The repositories the connection can see across every installation, newest push first. Needs the owner or a project admin. Returns `{ items, nextCursor }`; each item has `fullName`, `defaultBranch`, `installationId` and `private`.

Kind: reads.

Inputs:

- `q` (string): Keep the repositories whose name contains this text.
- `installation` (integer): The installation that reaches it (`installationId` from list_github_repositories). Left out, it is looked up, which is slower.
- `limit` (integer): How many items, 1 to 100. Default 50.
- `cursor` (string): The previous page's `nextCursor`; leave out for the first page.

Calls: `GET /v1/github/repositories`.

### list_github_branches

The branches of a repository the connection can see: the default branch first, then the others by name. Needs the owner or a project admin. Returns `{ items, nextCursor }`.

Kind: reads.

Inputs:

- `repository` (string, required): The repository as `owner/name`, from list_github_repositories.
- `installation` (integer): The installation that reaches it (`installationId` from list_github_repositories). Left out, it is looked up, which is slower.
- `limit` (integer): How many items, 1 to 100. Default 50.
- `cursor` (string): The previous page's `nextCursor`; leave out for the first page.

Calls: `GET /v1/github/branches`.

### inspect_github_repository

Read a repository without cloning it and say what it is: the framework, the folders worth offering as root directory in a monorepo, whether a Dockerfile will be used, the package manager, the install, build and start commands and port worth setting (null where the build's own default is right), and what it needs around it: `services` (databases and buckets to pass to the import) and `variables` (each with `source`: `generate` and `appUrl` go to the import as `generate`, `default` with its value, `provide` are the person's to give: ask for them). Use it before import_github_app or import_github_project. Needs the owner or a project admin.

Kind: reads.

Inputs:

- `repository` (string, required): The repository as `owner/name`, from list_github_repositories.
- `installation` (integer): The installation that reaches it (`installationId` from list_github_repositories). Left out, it is looked up, which is slower.
- `ref` (string): A branch or commit. Default: the default branch.
- `root_directory` (string): The folder to look at. Default: the top.

Calls: `GET /v1/github/inspect`.

### import_github_app

Create an app in a project from a repository the GitHub App can see, with its build settings and variables, and deploy its production branch's latest commit. The variables are set before the first deploy is queued, so the first build uses them. Returns at once with the deployment `queued`: poll get_deployment, then get_build_logs if it fails. Run inspect_github_repository first to choose the settings. Needs the `deploy` scope and a developer on the project. Use `dry_run: true` to see everything it would create.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `repository` (string, required): The repository as `owner/name`, from list_github_repositories.
- `name` (string): The app's name. Default: the repository's name.
- `branch` (string): The production branch. Default: `main` when the repository has it, else the repository's default branch.
- `root_directory` (string): The folder of the repository to build, relative to its root. Default `.`; inspect_github_repository lists the candidates in a monorepo.
- `install_command` (string)
- `build_command` (string)
- `start_command` (string)
- `port` (integer)
- `health_check_path` (string): Path that answers 200 when the app is healthy, starting with /.
- `env` (array of object): Variables to set before the first deploy is queued, so the first build sees them. Values are never repeated in the answer's text.
  - `env[].key` (string, required)
  - `env[].value` (string): The value; leave it out when `generate` is given.
  - `env[].generate` ("secret" | "appUrl"): Instead of a value: `secret` makes a random secret (a variable inspect_github_repository marks `generate`), `appUrl` the app's production address (marked `appUrl`).
  - `env[].secret` (boolean): Encrypted at rest and hidden from the build log. Default false.
  - `env[].target` (array of "production" | "preview"): `production`, `preview` or both (the default).
- `services` (array of object): Databases and buckets to create for the app and attach before its first deploy: pass inspect_github_repository's `services` back. The owner only.
  - `services[].kind` ("postgres" | "redis" | "bucket", required)
  - `services[].variable` (string): The variable (Postgres, Redis) or the prefix (a bucket) it is attached as.
  - `services[].extensions` (array of "vector"): Postgres only: `vector` for pgvector.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/projects/{project}/apps/import`.

### import_github_project

Import a GitHub repository as a new project in one call: create the project, create the app in it from the repository, set its variables and only then queue the first deploy of the production branch. For an existing project use import_github_app. Returns at once with the deployment `queued`: poll get_deployment. Needs the `deploy` scope, and a token limited to certain projects cannot create a project. Use `dry_run: true` to see everything it would create.

Kind: changes state.

Inputs:

- `project_name` (string): The new project's name. Default: the repository's name.
- `repository` (string, required): The repository as `owner/name`, from list_github_repositories.
- `name` (string): The app's name. Default: the repository's name.
- `branch` (string): The production branch. Default: `main` when the repository has it, else the repository's default branch.
- `root_directory` (string): The folder of the repository to build, relative to its root. Default `.`; inspect_github_repository lists the candidates in a monorepo.
- `install_command` (string)
- `build_command` (string)
- `start_command` (string)
- `port` (integer)
- `health_check_path` (string): Path that answers 200 when the app is healthy, starting with /.
- `env` (array of object): Variables to set before the first deploy is queued, so the first build sees them. Values are never repeated in the answer's text.
  - `env[].key` (string, required)
  - `env[].value` (string): The value; leave it out when `generate` is given.
  - `env[].generate` ("secret" | "appUrl"): Instead of a value: `secret` makes a random secret (a variable inspect_github_repository marks `generate`), `appUrl` the app's production address (marked `appUrl`).
  - `env[].secret` (boolean): Encrypted at rest and hidden from the build log. Default false.
  - `env[].target` (array of "production" | "preview"): `production`, `preview` or both (the default).
- `services` (array of object): Databases and buckets to create for the app and attach before its first deploy: pass inspect_github_repository's `services` back. The owner only.
  - `services[].kind` ("postgres" | "redis" | "bucket", required)
  - `services[].variable` (string): The variable (Postgres, Redis) or the prefix (a bucket) it is attached as.
  - `services[].extensions` (array of "vector"): Postgres only: `vector` for pgvector.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/projects/import`.

### list_audit_events

List audit events, newest first: who did what, to what, when. The owner sees all; a project admin sees their projects'. Needs the elevated `audit:read` scope. Returns `{ items, nextCursor }`.

Kind: reads.

Inputs:

- `limit` (integer): How many items, 1 to 100. Default 50.
- `cursor` (string): The previous page's `nextCursor`; leave out for the first page.
- `project` (string): Only events of this project (slug or id).
- `actor_type` ("user" | "token" | "server")
- `actor_user` (string): Only events by this person (`usr_...`), including through their tokens.
- `actor_token` (string): Only events by this token (`tok_...`).
- `action` (string): One action such as `deployment.create`, or a prefix ending in a dot such as `deployment.`.
- `target_type` (string): For example `app`.
- `target_id` (string)
- `since` (string): At or after this moment (UTC, ISO 8601).
- `until` (string): Before this moment (UTC, ISO 8601).

Calls: `GET /v1/audit`.

### deploy_folder

Pack a folder of this machine (respecting its .gitignore and .campignore, as `camp deploy` does), upload it and deploy it. Production unless `preview_branch` is given. Returns at once with status `queued`; poll get_deployment. Only available when this server runs on your own machine.

Kind: changes state.

Inputs:

- `project` (string, required): Project slug or id.
- `app` (string, required): App slug or id, within the project.
- `path` (string, required): The folder to deploy: the folder this server was started in, or one below it.
- `preview_branch` (string): Deploy to this branch's preview environment instead of production.
- `dry_run` (boolean): Say what would happen and change nothing. The answer has `dryRun: true` and a `plan`.

Calls: `POST /v1/projects/{project}/apps/{app}/deployments`.
