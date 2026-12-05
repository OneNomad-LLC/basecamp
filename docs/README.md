# Documentation

An index of everything under `docs/`. The project overview is in the [repository README](../README.md).

## Guides

For people and for AI agents who install, use or connect to Nomad Basecamp.

- [agents/INSTALL.md](agents/INSTALL.md): install the server and the command line on a fresh Linux server, step by step. Written for an AI agent; a person can follow it too.
- [agents/MCP.md](agents/MCP.md): connect an agent client (Claude Code, Claude Desktop, Cursor, VS Code, Codex) over MCP, remotely or with `camp mcp`.
- [guides/vercel.md](guides/vercel.md): move a Next.js app from Vercel.
- [guides/domains.md](guides/domains.md): custom domains: the DNS record, the apex and www pair, redirects, branch domains, wildcards, the automatic checks and moving a domain from Vercel with the least downtime.
- [guides/flags.md](guides/flags.md): feature flags: make one, read it from a Next.js app with `@onenomad/flags`.
- [guides/firewall.md](guides/firewall.md): a project's firewall: ordered rules, rate limits, countries, the IP block list and attack challenge mode; what each does, how to avoid locking yourself out.
- [guides/log-drains.md](guides/log-drains.md): log drains: send runtime, build and request logs to HTTPS, Datadog, Axiom, Better Stack or syslog; verifying the signature; buffering and drops.
- [guides/deployment-protection.md](guides/deployment-protection.md): deployment protection: ask visitors to sign in as a project member or type a shared password before previews (or previews and production) answer.
- [guides/rolling-releases.md](guides/rolling-releases.md): rolling releases: send a production deploy out in stages, with a cookie that keeps each visitor on one version, a 5xx rollback rule, and hold, promote and abort.
- [guides/speed-insights.md](guides/speed-insights.md): Speed Insights: real visitors' Core Web Vitals and a score per app, with `@onenomad/insights`; the score formula and what is kept.
- [guides/web-analytics.md](guides/web-analytics.md): Web Analytics: visitors, page views, bounce rate and the top lists without a cookie; the daily visitor hash, what is kept, the DB-IP credit.
- [../packages/cli/agent-guide.md](../packages/cli/agent-guide.md): the short guide for an AI agent that `camp agent-guide` prints.

## Reference

- [cli/reference.md](cli/reference.md): every `camp` command, argument and option, generated from the commands. Regenerate it with `pnpm --filter @onenomad/cli reference`; a test fails when it is out of date.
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
