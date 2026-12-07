# Nomad Basecamp

Nomad Basecamp is an open source deploy platform that installs on one Linux server with one command. It builds and runs any app in a container, gives each branch a preview URL, rolls back in seconds, and bundles blob storage, Postgres and Redis. A CLI (`camp`), an MCP server and a web dashboard are three clients of one API, so an AI agent can do everything a person can. It is for solo developers who build with AI agents, and for small teams and agencies who need access per project.

Status: pre-release. Version 0.1.0 is prepared but not published yet: until it is, there is no server image to pull and no npm package, and the path that works is the install from a copy of the repository below. What is in the release is in [CHANGELOG.md](CHANGELOG.md).

## What it does

- Installs on a fresh Ubuntu or Debian server with one script, and prints a one-time setup link for the owner.
- Users, invites and a role (admin, developer, viewer) per project. Scoped access tokens for agents, with optional project lists and expiry.
- Projects and apps. Deploy a local folder with `camp deploy`, or import a GitHub repository and deploy on push.
- Builds with a Dockerfile or automatically; deploys without downtime; rollback without a rebuild.
- A preview per branch or pull request, with its own address and variables.
- Custom domains with automatic HTTPS. Environment variables and secrets. Logs. Cron jobs.
- Next.js extras: the data and image caches survive a deploy, and a previous version keeps serving open browser tabs.
- Blob storage with an S3 API, Postgres and Redis, with backups and restore.
- A CLI with `--json` output, documented exit codes and `--dry-run`. An MCP server (remote at `/mcp`, or local with `camp mcp`). A dashboard.
- An audit log, notifications and usage per app.

## Install

The server, on a fresh Ubuntu 22.04, Ubuntu 24.04 or Debian 12 machine with at least 4 GB of memory, is installed by `install/install.sh`, which builds the server image from a copy of this repository:

```sh
sudo sh install/install.sh --build-from . --public-url "https://<server-ip>"
```

Run it with `--dry-run` first: it checks the server and changes nothing. The full steps, with every check, are in [the install guide](docs/agents/INSTALL.md), written so that a person or an AI agent can follow it.

After the first release is published (not before), the server installs with one line, which pulls the release's image and needs nothing else on the server but `curl`:

```sh
curl -fsSL https://raw.githubusercontent.com/OneNomad-LLC/basecamp/v0.1.0/install/install.sh | sudo sh -s -- --version 0.1.0 --public-url "https://<server-ip>"
```

The command line needs Node 24 or newer. After the first release is published it installs with `npm install -g @onenomad/cli`. Until then, run it from a copy of the repository (`pnpm install`, then `packages/cli/bin/camp.js`); the install guide shows how to make it a `camp` program.

## Quickstart

1. Install the server (above). The installer prints a setup link.
2. Open the setup link in a browser and choose the owner's email and password.
3. Sign in from your machine: `camp login https://<server-ip>`
4. In your app's folder: `camp deploy --app my-app --create`

`camp` prints the live address when the deploy is healthy. If it fails, `camp deployments get <id>` says which step failed and what to do. `camp rollback` goes back to the previous version.

## Guides

- [Install guide](docs/agents/INSTALL.md): install the server and the command line, step by step.
- [MCP setup](docs/agents/MCP.md): connect Claude Code, Claude Desktop, Cursor, VS Code or Codex.
- [Moving a Next.js app from Vercel](docs/guides/vercel.md)
- [Custom domains](docs/guides/domains.md): the apex and www pair, redirects, branch domains, wildcards.
- [CLI reference](docs/cli/reference.md): every command and option, generated from the commands.
- [Agent guide](packages/cli/agent-guide.md): a short guide for an AI agent. `camp agent-guide` prints it.
- [All documentation](docs/README.md)

## Licences

- The server (`apps/server`) and the dashboard (`apps/dashboard`) are under the GNU Affero General Public License v3 (AGPL-3.0-only). The text is in `LICENSE` and in each of those folders.
- The schema, SDK, CLI and MCP packages (`packages/schema`, `packages/sdk`, `packages/cli`, `packages/mcp`) are under the MIT licence, each with its own `LICENSE`.
- [LICENSING.md](LICENSING.md) explains the split; [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) lists the licences of what they depend on.

## Contributing and tests

It is a pnpm workspace. Node 24 or newer and pnpm 10.

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm test
```

`pnpm test` runs the default suite. Tests that need Docker or take long run only with `CAMP_SLOW_TESTS=1 pnpm test`. The CLI reference is generated: after changing a command or its help text, run `pnpm --filter @onenomad/cli reference` and commit the result (a test fails when it is out of date).
