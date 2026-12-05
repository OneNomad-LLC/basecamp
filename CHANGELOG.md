# Changelog

All notable changes to Nomad Basecamp. The server image and the npm packages (`@onenomad/schema`, `@onenomad/sdk`,
`@onenomad/mcp`, `@onenomad/cli`) share one version number. Releases are named `v<version>`.

## 0.1.0

The first release. Everything below is new.

### Install

- One script turns a fresh Ubuntu 22.04, Ubuntu 24.04 or Debian 12 server (4 GB of memory or more) into a working platform: Docker if it is
  missing, then the server, Postgres and Caddy as containers, then a one-time setup link for the owner. `--dry-run` checks the machine and
  changes nothing; `--json` prints one result object; every failure has its own exit code and a hint. Safe to run again.
- Installs from a published image with one line (`curl ... | sudo sh -s -- --version 0.1.0 --public-url ...`), or builds the image from a copy of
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

- Connect GitHub from the dashboard (a GitHub App made for your server), import a repository, deploy on push.
- A preview for every branch or pull request, with its own address and variables, a status on the pull request and a comment with the link.
  Previews of a folder with `camp deploy --preview <branch>`.

### Domains and HTTPS

- Custom domains with automatic certificates; the DNS records to create are shown and checked. In IP mode apps get an `sslip.io` address.

### Environment variables and secrets

- Variables per app and per environment; secrets are encrypted at rest (AES-256-GCM, key file on the server) and never printed in logs or
  API answers unless a token has the `secrets:read` scope.

### Next.js

- The data cache and the image cache survive a deploy; ISR pages keep working. Skew protection: the previous version keeps answering open
  browser tabs for a window you choose. `vercel.json` cron jobs become cron jobs; [a guide for moving from Vercel](docs/guides/vercel.md).

### Cron

- Scheduled jobs per app, run by the platform with `CRON_SECRET`; each run is recorded; run one by hand.

### Postgres, Redis and buckets

- Postgres 18 and Valkey 9 (Redis-compatible) per project, attached to an app with the connection string in its environment, with a memory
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

- `camp-admin upgrade --version <v>`: saves the database first, pulls or builds the new image, replaces only the server container (apps keep
  answering), and puts the old version back by itself if the new one does not become healthy. A downgrade is refused. `camp server doctor`
  checks the server's health.

### Known limits

- **Not run on a real server.** The installer, upgrades, backups and restore were tested in containers on Docker Desktop and with the full
  stack on one machine, not yet on a fresh cloud server with systemd, `ufw` or a cloud firewall; install times on a real network are not
  measured. A snap-installed Docker is refused. Nothing was run against GitHub itself, only against a stand-in of it, so the first real
  connection may need fixing. Custom-domain verification was not run against real DNS, and Let's Encrypt's rate limits apply (the guide
  says how to avoid them).
- **Two-factor** QR codes were drawn by the project's own encoder and not yet scanned with a phone.
- **Databases and buckets** were tested with real containers on one machine, not at the size of a real workload; a restore between two real
  servers and from a real S3 provider was not run.
- **Next.js** features were tested with a Next.js 16 fixture, not with a large real app; the skew-protection window is per app, not per route.
- **Memory.** A 4 GB server is the minimum; the server's memory peaks at about 410 MiB while it starts. A very large build can run out of
  memory on it; the guide says to ask before adding swap.
- **Upgrading from a published release** was run against a local registry, not against `ghcr.io`. `camp-admin upgrade` recreates Postgres (same
  major version only) and Caddy as well as the server when the release's `compose.yml` changes them; the apps' ports stop answering for the
  seconds Caddy takes to restart (measured at about 0.2 seconds on Docker Desktop, not on a real server), and `camp-admin doctor` warns when a
  container does not match the file. A change of Postgres's major version is still refused.
- **Account recovery.** There is no recovery for a lost owner password except `camp-admin setup-link` on the server; there is no automatic
  update check (by choice).
- **Wording.** The names (`camp`, `Nomad Basecamp`, `@onenomad`) are final for this release, but the repository name used in the install
  one-liner (`onenomad/basecamp`) is confirmed only when the repository is created.
