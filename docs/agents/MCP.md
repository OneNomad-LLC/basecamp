# Connect an AI agent to Nomad Basecamp over MCP

This file is for a person and for the agent they want to connect. Nomad Basecamp runs an MCP server (Model Context Protocol) so an agent client, such as Claude Code, Claude Desktop, Cursor, VS Code or Codex, can deploy apps, read why a deploy failed, change settings, roll back and read the audit log, without a shell. The install guide ([INSTALL.md](INSTALL.md)) gets Basecamp onto a server. This file connects an agent to one that is already installed.

There are two ways to connect, and the same tools in both:

| | Remote | Local |
|---|---|---|
| What runs | the Basecamp server itself, at `https://<your address>/mcp` | the `camp mcp` command, started by the agent client on the person's own machine |
| How the client connects | Streamable HTTP, with `Authorization: Bearer <token>` | stdio |
| Credentials | the token, in the client's configuration | the saved `camp login`, or `CAMP_SERVER` and `CAMP_TOKEN` in the environment |
| Extra tool | none | `deploy_folder`, which deploys a folder on that machine |
| Needs the server reachable from the internet | for claude.ai and Claude Desktop connectors, yes; for the others, only from the machine the client runs on | no, only from the machine `camp` runs on |

If you are the agent: ask the person which one they want, or use section 4 to choose.

## How this file is marked

| Mark | Meaning |
|---|---|
| a `sh` code block | a command to run exactly as written. A test parses every `camp` command in them with the real CLI. |
| a `json` or `toml` code block | the contents of a client's configuration file, or of a request body. It is something you write, not output you should see. |
| `UNVERIFIED:` | nobody has run it. It comes from the client's documentation (the source is named), or from `camp mcp --help`. Run it, but do not rely on it being exactly right. |
| `$NAME` | a shell variable or an environment variable you set. |
| `basecamp.example.com` | a stand-in for the address of the install. Use the real one (the `publicUrl` of the install, `https://` and no trailing slash). |

What was run, in this file: the tools, the scopes and the failure the story in section 7 shows were run against a real install, with the repository's own end-to-end test (`e2e/mcp.test.ts`): an MCP client from the official TypeScript SDK, talking to `/mcp` over Streamable HTTP with a bearer token, and to `camp mcp` over stdio. **No agent product was run.** Every client configuration below (Claude Code, Claude Desktop, claude.ai, Cursor, VS Code, Codex) is taken from that client's documentation, read on 2026-12-03, and is UNVERIFIED until someone runs it. No output of a real client is shown anywhere in this file.

## 1. What the server offers

Every tool, with its inputs and the routes it calls, is in the [tool reference](../mcp/reference.md) (`deploy_folder` only in local mode); the tools are the same for every client. Each is one or two calls of the same API that `camp` and the dashboard use, so the same rules apply to them: the token's scopes, its project list, and the person's role. A tool that the token's scopes do not allow answers with an error, not silence: `isError` with the code `missing_scope`, the scope's name, and a hint. `whoami` shows the scopes of the token you are using: call it first.

| Tool | Scope | What it does |
|---|---|---|
| `whoami` | none | who the token acts as, and its scopes |
| `list_projects` | none | the projects the token can reach |
| `list_apps` | none | the apps in a project |
| `get_app` | none | one app: its settings and address |
| `get_project` | none | one project: its id, name, slug and when it was made |
| `get_app_usage` | none | an app's CPU, memory against its limit, network, block IO and disk, sampled every minute: the series for the last hour, day or 7 days, its latest and its peak (production, or `environment` all or one preview) |
| `get_project_usage` | none | the newest production usage of every app in a project, one row each |
| `get_app_metrics` | none | an app's requests as the proxy saw them: count, status 2xx to 5xx, bytes, and median, 95th and 99th percentile time to answer, over the last hour to 30 days, with the busiest routes (`:id` for ids). For seeing that a deploy broke or slowed a route. Nothing about visitors is kept |
| `get_app_insights` | none | an app's Speed Insights from real visitors' browsers: the 75th percentile of LCP, INP, CLS, FCP and TTFB and the Real Experience Score (0 to 100), by day, route, device and deployment, over 1 to 90 days. For seeing that a deploy made a page slower. `enabled: false` means the switch is off. Nothing about visitors is kept |
| `get_app_analytics` | none | an app's Web Analytics without a cookie: visitors, page views and bounce rate over 1 to 90 days or `all` the time it has been on, and the top pages, referrers, UTM sources, mediums and campaigns, countries, device classes, browsers and systems; each of `page`, `referrer`, `utm_source`, `utm_medium`, `utm_campaign`, `country`, `device`, `browser`, `os` filters the totals and every list. `enabled: false` means the switch is off. Countries are IP geolocation by DB-IP (CC BY 4.0). No address or user agent is kept |
| `get_account_analytics` | none | the same totals for every project the token can see, by day, and each project and its apps, busiest first |
| `get_account_insights` | none | the same for every project the token can see: the score and vitals for all of them, and for each project and its apps, busiest first |
| `get_account_metrics` | none | the same for every project the token can see: totals over time, and each project's requests, 5xx and 95th percentile, busiest first |
| `get_uptime` | none | how much of the range each app with a live production version answered its health check, and each outage: when it began and ended, how long it lasted, whether the server restarted the container |
| `list_deployments` | none | an app's deployments, newest first |
| `get_deployment` | none | one deployment: status, the four steps, and when it failed `failure` with the step, a stable `kind` (for example `wrong_port`), the reason, `nextAction` and one fixing command. Without the `logs:read` scope the last log lines are hidden |
| `list_environments` | none | production and the previews of an app, with their addresses |
| `list_env_vars` | `deploy` | an app's variables by name. A secret's value is `null` unless the token has `secrets:read` (or the person behind it is the owner or a project admin) |
| `list_domains` | none | an app's custom domains |
| `list_all_domains` | none | the custom domains of every project the caller can see, or of one project: project, app, DNS status, certificate |
| `list_cron_jobs` | none | an app's cron jobs with their next run and latest run |
| `list_cron_runs` | none | one cron job's runs, newest first, with outcome, status and duration |
| `list_members` | none | the people in a project with their role (`admin`, `developer`, `viewer`) |
| `github_status` | none | whether the server's GitHub App is connected and the accounts it is installed on |
| `list_github_repositories` | `deploy` | the repositories the GitHub connection can see, newest push first. Owner or a project admin |
| `list_github_branches` | `deploy` | a repository's branches, the default first. Owner or a project admin |
| `inspect_github_repository` | `deploy` | what a repository is without cloning it: framework, monorepo folders, Dockerfile, package manager, install, build and start commands, port. Owner or a project admin |
| `list_databases` | none | the account's databases (Postgres, Redis) with status, memory and the projects and apps they are connected to; `project` narrows it |
| `get_database` | none | one database. Its `connection` (host, port, user, password, connection string) is null unless the token may read secrets (`secrets:read`, or the owner or a project admin behind it) |
| `list_buckets` | none | the account's buckets (S3-compatible storage), public or private, with the projects and apps they are connected to; `project` narrows it |
| `get_bucket` | none | one bucket: status, limit, endpoint, public address, what it holds and the apps connected. The apps' access keys are in `credentials` (structured result only, never the text) when the token may read secrets |
| `list_objects` | `deploy` | one folder of a bucket: its folders and objects, a page at a time |
| `redeploy` | `deploy` | build and deploy again from an earlier deployment's source, with the app's current settings and variables |
| `sync_from_git` | `deploy` | deploy the latest commit of a GitHub app |
| `cancel_deployment` | `deploy` | stop a deployment that is queued or building |
| `rollback` | `rollback` | make an earlier deployment live again, without a build |
| `get_build_logs` | `logs:read` | a deployment's log |
| `list_flags` | `flags:read` | a project's feature flags with their variants and their settings in production and preview |
| `get_flag` | `flags:read` | one feature flag with its ordered rules (and their ids) and its rollout in each environment |
| `evaluate_flags` | `flags:read` | what each flag serves for a context in an environment, and why: the answer an app's SDK computes |
| `get_app_logs` | `logs:read` | the running app's log |
| `create_project` | `deploy` | create a project |
| `create_app` | `deploy` | create an app that takes uploaded folders |
| `update_app` | `deploy` | change an app's name, port, health check, limits, skew protection window or build settings (these reach the running app on the next deploy), or, for a GitHub app, its production branch, whether a push deploys it, and which branches get previews (at once) |
| `set_app_analytics` | `deploy` | turn Web Analytics on or off for an app; the pages need the same script tag as Speed Insights, which stays separate. Idempotent. `dry_run` available |
| `set_app_insights` | `deploy` | turn Speed Insights on or off for an app: on routes `/_basecamp/insights/*` on every address of the app to the server and gives the script tag to add to its pages; off removes the route. Idempotent |
| `update_project` | `deploy` | rename a project; its slug never changes. Needs a project admin |
| `set_env_vars` | `deploy` | set variables, secrets included. Changing a secret that already exists needs `secrets:read` (or an owner or project admin behind the token) |
| `delete_env_var` | `deploy` | delete a variable (a secret needs the same as above) |
| `list_shared_env_vars` | none | the account's shared variables by name, with where they apply and the projects they are linked to. A secret's value is always `null` |
| `set_shared_env_vars` | `deploy` | set shared (account-level) variables and link them to projects: every app of a linked project gets them at its next deploy, and an app's own variable of the same name wins. Owner only; the token must have no project list |
| `delete_shared_env_var` | `deploy` | delete a shared variable and its links. Owner only |
| `remove_preview` | `deploy` | remove a preview environment |
| `create_cron_job` | `deploy` | create a cron job: the server calls a path of the app on a schedule |
| `update_cron_job` | `deploy` | change a cron job's schedule, time zone, path or timeout, or turn it on or off |
| `delete_cron_job` | `deploy` | delete a cron job and its run history |
| `run_cron_job` | `deploy` | call a cron job's path now, once |
| `create_database` | `deploy` | create a Postgres or a Redis (Valkey) in a project: `creating`, then `running` |
| `attach_database` | `deploy` | give an app the database's connection string (`DATABASE_URL` or `REDIS_URL`) from its next deploy |
| `detach_database` | `deploy` | take the connection string away from an app; the data stays |
| `restart_database` | `deploy` | recreate a database's container on the same volume |
| `delete_database` | `delete` | delete a database and all its data |
| `list_backups` | `deploy` | the backups of the server's database and of each Postgres database, newest first. Owner only |
| `run_backup` | `deploy` | take a backup now. Owner only |
| `restore_database` | `delete` | replace a Postgres database's data with one of its backups |
| `update_database` | `deploy` | change a database's memory limit; it restarts on the same volume. Owner only |
| `get_backup` | `deploy` | one backup: target, status, size, and whether the copy off the server worked. Owner only |
| `get_backup_settings` | `deploy` | the backup time, how many are kept and the off-server target (never its secret key). Owner only |
| `update_backup_settings` | `deploy` | change the backup time, retention or the off-server S3 target; the target's secret key is write-only. Owner only |
| `test_backup_target` | `deploy` | write a small object to the off-server bucket and delete it again. Owner only |
| `delete_backup` | `delete` | delete a backup's local file and record; the off-server copy is left. Owner only |
| `create_bucket` | `deploy` | create a bucket, private unless asked |
| `attach_bucket` | `deploy` | give an app its own access key and the `S3_*` variables for a bucket from its next deploy |
| `detach_bucket` | `deploy` | delete the app's access key and its variables; the objects stay |
| `delete_bucket` | `delete` | delete a bucket and every object in it |
| `update_bucket` | `deploy` | make a bucket public or private, or change its size limit. Owner only |
| `add_domain` | `domains` | add a custom domain to an app: serving it, or redirecting to another domain of the app; with `pair`, an apex and its www together; in a zone managed here (`dns_record`, default on) its A record is made at the provider too |
| `update_domain` | `domains` | make a domain redirect to another domain of the app, or serve the app again |
| `verify_domain` | `domains` | check a custom domain's DNS record |
| `check_domain_dns` | `domains` | before adding a domain, or after: whether a connected DNS provider holds the name's zone and what is at the name now (nothing, the right record, other records listed, or not managed here and why). Changes nothing. Owner only |
| `set_domain_dns_record` | `domains` | make the A record of a domain already added, at the provider that holds its zone; `replace` replaces what the name has, only with the person's yes. Owner only. `dry_run` available |
| `remove_domain` | `domains` | remove a custom domain, and the DNS records Basecamp made for it (`dns_records`, default on) |
| `list_audit_events` | `audit:read` | who did what, to what, when |
| `set_member_role` | `members:manage` | change a member's role on a project. An admin may set developer or viewer; anything involving admin is the owner's |
| `remove_member` | `members:manage` | take a person out of a project; their login and other projects are untouched |
| `create_invite` | `members:manage` | invite someone by email with a role on each of some projects. The link (shown once) is in the structured result only |
| `list_invites` | `members:manage` | the invites still waiting; the links are not shown again |
| `revoke_invite` | `members:manage` | revoke an invite that has not been used |
| `list_users` | `members:manage` | everyone with a login and their projects and roles. Owner only, token with no project list |
| `remove_user` | `members:manage` | remove a person's login; their sessions and tokens stop at once. Owner only, token with no project list |
| `list_notification_channels` | `deploy` | a project's notification channels (webhooks and email) and the events each hears about; a webhook's address is masked. Needs a project admin |
| `add_notification_channel` | `deploy` | send a project's deploy failures, app down and recovered, cron failures and backup failures to a Slack, Discord or JSON webhook, or by email when the owner has set up SMTP |
| `test_notification_channel` | `deploy` | send a test message to a channel and say whether it arrived |
| `remove_notification_channel` | `deploy` | delete a notification channel and its delivery history |
| `update_notification_channel` | `deploy` | change a project channel's name, address, format, recipients or events. Needs a project admin |
| `list_notification_deliveries` | `deploy` | a project's recent notification deliveries: which event, which channel, whether it arrived and why not. Needs a project admin |
| `list_server_notification_channels` | `deploy` | the server's own channels, for events that belong to no project (a platform backup failure). Owner only |
| `add_server_notification_channel` | `deploy` | add a server webhook or email channel. Owner only |
| `update_server_notification_channel` | `deploy` | change a server channel. Owner only |
| `remove_server_notification_channel` | `deploy` | delete a server channel and its delivery history. Owner only |
| `test_server_notification_channel` | `deploy` | send a test message to a server channel and say whether it arrived. Owner only |
| `list_log_drains` | `deploy` | where the account sends its logs on: each drain's masked destination, projects, sources, environments and delivery status (last success, last error, lines sent and dropped). Owner or project admin |
| `add_log_drain` | `deploy` | send runtime, build and request logs to an HTTPS address (signed), Datadog, Axiom, Better Stack or a syslog server over TLS. An https drain's signing secret is in the structured result once, never in the text. `dry_run` available |
| `update_log_drain` | `deploy` | change a drain's name, destination, projects, sources or environments, or switch it off or on. `dry_run` available |
| `remove_log_drain` | `deploy` | delete a drain; lines still buffered are lost. `dry_run` available |
| `test_log_drain` | `deploy` | send one sample line to a drain and say whether it arrived |
| `list_dns_connections` | `domains` | the account's DNS connections (DigitalOcean, Porkbun, Cloudflare): each one's zones as last checked (a read-only zone is one the provider will not let this token change, such as a Porkbun domain with API Access off) and last error. Tokens are never shown. Owner only |
| `connect_dns_provider` | `domains` | connect a DNS provider with its token (Porkbun: key and secret). The token is checked first, a refusal carries the provider's reason, a zone another connection reaches is refused, and the token is stored encrypted and never returned. Owner only. `dry_run` available |
| `update_dns_connection` | `domains` | rename a connection or replace its token (same provider, checked first). Owner only. `dry_run` available |
| `disconnect_dns_provider` | `domains` | forget a connection's token; every record stays at the provider. Owner only. `dry_run` available |
| `test_dns_connection` | `domains` | check a connection's token with its provider now and list its zones; `error` is the provider's reason. Owner only |
| `list_dns_zones` | `domains` | the zones of every connection with their provider, as each reached them when last checked (`refresh: true` asks each provider now); a connection whose last check failed is in `problems`. Owner only |
| `list_dns_records` | `domains` | a managed zone's records read from the provider now: id, name (`@` is the apex), type, value, TTL, priority and `usedBy`, the app domain served on that name; `editable: false` for the apex NS, SOA and types other than A, AAAA, CNAME, MX, TXT, CAA, SRV, NS and Porkbun's ALIAS. Owner only |
| `add_dns_record` | `domains` | add a record to a managed zone, applied at the provider at once; the value is checked first (IP for A/AAAA, hostname for CNAME/MX/NS/ALIAS, no CNAME beside other records of its name, no A, AAAA, CNAME or second ALIAS beside an ALIAS, ALIAS at Porkbun only, the provider's lowest TTL) and nothing is sent when it is wrong. When other nameservers answer for the zone, `notSeen` says so: ask the person whether to switch them (`set_dns_nameservers`) or keep them. Owner only. `dry_run` available |
| `update_dns_record` | `domains` | change a record of a managed zone (fields left out keep their value), checked and applied the same way; the plan warns when the name is an app's address. Owner only. `dry_run` available |
| `delete_dns_record` | `domains` | delete a record at the provider; the apex NS and SOA cannot be deleted. Owner only. `dry_run` available |
| `import_dns_zone` | `domains` | import a BIND zone file (a Vercel, Cloudflare or other export) into a managed zone: records are added, changed or left alone, the apex SOA and NS and unsupported types skipped and listed, and so is an ALIAS anywhere but Porkbun or one that clashes; a bad line is refused by its number before anything is sent. Owner only. `dry_run` available |
| `export_dns_zone` | `domains` | a zone's records read from the provider now as a BIND zone file: every record it lists, read-only ones included, names relative and hostnames ending in a dot; `import_dns_zone` reads it back. Changes nothing. Owner only |
| `create_dns_zone` | `domains` | make an empty zone at a DigitalOcean connection; Porkbun (a zone there is a registered domain) and Cloudflare are refused. Owner only. `dry_run` available |
| `copy_dns_zone` | `domains` | copy a zone's records to another connection, making the zone there first when needed: added, changed or left alone, never deleted; the apex NS and SOA and types not copied are skipped; an ALIAS is copied as it is into Porkbun, and for another target becomes the A and AAAA records it answers with now (`converted`). Without `from`, a zone only a provider that does not answer has is refused (its records are not the live ones). Owner only. `dry_run` available |
| `get_dns_nameservers` | `domains` | a domain's nameservers at its registrar (a connected Porkbun) and whether DNSSEC is on there, the nameservers answering now, and each connection's nameservers for it and whether it has the zone. Owner only |
| `set_dns_nameservers` | `domains` | switch a domain's nameservers at its registrar, `to` a connection or by name; refused when the target lacks the zone, DNSSEC is on, or no connected registrar lists it, and (unless `force`) when the new provider lacks records that answer now or what answers now is not a connected provider's. Pass `force` only after the person has seen the missing records and said to go ahead. Ask the person first. Owner only. `dry_run` available |
| `get_protection` | none | how a project's addresses are protected: off, previews, or previews and production; Basecamp sign-in (members) or a shared password; whether a password is saved (never shown) and whether the server can enforce it |
| `set_protection` | `deploy` | change a project's deployment protection. The password is write-only and never returned. Needs a project admin. `dry_run` available |
| `get_firewall` | `deploy` | a project's firewall: its rules in the order they run, the IP block list, and whether attack challenge mode is on |
| `get_firewall_traffic` | `deploy` | what the firewall did over the last hour, day or week: denied, allowed, challenged and rate-limited counts over time and by rule |
| `add_firewall_rule` | `deploy` | add a rule (IP or range, country, path, method, host, user agent; deny, allow, challenge or rate limit). Project admin. `dry_run` available |
| `update_firewall_rule` | `deploy` | change a rule's name, action, conditions or limit, or switch it off or on. Project admin. `dry_run` available |
| `remove_firewall_rule` | `deploy` | delete a rule. Project admin. `dry_run` available |
| `reorder_firewall_rules` | `deploy` | put the rules in a new order; the first whose conditions hold decides. Project admin. `dry_run` available |
| `block_ip` | `deploy` | put an address or CIDR range on the project's block list: always answered 403, before any rule. Project admin. `dry_run` available |
| `unblock_ip` | `deploy` | take an entry off the block list. Project admin. `dry_run` available |
| `set_attack_challenge_mode` | `deploy` | switch attack challenge mode on or off: visitors answer a proof-of-work page first. Project admin. `dry_run` available |
| `list_rollouts` | none | an app's rolling releases: status, the share on the new version, the stage, the new version's 5xx count, when the next stage starts |
| `get_rollout_settings` | none | whether the app's production deploys go out in stages, whether stages advance by themselves, and the stages |
| `update_rollout_settings` | `deploy` | turn rolling releases on or off, auto-advance on or off, or change the stages. Admin role. `dry_run` available |
| `hold_rollout` | `deploy` | hold a running release at its stage (the 5xx rollback rule still applies). Admin role. `dry_run` available |
| `resume_rollout` | `deploy` | resume a held release. Admin role. `dry_run` available |
| `promote_rollout` | `deploy` | move a release to its next stage, or with `complete` send everyone to the new version now. Admin role. `dry_run` available |
| `abort_rollout` | `deploy` | send everyone back to the old version and stop the new one. Admin role. `dry_run` available |
| `list_server_notification_deliveries` | `deploy` | the server channels' recent deliveries. Owner only |
| `get_smtp_settings` | `deploy` | the SMTP settings email channels send through; the password is never shown. Owner only |
| `update_smtp_settings` | `deploy` | set the SMTP host, port, TLS mode, user, password (write-only) and sender. Owner only |
| `remove_smtp_settings` | `deploy` | remove the SMTP settings; email channels stop sending. Owner only |
| `test_smtp_settings` | `deploy` | send a test email through the saved SMTP settings. Owner only |
| `get_notification_settings` | `deploy` | whether webhooks may go to private network addresses. Owner only |
| `update_notification_settings` | `deploy` | allow or refuse webhooks to private network addresses. Owner only |
| `server_doctor` | `deploy` | check the server: disk, memory, Docker, certificates, the latest backup and its copy, version, migrations, services, storage. Read `ok`. Owner only |
| `get_server_update` | `deploy` | the server's version, the newer releases with their notes and which have breaking changes, the two update switches, and how the last update went. Owner only |
| `check_server_update` | `deploy` | ask GitHub's public releases for a newer version now. Owner only. `dry_run` available |
| `set_server_update_settings` | `deploy` | turn the 6-hourly check and automatic updates on or off; a release with breaking changes is never installed automatically. Owner only. `dry_run` available |
| `start_server_update` | `deploy` | update the server to the newest release or one on offer; the server restarts. A breaking update needs `accept_breaking`; without an updater on the server it answers with the command to run there. Owner only. `dry_run` first |
| `get_host_usage` | none | the server's own CPU, memory and free disk over the last hour, day or 7 days. Owner only |
| `import_github_app` | `deploy` | create an app in a project from a GitHub repository, with build settings and variables set before its first deploy |
| `import_github_project` | `deploy` | import a GitHub repository as a new project in one call: the project, its app, its variables, then the first deploy |
| `start_github_install` | `deploy` | issue a single-use install state and return GitHub's install page for the app, to install it on another account or organisation; only an install finished in a signed-in browser is recorded. Owner or a project admin. `dry_run` checks only |
| `create_flag` | `flags:write` | create a feature flag, off in production and preview |
| `update_flag` | `flags:write` | change a flag's description or replace its variants |
| `configure_flag` | `flags:write` | turn a flag on or off in an environment and change its off variant, fallthrough, rules or percentage rollout; apps see it within seconds |
| `archive_flag` | `flags:write` | archive a flag: apps stop receiving it |
| `unarchive_flag` | `flags:write` | bring an archived flag back |
| `deploy_folder` | `deploy` | pack a folder and deploy it. **Local mode only** (section 4) |

The scope column is the scope the API route needs; `none` means any valid token (the project list and the person's role still limit what it sees). A token made by `camp-admin` has `deploy`, `logs:read` and `rollback` only. `domains`, `secrets:read`, `audit:read`, `delete`, `members:manage` and `tokens:manage` are elevated scopes that only the owner can give (section 2). There is no tool that deletes a project or an app, none that turns a database's public access on (the owner does that in the dashboard), none that uploads or deletes an object, and none that manages tokens or reads the owner's account. Nor is there one for signing in, sessions or two-factor, for a cron or flags secret, for the GitHub browser steps, or for the invite link's own page. Every route of the API is either a tool or listed in `packages/mcp/src/coverage.ts` with the reason it is not, and a test fails when one is neither.

**Dry runs.** Every tool that changes something takes `dry_run: true`. The answer is `{ dryRun: true, plan, result: null }`: a plan saying what would happen, and nothing is changed. Without it the answer is `{ dryRun: false, plan: null, result }`. Tools that remove or replace something (`rollback`, `cancel_deployment`, `delete_env_var`, `delete_shared_env_var`, `remove_domain`, `remove_preview`, `delete_cron_job`, `delete_database`, `detach_database`, `restore_database`, `delete_bucket`, `detach_bucket`, `archive_flag`, `remove_notification_channel`, `remove_log_drain`, `disconnect_dns_provider`, `delete_dns_record`, `set_dns_nameservers`, `remove_firewall_rule`, `unblock_ip`, `remove_server_notification_channel`, `remove_smtp_settings`, `remove_member`, `revoke_invite`, `remove_user`, `delete_backup`, `start_server_update`) are marked destructive to the client, and their descriptions tell the agent to dry-run first. Do it: a dry run of `rollback` names the version that would come back and the one that would stop serving, and a dry run of `delete_bucket` says how many objects would be lost. An agent that changes things should dry-run every step the person has not asked for by name.

**Errors.** A failed call is a result with `isError` true and `{ code, message, hint }`, not a broken connection. The codes are the API's (`missing_scope`, `not_found`, `conflict`, `validation_failed`, and so on). Secret values never appear in any tool's text. Deploys are asynchronous: `redeploy` and `deploy_folder` answer at once with the status `queued`; poll `get_deployment` until it says `live` or `failed`, and read `failure` before you change anything.

## 2. Make a token for the agent

Each agent gets its own token, so the audit log says which agent did what and the person can revoke it alone. Never give an agent the owner's browser session or reuse a token that something else uses.

On the server, as the install guide does (section 6.2 there). The secret is printed once and is a secret: keep it in a variable, do not print it.

```sh
# on the server
CAMP_TOKEN="$(sudo camp-admin token create --name "mcp-agent" --json | sed -n 's/.*"secret":"\([^"]*\)".*/\1/p')"
case "$CAMP_TOKEN" in camp_*) echo "token stored" ;; *) echo "no token" ;; esac
```

That token has the three default scopes, for every project the owner can reach, and never expires. It is enough to deploy, diagnose, fix settings, set plain variables and roll back, which is the whole story in section 7.

For an elevated scope (`domains`, `secrets:read`, `audit:read`, `delete`, `members:manage`), the owner makes the token in the dashboard, under Account Settings → Access Tokens (click your email at the foot of the sidebar, or open `/account/tokens`), signed in with a browser, and ticks the scopes. Say which ones and why when you ask the person. Give a token no more than the agent needs, and limit it to one project when you can. An agent whose token has `tokens:manage` can make narrower tokens for itself:

```sh
# on the CLI machine
camp tokens create --name "mcp-agent" --scope deploy --scope logs:read --scope rollback --expires 30d --json
```

Revoke a token (it stops working at once) from the dashboard, or with `camp tokens revoke <token id>`: the id starts with `tok_`, and `camp tokens list` shows them.

## 3. Remote: connect to `/mcp`

The endpoint is `POST https://basecamp.example.com/mcp`, the install's public address and `/mcp`. It speaks Streamable HTTP and keeps no sessions: every request carries its token in `Authorization: Bearer <token>`. A missing or wrong token gets `401`, a browser cookie is never accepted, and `GET` and `DELETE` get `405`. The endpoint allows 300 requests a minute per token and 30 failed sign-ins a minute per address.

Check it before you configure a client (this prints the HTTP status and the first part of the answer; `200` and a body that names `basecamp` mean it works, `401` means the token is wrong):

```sh
# on the CLI machine
curl -sS -o /dev/null -w '%{http_code}\n' -X POST "$CAMP_SERVER/mcp" -H "Authorization: Bearer $CAMP_TOKEN" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d '{}'
```

UNVERIFIED: the status this `curl` prints for an empty body. An MCP request needs more headers than this (the protocol version and the method), so a `400` with a message about them is also a reachable, authenticated server. The `401` case was run.

The configuration of each client follows. All six take a plain `Authorization` header, and none needs OAuth: Basecamp has no OAuth server, which is why the token goes in the header. Replace `basecamp.example.com`. Put the token in an environment variable wherever the client can read one (section 6).

### Claude Code

```sh
# on the CLI machine
claude mcp add --transport http basecamp https://basecamp.example.com/mcp --header "Authorization: Bearer $CAMP_TOKEN"
```

UNVERIFIED. Source: https://code.claude.com/docs/en/mcp (the `--transport http` form and `--header`). This form writes the token into Claude Code's configuration file, because the shell expands `$CAMP_TOKEN` first. To keep the token out of the file, commit a project file with the variable and set `CAMP_TOKEN` in the environment of the person who runs Claude Code: the same source says `headers` in `.mcp.json` expand `${VAR}`. The file's exact shape is UNVERIFIED:

```json
{
  "mcpServers": {
    "basecamp": {
      "type": "http",
      "url": "https://basecamp.example.com/mcp",
      "headers": { "Authorization": "Bearer ${CAMP_TOKEN}" }
    }
  }
}
```

If the header is rejected, Claude Code reports a failed connection and does not fall back to OAuth. Do not use the names `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` for the token: Claude Code reads those as empty in a remote server's settings.

### Claude Desktop and claude.ai (custom connector)

Both use the same custom connectors, and a connector runs **from Anthropic's cloud**, not from the person's machine. So the install must be reachable from the public internet on port 443: a domain install, or an IP install with HTTPS (INSTALL.md section 3). A server on a private network or behind a firewall cannot be reached; use local mode (section 4) with Claude Desktop instead. Anthropic's connections come from `160.79.104.0/21`, if the firewall needs an allow rule.

Steps, UNVERIFIED (source: https://claude.com/docs/connectors/custom/remote-mcp and https://claude.com/docs/connectors/building/authentication):

1. Settings, Connectors, Add custom connector.
2. URL: `https://basecamp.example.com/mcp`.
3. Request headers: add `authorization` with the value `Bearer <the token>`. Claude sends the value exactly as typed, so include the word `Bearer` and a space.
4. Save, and switch the connector on in a conversation.

On a Team or Enterprise plan an Owner adds the connector and the credential is shared by every member: every call acts as that one token. Make a dedicated token for it, with only the scopes that team should have, and name it after the connector. The only way to give each member their own identity is OAuth, which Basecamp does not have.

### Cursor (now Grok Build)

`.cursor/mcp.json` in the project, or the user-level file. Source: https://docs.grok.com/build/agents-window/mcp (Cursor was renamed Grok Build on 2026-11-30). The `${env:NAME}` form reads the token from the environment:

```json
{
  "mcpServers": {
    "basecamp": {
      "url": "https://basecamp.example.com/mcp",
      "headers": { "Authorization": "Bearer ${env:CAMP_TOKEN}" }
    }
  }
}
```

UNVERIFIED. The page did not quote the top-level `mcpServers` key; it is unchanged from Cursor's earlier documentation.

### VS Code (GitHub Copilot agent mode)

`.vscode/mcp.json`. Source: https://code.visualstudio.com/docs/agents/reference/mcp-configuration. VS Code asks for the token once, stores it in its secret storage and never writes it into the file:

```json
{
  "inputs": [
    { "type": "promptString", "id": "basecamp-token", "description": "Basecamp API token", "password": true }
  ],
  "servers": {
    "basecamp": {
      "type": "http",
      "url": "https://basecamp.example.com/mcp",
      "headers": { "Authorization": "Bearer ${input:basecamp-token}" }
    }
  }
}
```

UNVERIFIED. The same page marks this editor-managed format deprecated in favour of a portable `.mcp.json` with `mcpServers` and no `inputs`; if your VS Code asks for that one, use the Claude Code shape above with `${CAMP_TOKEN}` (its expansion in VS Code's portable format is UNVERIFIED).

### Codex (OpenAI)

`~/.codex/config.toml`. Source: https://learn.chatgpt.com/docs/extend/mcp?surface=cli. There is no command-line flag for headers, so the file is the way, and `bearer_token_env_var` reads the token from the environment, so it is not in the file:

```toml
[mcp_servers.basecamp]
url = "https://basecamp.example.com/mcp"
bearer_token_env_var = "CAMP_TOKEN"
```

UNVERIFIED. `CAMP_TOKEN` must be set in the environment Codex starts in.

## 4. Local: `camp mcp`

`camp mcp` serves the same tools over stdio. The agent client starts it as a child process and talks to it on stdin and stdout; nothing is listening on a port. It uses the login that `camp login` saved (INSTALL.md section 6.3), or `CAMP_SERVER` and `CAMP_TOKEN` from its environment. With neither, it exits with code 3 and serves nothing. `--server <address>` picks one of several saved logins.

It has one more tool than the remote endpoint, `deploy_folder`, because only a process on the person's machine can read their files. It takes `project`, `app` and `path` (a folder, relative to where the client started `camp mcp`, or absolute), and `preview_branch` to deploy a preview instead of production. It packs the folder the way `camp deploy` does: `.gitignore` and `.campignore` are honoured, `.env` files and other files that may hold secrets are **never** sent (there is no way to include them from an agent; only a person running `camp deploy --include-secrets` can), and neither is the CLI's own saved login. With `dry_run: true` it packs nothing and uploads nothing: it lists the files that would be sent, the files left out and the reason, and what the server would do.

**Choose local when** the agent has a folder to deploy (a first deploy of an app always comes from a folder or from GitHub, and remote mode cannot read folders); when the install is not reachable from the internet and the client is Claude Desktop; or when you would rather not put a token in a client's configuration file (the saved login is in `camp`'s own file, mode 600). **Choose remote when** the agent runs somewhere with no `camp` (claude.ai, a hosted agent), when several people or machines share one install and each client should hold its own token, or when the agent only needs to operate apps that already exist.

Log in once on the machine (the token comes from section 2, on standard input so it is not in a process list):

```sh
# on the CLI machine
printf '%s' "$CAMP_TOKEN" | camp login "$CAMP_SERVER" --token-stdin --json
```

Then check that `camp mcp` starts. It serves until its input closes, so an empty input ends it at once:

```sh
# on the CLI machine
camp mcp < /dev/null
```

It prints `Serving MCP on stdio for <address>` on stderr (never the token), then stops. UNVERIFIED: that exact line on a real run; `camp mcp --help` is the source for the rest of this section.

The configuration of each client. The command is `camp` and the arguments are `["mcp"]`. If you are logged in, leave the `env` block out. Set `CAMP_SERVER` and `CAMP_TOKEN` only when the client should not use the saved login (a different machine user, a narrower token), and know that then the token is in the client's file (section 6). Replace `basecamp.example.com`.

Claude Code, UNVERIFIED (from `camp mcp --help`):

```sh
# on the CLI machine
claude mcp add basecamp -- camp mcp
```

Claude Desktop, `claude_desktop_config.json` (`%APPDATA%\Claude\` on Windows, `~/Library/Application Support/Claude/` on macOS), and Cursor, `.cursor/mcp.json`, UNVERIFIED (from `camp mcp --help` and https://modelcontextprotocol.io/docs/develop/connect-local-servers):

```json
{
  "mcpServers": {
    "basecamp": { "command": "camp", "args": ["mcp"] }
  }
}
```

VS Code, `.vscode/mcp.json`, UNVERIFIED (from `camp mcp --help`):

```json
{
  "servers": {
    "basecamp": { "type": "stdio", "command": "camp", "args": ["mcp"] }
  }
}
```

With a token and address of their own, in any of the JSON forms, add `"env": { "CAMP_SERVER": "https://basecamp.example.com", "CAMP_TOKEN": "<the token>" }` next to `args`. For Codex, UNVERIFIED (source above, section 3: `codex mcp add <name> -- <command>`):

```sh
# on the CLI machine
codex mcp add basecamp -- camp mcp
```

On Windows a client may not find `camp` if it is a script on the `PATH`; give the full path to it in `command`. UNVERIFIED.

## 5. Check the connection

Whatever the client, the first thing an agent does is call `whoami` and read the scopes, then `list_projects`. If the client lists no Basecamp tools, or says the connection failed:

| Sign | Cause | Fix |
|---|---|---|
| `401`, or "failed to connect", on a remote server | the token is wrong, revoked or not sent. A header with the value `Bearer` and nothing after it, or a variable that is empty in the client's environment, looks like this | check with `whoami` through `camp` (INSTALL.md 6.3); make a new token; make sure the header is `Bearer ` and the token |
| the client wants to sign in with OAuth, or says "couldn't reach the MCP server" | the server answered `401`, which clients read as "needs OAuth"; Basecamp has no OAuth, so the header did not arrive | same as above: fix the header |
| a tool answers `missing_scope` | the token lacks the scope in the answer | section 2: ask the person for a token with it |
| claude.ai or Claude Desktop cannot connect | the install is not reachable from the internet on 443, or it is on plain HTTP | INSTALL.md section 3; or use local mode |
| `camp mcp` exits at once with code 3 | no saved login and no `CAMP_SERVER` and `CAMP_TOKEN` | log in (section 4) |
| `camp mcp` shows nothing in the client, or the client says the server sent bad data | something wrote to stdout: the protocol uses stdout and nothing else | run the command in a terminal with `< /dev/null` and read stderr; do not wrap it in a script that prints |

## 6. Security

- **A token in a client's file is a secret.** Anyone who can read the file can do what the token can do, until it is revoked. Do not commit the file, do not paste it into a chat, do not put a token on a command line (it shows in process lists and shell history; the `claude mcp add` form above does both). Prefer what keeps it out of the file: Claude Code's `${CAMP_TOKEN}` in `.mcp.json`, Cursor's `${env:CAMP_TOKEN}`, VS Code's `promptString` input, Codex's `bearer_token_env_var`, or local mode with the saved login. Claude Desktop and claude.ai keep the header inside the product's own settings, and on Team and Enterprise plans the whole organisation shares it.
- **Give each agent its own token with the fewest scopes, and a project list or an expiry when the work allows** (`camp tokens create --expires 30d`). Do not hand an agent `delete`, `tokens:manage` or `secrets:read` unless the job needs it. A token that can read secret values can put them in the agent's context, and from there in anything the agent writes.
- **Secret files are not sent.** `deploy_folder` never sends `.env` files or other files that may hold secrets, and never the saved login. A person who wants them sent runs `camp deploy --include-secrets` themselves. Variables set through `set_env_vars` are encrypted at rest and never printed in a tool's text.
- **Use HTTPS.** Over plain HTTP the token crosses the network in the clear (INSTALL.md section 3.1). Prefer a domain, or an IP install with a certificate, for anything remote. Do not connect claude.ai or Desktop to a plain-HTTP install.
- **Every call is in the audit log under the token** (`list_audit_events`, `camp audit`, the dashboard's Activity screen). The end-to-end test found no event for a dry-run `rollback`.
- **Rotate or revoke.** To rotate: make a new token (section 2), change the client's configuration, then revoke the old one with `camp tokens revoke <token id>` or from the dashboard. A token that was pasted somewhere it should not have been is revoked at once, not rotated later. Revoking takes effect on the next request.
- **A prompt-injected agent can do what its token can do.** Anything the agent reads (a web page, an issue, a log line from the app it deploys) may try to instruct it. Dry-run, scope, and an expiry are what bound the damage.

## 7. A story to try: deploy, see it fail, fix it, go live

This is what the repository's end-to-end test (`e2e/mcp.test.ts`) does against a real install, with the tools above. It uses the sample app of the install guide (`e2e/fixtures/sample-app/`) with its port changed to 4000, so the platform's default port (3000) is wrong on purpose. The agent runs in local mode, so that it can deploy a folder, and the same token checks the result over the remote endpoint.

1. `whoami`: the scopes are `deploy`, `logs:read`, `rollback`.
2. `create_project` with `dry_run: true`, then for real (`{ "name": "Mcp Demo" }`); `create_app` (`{ "project": "mcp-demo", "name": "Sample App" }`): port 3000.
3. `deploy_folder` with `dry_run: true` (`{ "project": "mcp-demo", "app": "sample-app", "path": "sample-app" }`): the plan lists the files and says a `.env` was left out. Then for real: it answers `queued`.
4. Poll `get_deployment` until `failed`. `failure` has the step `health_check`, the `kind` `wrong_port`, the reason, the `nextAction`, and the app's last log lines (`listening on 0.0.0.0:4000`): the app listens on 4000 and the platform asked 3000.
5. `update_app` `{ "port": 4000, "dry_run": true }`: a plan. Then for real. The app's port is now 4000, and the answer says it applies on the next deploy.
6. `redeploy`: poll `get_deployment` until `live`. Its `url` answers `hello from sample-app v1`.
7. Over the remote endpoint with the same token: `get_deployment` shows the same live deployment, `redeploy` again, and `rollback` with `dry_run: true` names the earlier version that would come back, and changes nothing.
8. `list_audit_events` with the agent's own token answers `missing_scope` (it has no `audit:read`). With a token that has `audit:read`, the steps appear under the agent's token: `project.create`, `app.create`, `app.update`, and one `deployment.create` for each deploy. The dry-run rollback is not there.

What this story does not cover, because it was not run: a real agent product doing it (section 3 and 4 clients), a remote `rollback` that is not a dry run, a custom domain, GitHub apps with `sync_from_git`, secrets with `secrets:read`, and any install behind HTTPS. The tests for those tools run against the API and a fake client only.
