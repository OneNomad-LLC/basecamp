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

## Names

The command name, product name and package scope are placeholders (decision Q-1). In the repository they come
from `packages/schema/src/brand.ts`; the package names also appear in the three `package.json` files and these READMEs.

## Releasing (for maintainers; nothing here is run by the build)

Do not publish before decision Q-13 (where the packages live) is made. The packages are `"private": true`
until then. Then, from the repository root:

1. `pnpm build` builds schema, sdk and cli to `dist/`, in that order.
2. `pnpm --filter "./packages/*" exec pnpm pack --pack-destination <folder>` makes the three tarballs. `pnpm pack`
   applies `publishConfig` (exports point at `dist/`) and turns `workspace:*` into the real version.
3. Verify: `CAMP_PACKAGING_TEST=1 pnpm test packages/cli/test/packaging.test.ts` installs the tarballs into an empty
   folder outside the repository and runs `camp`. Needs the network.
4. Publish schema, then sdk, then cli, with `pnpm publish` in each package after removing `"private": true`,
   with the account and scope chosen in Q-13. Bump `version` in all three first, together.

MIT licence.
