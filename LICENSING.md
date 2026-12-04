# Licensing

This repository holds two kinds of code under two licences. Each package folder has its own `LICENSE` file and a
`license` field in its `package.json`; those are the authority for that folder. The `LICENSE` file in this folder is the
text of the GNU Affero General Public License, because most of the code is the server.

| Package | Licence | Published to npm |
| --- | --- | --- |
| `apps/server` (`@onenomad/server`) | AGPL-3.0-only | no: shipped as the container image `ghcr.io/onenomad/basecamp-server` |
| `apps/dashboard` (`@onenomad/dashboard`) | AGPL-3.0-only | no: built into the server image |
| `packages/schema` (`@onenomad/schema`) | MIT | yes |
| `packages/sdk` (`@onenomad/sdk`) | MIT | yes |
| `packages/flags` (`@onenomad/flags`) | MIT | yes |
| `packages/insights` (`@onenomad/insights`) | MIT | yes |
| `packages/mcp` (`@onenomad/mcp`) | MIT | yes |
| `packages/cli` (`@onenomad/cli`, the `camp` command) | MIT | yes |

## Why two licences

- The server and the dashboard are AGPL, so anyone who runs a changed copy as a service for other people must offer those
  people the changed source. Running the unchanged image on your own servers, for your own apps, asks nothing of you.
- The schema, the SDK, the flags and insights packages, the MCP package and the CLI are MIT, so you can use them in your own tools and scripts, including
  closed-source ones, with no obligation beyond keeping the licence notice.

The MIT packages never import code from the AGPL ones. `@onenomad/schema` is the shared contract: it is MIT so that both
sides can depend on it.

## Third-party code

Everything the published packages and the server image depend on at runtime, with each one's licence, is listed in
[THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md). Regenerate it with `node scripts/third-party-licenses.ts` after the
dependencies change; the same script fails when a copyleft licence reaches one of the MIT packages.
