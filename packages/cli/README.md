# @onenomad/cli

The `camp` command: deploy and operate apps from the terminal. Every command accepts `--json`; commands that
change something accept `--dry-run`.

## Install

```sh
npm install --global @onenomad/cli
camp --help
```

Needs Node 24 or newer.

## Example

```sh
camp login https://deploy.example.com
camp projects list --json
```

Agents and scripts set `CAMP_SERVER` and `CAMP_TOKEN` instead of logging in. `camp --help` lists the environment
variables and exit codes.

## Releasing (for maintainers)

The four published packages (`@onenomad/schema`, `sdk`, `mcp`, `cli`) share one version with the server, set everywhere by
`node scripts/version.ts <version>`. A release is made by pushing a tag `v<version>`: `.github/workflows/release.yml` packs
them (`pnpm pack` applies `publishConfig`, so `exports` point at `dist/`, and turns `workspace:*` into the real version) and
publishes them with provenance. The steps, and what to check first, are in [docs/release.md](../../docs/release.md).
To check the packed packages by hand: `CAMP_PACKAGING_TEST=1 pnpm test packages/cli/test/packaging.test.ts` packs the four,
installs them into an empty folder outside the repository and runs `camp` (needs the network).

MIT licence.
