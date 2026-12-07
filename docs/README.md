# Documentation

An index of everything under `docs/`. The project overview is in the [repository README](../README.md).

## Start here

- [guides/getting-started.md](guides/getting-started.md): from an installed server to a live app, a preview and a rollback, with the dashboard, `camp` and the MCP tools side by side.
- [agents/INSTALL.md](agents/INSTALL.md): install the server and the command line on a fresh Linux server, step by step. Written for an AI agent; a person can follow it too.
- [agents/MCP.md](agents/MCP.md): connect an agent client (Claude Code, Claude Desktop, Cursor, VS Code, Codex) over MCP, remotely or with `camp mcp`.
- [../packages/cli/agent-guide.md](../packages/cli/agent-guide.md): the short guide for an AI agent that `camp agent-guide` prints.

## Guides

For people and for AI agents who use Nomad Basecamp. A test runs every `camp` command in them through the real command line's parser.

### Apps and deploys

- [guides/projects-and-apps.md](guides/projects-and-apps.md): projects, apps, deployments, previews, rollback and app settings.
- [guides/environment-variables.md](guides/environment-variables.md): setting variables, the ones an app gets by itself, shared variables, importing a `.env` file and when a change reaches the app.
- [guides/github.md](guides/github.md): connect GitHub once so a push deploys production and a pull request gets a preview.
- [guides/domains.md](guides/domains.md): custom domains: the DNS record, the apex and www pair, redirects, branch domains, wildcards, the automatic checks and moving a domain from Vercel with the least downtime.
- [guides/dns.md](guides/dns.md): manage DNS records at DigitalOcean, Porkbun or Cloudflare from Basecamp, and import a zone.
- [guides/cron.md](guides/cron.md): cron jobs that call a path of your app on a schedule.
- [guides/rolling-releases.md](guides/rolling-releases.md): rolling releases: send a production deploy out in stages, with a cookie that keeps each visitor on one version, a 5xx rollback rule, and hold, promote and abort.
- [guides/flags.md](guides/flags.md): feature flags: make one, read it from a Next.js app with `@onenomad/flags`.
- [guides/vercel.md](guides/vercel.md): move a Next.js app from Vercel.

### Data

- [guides/databases.md](guides/databases.md): Postgres and Redis-compatible databases on your server: connection strings, attaching, restarting and restoring.
- [guides/storage.md](guides/storage.md): S3-compatible buckets for an app's files.
- [guides/backups.md](guides/backups.md): the daily backup, copies off the server, and restoring a database.

### Access and safety

- [guides/members-and-access.md](guides/members-and-access.md): roles, token scopes and project limits, invites and two-factor sign-in.
- [guides/firewall.md](guides/firewall.md): a project's firewall: ordered rules, rate limits, countries, the IP block list and attack challenge mode; what each does, how to avoid locking yourself out.
- [guides/deployment-protection.md](guides/deployment-protection.md): deployment protection: ask visitors to sign in as a project member or type a shared password before previews (or previews and production) answer.

### Watching and running the server

- [guides/notifications.md](guides/notifications.md): Slack, Discord, webhook and email channels, and the events they hear about.
- [guides/observability.md](guides/observability.md): logs, usage, metrics and the audit log.
- [guides/log-drains.md](guides/log-drains.md): log drains: send runtime, build and request logs to HTTPS, Datadog, Axiom, Better Stack or syslog; verifying the signature; buffering and drops.
- [guides/speed-insights.md](guides/speed-insights.md): Speed Insights: real visitors' Core Web Vitals and a score per app, with `@onenomad/insights`; the score formula and what is kept.
- [guides/web-analytics.md](guides/web-analytics.md): Web Analytics: visitors, page views, bounce rate and the top lists without a cookie; the daily visitor hash, what is kept, the DB-IP credit.
- [guides/server-admin.md](guides/server-admin.md): health checks, server logs, upgrading, the files that matter and moving to another machine.
- [guides/troubleshooting.md](guides/troubleshooting.md): what to do when a build, an app, a domain, a certificate, a sign-in or a command fails.

## Reference

Generated from the code; a test fails when one is out of date.

- [api/reference.md](api/reference.md): every API route with its access, parameters, answer, errors, an example, and the `camp` command and MCP tool that call it. Regenerate it with `pnpm --filter @onenomad/schema reference`.
- [api/errors.md](api/errors.md): every error code with its HTTP status, meaning, hint and the reasons in `detail.reason`. The same command regenerates it.
- [mcp/reference.md](mcp/reference.md): every MCP tool with what it does, its inputs and the routes it calls. Regenerate it with `pnpm --filter @onenomad/mcp reference`.
- [cli/reference.md](cli/reference.md): every `camp` command, argument and option. Regenerate it with `pnpm --filter @onenomad/cli reference`.

## Other references

- [../packages/schema/README.md](../packages/schema/README.md): the API contract and the rules for clients.
- [api-changes-phase-1-review.md](api-changes-phase-1-review.md): API changes made in the phase 1 closing review.
- [builder-confinement.md](builder-confinement.md): how the automatic builder is confined.
- [measurements.md](measurements.md): measured numbers about the platform, with their methods.
- [release.md](release.md): the maintainer's steps to publish a release (accounts, secrets, the release workflow, verifying it).

## Design notes (spikes)

Research and experiments done before building a part. They record what was tried and decided, not how the product behaves today.

- [spikes/data.md](spikes/data.md): Postgres, Redis and S3-compatible storage on one server.
- [spikes/https-without-domain.md](spikes/https-without-domain.md): HTTPS for an install that has an IP address and no domain.
- [spikes/mcp-clients.md](spikes/mcp-clients.md): MCP clients, transports and authentication.
- [spikes/nextjs.md](spikes/nextjs.md): Next.js in a container, its caches and skew protection.

## Project records

How the product was specified and built.

- [SOW.md](SOW.md): the statement of work: users, features with acceptance criteria, scope.
