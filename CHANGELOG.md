# Changelog

All notable changes to Nomad Basecamp. The server image and the npm packages (`@onenomad/schema`, `@onenomad/sdk`,
`@onenomad/flags`, `@onenomad/insights`, `@onenomad/mcp`, `@onenomad/cli`) share one version number. Releases are named `v<version>`.

## 0.1.0-beta.8

Web Analytics keeps its history for good, and shows all of it.

### Web Analytics

- **The figures are no longer deleted after 90 days.** Hourly and daily visitors, page views, pages, referrers, countries and devices stay
  for as long as the app exists. They are counts and take little room. Each page view with its visitor hash is still deleted after
  2 days. Speed Insights figures are still kept 90 days.
- **A new range, `all`,** covers everything since the first view: in the dashboard, `camp analytics --range all`, the API
  (`range=all`) and the MCP tools `get_app_analytics` and `get_account_analytics`.

## 0.1.0-beta.7

Build caches stay within their cap, so they no longer fill the server's disk.

### Builds

- **An app's build cache is trimmed when its build ends.** The cap of 3 GB for each app (`CAMP_BUILD_CACHE_GB`) was only applied when
  the app's next build started, so a cache could stay well over it until then. The builder now trims the cache before it exits, after a
  failed build too. A cache that is over the cap now is trimmed by the app's next build.

## 0.1.0-beta.6

Log lines in the dashboard show the date as well as the time.

### Logs

- **Every log line has its date.** An app's Logs page and a deployment's build and deploy log showed only the time, so lines from
  different days looked alike. A line now starts with its date and time, such as `2026-12-15 14:03:27.104`, in your own time zone.

## 0.1.0-beta.5

The Observability page shows each app's uptime and its incidents.

### Uptime

- **Uptime and incidents in the dashboard.** The account's Observability page lists every app that has a live production version:
  whether it answers now, the share of the chosen range it was up, how many incidents there were and the time down. Below it is each
  incident, with when it began and ended, how long it lasted and whether the server restarted the container.
- It is read from what the app-down monitor has recorded since each app was made, so the history is there from the first day and
  nothing new is stored.
- The same figures are `GET /v1/metrics/uptime` in the API and the MCP tool `get_uptime`.
- An incident begins at the third failed health check in a row, so an outage shorter than about three minutes is not counted. Time
  when the server itself was down is not counted either. The [observability guide](docs/guides/observability.md#uptime) says what
  the figures count.

## 0.1.0-beta.4

An app that stops answering is shown as Down and restarted, and one server channel hears about it for every project.

### Apps that stop answering

- **The dashboard shows an app that is down.** A deployment stays `live` while its app has stopped answering, so the projects list, a
  project's apps and both overview cards showed nothing wrong. They now show **Down**, and since when, for as long as the health check
  fails. The API has it as `downSince` on an app and on the apps of the projects list, `camp apps list` and `camp apps get` print it,
  and the MCP tools `list_projects`, `list_apps` and `get_app` say it.
- **A hung app is restarted.** Docker restarts a container whose process exits, and a process that hangs never exits. When an app has
  failed three health checks in a row and its container is still running, the server restarts that container, once per outage, and the
  `app.down` message says so.

### Notifications

- **A server channel now hears every project's events**, as well as the server's own. One server channel with `app.down` on covers
  every app, and the projects you add later. Before, a server channel could have **App down** switched on and never receive one. A
  server channel that has every event on starts to receive each project's deploy, cron and domain messages after this update: turn
  off the ones you do not want.
- The `app.down` email is marked high priority (`X-Priority`, `Importance`, `Priority`). Gmail ignores those headers; the
  [notifications guide](docs/guides/notifications.md) says what to do there.

### Fixes

- Email to a port the server's network blocks failed only after two minutes, and held up the other notifications while it waited.
  It now fails within 20 seconds, and the message names the port and says what to try (many hosts block 25, 465 and 587).

## 0.1.0-beta.3

Apps of different projects are kept apart on the network, dashboard updates finish themselves, and the installer installs a release's
exact image.

### Breaking changes

- **Apps of different projects can no longer reach each other.** Every project now has a network of its own, and its apps (production
  and previews) join only it. An app that called an app of another project by its container name must call its public address instead.
  Apps of one project still reach each other by container name.
- **Tokens need the `deploy` scope to read environment variables, bucket objects and GitHub repositories.** A token made with only
  `logs:read`, say, could read them before. The default scopes include `deploy`, so most tokens are not affected.

### Updates

- An update from the dashboard now finishes itself. The installer that carries it out is the one already on the server, so the host
  steps of a new release used to wait for a manual `sudo camp-admin upgrade --version <same version>`. The installer now records how far
  it set the host up (`CAMP_HOST_LEVEL`), and a server that finds the host set up by an older installer asks the updater for one more run
  of its own version, once. If that cannot be done (no updater, or the run failed), the Updates card, `camp server update` and
  `camp server doctor` show the command to run.
- The release attaches `image-digest`, covered by `SHA256SUMS`, and the installer installs and upgrades a published release by that
  digest, so a tag pushed again cannot change what is installed. Releases from before this have no such file: the installer uses the tag
  and says so.
- Every download the installer makes is HTTPS only (`--proto '=https' --tlsv1.2`).
- The check that refuses a downgrade reads the running version from the image's label first, not from the server's own answer.

### Security

- Apps no longer reach the object storage's cluster and admin ports, or other projects' apps, before they are let through the proxy's
  Deployment Protection and firewall. Each project's network gets a /24 from `10.201.0.0/16` (`CAMP_PROJECT_NETWORK_POOL` changes the
  range), and the cloud metadata firewall rules cover that range too. Project networks start once the host is ready: while the host is
  behind, apps stay on the shared apps network, so they are never on a project network without those rules.
- A server moves its running apps to their project networks when it starts, without restarting them. The "Apps share one network" known
  limit of 0.1.0-beta.1 no longer applies.
- The update folder is mounted into the server container on its own, so the server cannot swap it for a link while the updater uses it.
- With private notification targets allowed, the internal admin network that stays refused is taken from the server's settings instead
  of a fixed range.
- An app's memory limit, and its build's, cannot be above the server's memory. A build's time limit is at most 240 minutes.

### Fixes

- The MCP tools `list_databases` and `list_buckets` answer again; they failed their own output check.

## 0.1.0-beta.2

Security fixes from an audit, and limits that keep a server's disk from filling up. Update every server running 0.1.0-beta.1.

### Breaking changes

- **One command after the update.** An update is carried out by the installer the server already has, so updating from 0.1.0-beta.1
  leaves the old updater in place. After the update, run this once on the server; it replaces the server container again and installs
  the fixed updater:
  ```sh
  sudo camp-admin upgrade --version 0.1.0-beta.2
  ```
  A server installed fresh with 0.1.0-beta.2 needs nothing.
- App containers no longer have the `NET_RAW` capability. An app that sends raw packets (`ping`, for example) cannot do so any more;
  ordinary network connections are not affected.

### Security

- The updater that installs a release asked for from the dashboard runs as root on the host. It no longer writes through a symbolic link
  in the folder it shares with the server container, so a compromised server can no longer use it to change files on the host. It now
  keeps its working files in `<data dir>/updater`. See Breaking changes for the one command that installs it on an existing server.
- Connecting a database or bucket to an app of another project now needs the right to read its secrets on a project it is already
  connected to. Before, any member of such a project, a viewer included, could connect it and read its credentials through their own app.
- A token limited to some projects, with the `tokens:manage` scope, now lists and revokes only tokens limited to some of those projects.
- The password page of Deployment Protection counts an attempt before it checks the password, so parallel guesses can no longer pass its
  limit of ten. Visitors on one IPv6 network share one limit there and in the analytics intake.
- The GitHub webhook has a rate limit, checked before the body is read.
- App containers no longer have the `NET_RAW` capability (see Breaking changes).
- With private notification and log drain targets allowed, link-local addresses (the cloud metadata address) and the server's internal
  admin network stay refused.
- The automatic builder can no longer reach `100.64.0.0/10`.
- `camp mcp`: `deploy_folder` only sends the folder `camp mcp` was started in, or a folder below it. App and build logs reach the model
  marked as untrusted text. `detach_database` and `detach_bucket` are marked destructive.
- `camp login` opens the approval link only when it is on the server you named. The approval page shows the address the request came from
  and when it started.
- `camp logs` removes terminal control sequences from app output.

### Disk

- Untagged image layers left by builds are removed every hour when no build is running, not only when the server starts.
- Each app's build cache is capped at 3 GB (`CAMP_BUILD_CACHE_GB` in the server's `.env` changes it). The cache of an app not built for 14
  days is removed.
- How many earlier versions an app keeps for rollback is a setting: `camp apps set <app> --rollback-versions <n>` or the app's settings
  in the dashboard, 1 to 50, 10 by default.
- A build is refused when less than 10 GB, or 10% of the disk, is free, and the failed deployment says how to free space. A new server
  notification, `disk.high`, tells you when the disk is 85% full; server channels that hear `backup.failed` get it too.
- An upgrade keeps the newest five database copies in `<data dir>/backups`, as an install does. Before, every upgrade left one more.

## 0.1.0-beta.1

The first public release, and a beta. Everything below is new.

### Install

- One script turns a fresh Ubuntu 22.04, Ubuntu 24.04 or Debian 12 server (4 GB of memory or more) into a working platform: Docker if it is
  missing, then the server, Postgres and Caddy as containers, then a one-time setup link for the owner. `--dry-run` checks the machine and
  changes nothing; `--json` prints one result object; every failure has its own exit code and a hint. Safe to run again.
- Installs from a published image with one line (`curl ... | sudo sh -s -- --version 0.1.0-beta.1 --public-url ...`), or builds the image from a copy of
  the repository (`--build-from`).
- HTTPS by default: a Let's Encrypt certificate for the server's own address, or for a domain; the dashboard and every app get HTTPS.
- `camp-admin` on the server: `status`, `setup-link`, `token create`, `backup`, `restore`, `key export`, `upgrade`, `doctor`, `user reset-two-factor`.

### Deploy and rollback

- Projects and apps. Deploy a folder with `camp deploy`; builds with the app's own Dockerfile or automatically (Railpack) in a locked-down
  builder with its own network, memory, CPU and time limits.
- Deploys with no downtime: the new version must pass a health check before it takes traffic. Rollback to a previous version without a rebuild.
- Container logs with rotation, build logs and live log streaming.

### Diagnosis

- A failed deploy says which step failed, why in plain words, and the exact `camp` command to fix it. Production keeps serving the old version.

### CLI (`camp`)

- Every command takes `--json`; commands that change something take `--dry-run`. Documented exit codes. `camp agent-guide` prints a short
  guide for an AI agent; [the CLI reference](docs/cli/reference.md) is generated from the commands.
- Sign in from a browser (`camp login`) or with a token (`CAMP_SERVER`, `CAMP_TOKEN`).

### MCP

- An MCP server for AI agents: remote at `/mcp` on the server, or local with `camp mcp`. Same permissions as the API; setup for Claude Code,
  Claude Desktop, Cursor, VS Code and Codex is in [docs/agents/MCP.md](docs/agents/MCP.md).

### Dashboard

- A web dashboard on the same API: projects, apps, deployments, logs, variables, domains, databases, buckets, backups, cron, people,
  notifications and usage.

### GitHub and previews

- Connect GitHub from the dashboard (a GitHub App made for your server, installable on a personal account or an organisation), import a
  repository, deploy on push. The import finds the databases, buckets and variables the repository needs and offers to create them.
- Each app chooses its production branch, and whether a push to it deploys (on by default; off means deploy with `camp apps sync`).
- A preview for every branch or pull request, with its own address and variables, a status on the pull request and a comment with the link.
  Which branches get previews is a list of patterns (`feature/*`, `!dependabot/*`). Variables can be set for one branch's previews.
  Previews of a folder with `camp deploy --preview <branch>`.

### Domains and HTTPS

- Custom domains with automatic certificates; the DNS records to create are shown and checked against the domain's own nameservers, and a
  domain verifies itself when its records appear. In IP mode apps get an `sslip.io` address.
- An apex and its www together, one redirecting to the other; a branch on its own domain; wildcard domains whose names get a certificate on
  their first visit.

### DNS

- Connect DigitalOcean, Porkbun or Cloudflare and edit every record of their zones from Basecamp. A domain added to an app gets its record
  by itself when its zone is connected; when other records are at the name, Basecamp asks before replacing them. Import a BIND zone file (a
  Vercel export, for example).
- Move a domain's DNS: create a zone at DigitalOcean, copy a zone from one provider to another, and switch the nameservers at Porkbun
  (`camp dns move <domain> --to <connection>`). The switch is refused while DNSSEC is on, when the new provider lacks records that answer now,
  or when Basecamp cannot read what answers now, unless forced.

### Protection, firewall and rolling releases

- Deployment protection: previews (or everything) behind sign-in to the server or a shared password.
- A firewall per app: deny and allow rules, rate limits, IP blocks, and an attack challenge mode that a real browser passes.
- Apps cannot reach the cloud's metadata address (169.254.169.254): the installer adds the firewall rule, and an upgrade applies it to a
  server that is already installed.
- Rolling releases: a new version takes a growing share of visitors, each visitor stays on one version, and a version that answers with
  errors is rolled back by itself.

### Analytics, metrics and log drains

- Web Analytics (page views, referrers, UTM, device, browser and system) and Speed Insights (real visitors' Web Vitals), without a third
  party. Request metrics per app from the proxy's access log.
- Log drains: build, runtime and request lines sent to an HTTPS receiver (signed) or a TLS syslog receiver.

### Feature flags

- Boolean, string, number or JSON flags per project, with their own settings in production and in previews, rules on the caller's context
  and percentage rollouts. Change one in the dashboard or with `camp flags` and apps see it within seconds, with no deploy; an SDK reads
  them from a Next.js app.

### Environment variables and secrets

- Variables per app and per environment; secrets are encrypted at rest (AES-256-GCM, key file on the server) and never printed in logs or
  API answers unless a token has the `secrets:read` scope.

### Next.js

- The data cache and the image cache survive a deploy; ISR pages keep working. Skew protection: the previous version keeps answering open
  browser tabs for a window you choose. `vercel.json` cron jobs become cron jobs; [a guide for moving from Vercel](docs/guides/vercel.md).

### Cron

- Scheduled jobs per app, run by the platform with `CRON_SECRET`; each run is recorded; run one by hand.

### Postgres, Redis and buckets

- Postgres 18 (with pgvector when asked) and Valkey 9 (Redis-compatible) per project, attached to an app with the connection string in its environment, with a memory
  limit. S3-compatible buckets (Garage) with public or private access and signed addresses.

### Backups and restore

- Scheduled and manual backups of the platform database, each database and bucket, and uploaded sources, to local disk and to any S3.
  The encryption key is backed up locked with a passphrase. Restore onto a fresh install (`docs/agents/INSTALL.md`, section 12).

### People and two-factor sign-in

- Invites, roles per project (admin, developer, viewer), scoped tokens with expiry, an audit log. Two-factor sign-in (authenticator app and
  recovery codes); the owner can reset someone else's.

### Notifications

- Webhooks (Slack, Discord or plain JSON) and email through your own SMTP server, for failed deploys, an app that is down or back, failed
  cron runs and failed backups. A monitor checks every app each minute.

### Usage

- CPU, memory, network and disk per app, over the last hour, day or week; the host's own as well.

### Upgrades

- `camp-admin upgrade --version <v>`: pulls or builds the new image, saves the database just before the switch, replaces only the server
  container (apps keep answering), and puts the old version back by itself if the new one does not become healthy or the upgrade is
  interrupted (Ctrl-C, a dropped SSH session). A run after an upgrade that was killed outright keeps the way back that one saved. A
  downgrade is refused. `camp server doctor` checks the server's health.
- Updates from the dashboard: the server checks GitHub for newer releases every 6 hours and on demand (one anonymous request; it can be
  turned off), and the owner installs one from the dashboard (Settings, Updates), the CLI (`camp server update`, `check`, `apply`) or MCP.
  An updater the installer sets up on the host (systemd) runs the same upgrade, with the same backup and rollback.
- An update with breaking changes shows a warning with the release notes and must be confirmed explicitly. "Update Automatically" (off by
  default) installs newer releases by itself, never one with breaking changes: that one waits, and the server's notification channels are told.

### Known limits

- **One real server so far.** A DigitalOcean server (Ubuntu 24.04, 8 GB) has run Basecamp since early December 2026, serving real apps:
  installed from a copy of the code (`--build-from`) and upgraded the same way several times. Its GitHub App is connected for real (pushes
  and pull requests build and deploy), its custom domains verified against real DNS with Let's Encrypt certificates, and its Porkbun and
  DigitalOcean DNS connections are in use. Not yet run: the one-line install from a published image, Ubuntu 22.04 or Debian 12 on a real
  server, a Cloudflare DNS connection, and a DNS move against the real providers. A snap-installed Docker is refused. Let's Encrypt's
  rate limits apply (the guide says how to avoid them).
- **Two-factor** QR codes were drawn by the project's own encoder and not yet scanned with a phone.
- **Databases and buckets** were tested with real containers on one machine, not at the size of a real workload; a restore between two real
  servers and from a real S3 provider was not run.
- **Next.js** features were tested with a Next.js 16 fixture, not with a large real app; the skew-protection window is per app, not per route.
- **Memory.** A 4 GB server is the minimum; the server's memory peaks at about 410 MiB while it starts. A very large build can run out of
  memory on it; the guide says to ask before adding swap.
- **Updates from the dashboard** were tested in two halves that have not yet run together on a real server: the server against a stand-in for
  GitHub, and the host's updater without systemd.
- **Upgrading from a published release** was run against a local registry, not against `ghcr.io`. `camp-admin upgrade` recreates Postgres (same
  major version only) and Caddy as well as the server when the release's `compose.yml` changes them; the apps' ports stop answering for the
  seconds Caddy takes to restart (measured at about 0.2 seconds on Docker Desktop, not on a real server), and `camp-admin doctor` warns when a
  container does not match the file. A change of Postgres's major version is still refused.
- **Account recovery.** There is no recovery for a lost owner password except `camp-admin setup-link` on the server.
- **Apps share one network.** An app can reach another app's port on the server's internal network; only the builder and the cloud metadata
  address are fenced off.
