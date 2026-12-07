# Releasing 0.1.0: the maintainer's steps

Everything that could be prepared is in the repository: the version is 0.1.0 everywhere, `CHANGELOG.md` has its section, the
licences are checked, and `.github/workflows/release.yml` builds and publishes on a tag. What is left needs your accounts, so it is
here, in order. Nothing in the repository has published anything, and agents never do.

Two things this assumes, to confirm as you go:

- **The repository is `OneNomad-LLC/basecamp`** (the GitHub organisation `onenomad`, from Q-13). The name appears in the install
  one-liner, the raw file addresses in `install/install.sh` (`RAW_BASE`), the image name (`ghcr.io/onenomad-llc/basecamp-server`, in
  `install/install.sh` and `.github/workflows/release.yml`), the packages' `repository` field and the docs. If you choose another
  name, change it everywhere in one go: `git grep OneNomad-LLC/basecamp`.
- **The npm organisation is `onenomad`**, so the packages are `@onenomad/schema`, `@onenomad/sdk`, `@onenomad/flags`, `@onenomad/mcp` and `@onenomad/cli`.

## 1. Before anything: check the code

1. On a quiet machine, with nothing else using Docker: `CAMP_SLOW_TESTS=1 pnpm test` (the whole set, about 6 minutes, including the real
   install and the end-to-end tests) and `pnpm lint` and `pnpm typecheck`.
2. `CAMP_PACKAGING_TEST=1 pnpm exec vitest run packages/cli/test/packaging.test.ts` (needs the network: it packs the packages,
   installs them into an empty folder and runs `camp --version` and `camp agent-guide`). `@onenomad/flags` and `@onenomad/insights` copy the
   evaluator and the collector into `dist` as the last step of their `build`; the release workflow runs `pnpm build` before it packs, and both
   packages also have a `prepack` that builds again, so a tarball can never be made from a `dist` that lacks them.
3. `node scripts/third-party-licenses.ts --check` (passes when the list is current and no copyleft licence reaches an MIT package).
4. A real server. An install from the checkout on a fresh 4 GB or larger Ubuntu 24.04 server (a throwaway droplet is enough), following
   `docs/agents/INSTALL.md`. Much of the guide is marked UNVERIFIED because it never ran on a real server; this is the run that settles it.
   Also run an upgrade on it: `sudo camp-admin upgrade --version 0.1.0 --build-from <checkout> --dry-run`.

## 2. GitHub

5. **Create the repository** `OneNomad-LLC/basecamp` under the OneNomad organisation, **public** (npm provenance, which the workflow uses, only
   works for a public repository), with no files in it.
6. **Push the branch and open the pull request.** From this checkout:
   `git remote add origin git@github.com:OneNomad-LLC/basecamp.git`, `git push -u origin development`, then open a pull request from `development` into
   `main` (the repository is new, so the pull request carries the whole history). Work lands on `development` and a release promotes it
   into `main` ([CONTRIBUTING.md](../CONTRIBUTING.md)).
7. **Wait for CI to be green** on the pull request: `ci.yml` (lint, typecheck, the full tests) and `e2e.yml` (the core loop on a runner).
   Neither workflow has ever run, so expect to fix something here; send the failing log to whoever is building. Then merge.
8. **Organisation settings.** In the organisation: Settings, Actions, General, Workflow permissions: allow the workflows to run (the
   release workflow asks for `packages: write`, `contents: write` and `id-token: write` itself, so the default read-only setting is fine
   unless the organisation caps it). Settings, Packages: allow public packages. The first image push creates the package under the organisation.

## 3. npm

9. **Create the npm organisation `onenomad`** at npmjs.com (a free organisation is enough for public packages).
10. **Make a token that can publish to it:** npmjs.com, Access Tokens, Generate New Token, Granular access token, permission Read and
    write on the `@onenomad` scope, with "bypass two-factor authentication" allowed (the workflow cannot type a code), the shortest
    expiry you are comfortable with.
11. **Add it to the repository** as a secret named `NPM_TOKEN`: repository Settings, Secrets and variables, Actions, New repository secret.

## 4. Rehearse

12. **Run the release workflow as a dry run:** Actions, Release, Run workflow, branch `main`, `dry_run` ticked (it is the default). It runs
    the checks, builds the image for amd64 and arm64, packs the six packages and runs `npm publish --dry-run`, builds the release notes
    from `CHANGELOG.md`, and pushes and publishes nothing. Read its log: the notes at the end of the last job are what the release will say.
    The arm64 build runs under emulation and is slow (15 to 25 minutes). If it fails, set `PLATFORMS: linux/amd64` in
    `.github/workflows/release.yml`, and an arm64 server then cannot use the image (say so in the release notes).

## 5. Release

13. **Promote, tag and push.** First merge a pull request from `development` into `main` (for the first release, the one from step 6).
    The tag must be `v` plus the version in `package.json`, or the workflow stops at its first step.
    ```sh
    git checkout main && git pull
    git tag -a v0.1.0 -m "Nomad Basecamp 0.1.0"
    git push origin v0.1.0
    ```
    The workflow then publishes the image to `ghcr.io/onenomad-llc/basecamp-server:0.1.0` and `:latest`, then, once that has succeeded, the six packages to npm (schema, sdk, flags, insights, mcp, cli) with provenance,
    and creates the GitHub release with the changelog section and `install.sh`, `compose.yml`, `camp-admin` and `SHA256SUMS` attached. The
    workflow makes `SHA256SUMS` from those three files; `install.sh --version` (a piped install or an upgrade, dry run too) downloads the files from the
    tag and the sums from the release, and stops with exit 20 (`files_checksum`) before changing anything if a file does not match or the sums are missing.
14. **Make the image public.** The first push creates the package private. On github.com: the organisation, Packages, `basecamp-server`,
    Package settings, Change visibility, Public. (Until then an anonymous `docker pull` fails.) The workflow sets the image's source label,
    so the package is already linked to the repository.

## 6. Verify as a user would

15. On a fresh server (Ubuntu 24.04, 4 GB or more, `curl` installed), first the dry run, then the real thing:
    ```sh
    curl -fsSL https://raw.githubusercontent.com/OneNomad-LLC/basecamp/v0.1.0/install/install.sh | sudo sh -s -- --version 0.1.0 --public-url "https://<server-ip>" --dry-run
    curl -fsSL https://raw.githubusercontent.com/OneNomad-LLC/basecamp/v0.1.0/install/install.sh | sudo sh -s -- --version 0.1.0 --public-url "https://<server-ip>"
    ```
    Open the setup link it prints. Then `camp-admin status` (version 0.1.0) and `camp-admin doctor`.
16. On your own machine: `npm install -g @onenomad/cli`, then `camp --version` (prints `0.1.0`) and `camp agent-guide`.
17. `docker pull ghcr.io/onenomad-llc/basecamp-server:0.1.0` from a machine that is not signed in to GitHub.
18. Check the GitHub release page: the notes, and the four attached files (`install.sh`, `compose.yml`, `camp-admin`, `SHA256SUMS`).
    `sha256sum -c SHA256SUMS` in a folder with the three downloads should print three `OK`.
19. Do the README quickstart once from the installed `camp`: login, deploy a small app, roll back.

## If something goes wrong

- **The workflow fails before it publishes anything** (the checks, the tag check): fix it, delete the tag
  (`git push origin :refs/tags/v0.1.0` and `git tag -d v0.1.0`), and tag the fixed commit again.
- **It fails part way through publishing.** The image is pushed first and the packages only after it, because a version on npm can
  never be published again: so either nothing is on npm yet, or the image is out and some packages are missing. Run the workflow again
  from the same tag (Actions, the failed run, Re-run failed jobs). It skips packages already on npm, and pushing the image again is harmless.
- **A published version is bad.** Never reuse the number: fix, bump (`node scripts/version.ts 0.1.1`, add a CHANGELOG section) and
  release 0.1.1. Mark the bad one with `npm deprecate @onenomad/cli@0.1.0 "use 0.1.1"` for each package, and edit the GitHub release.
  npm allows removing a version only within 72 hours and only if nothing depends on it; do not rely on that.
- **The install one-liner returns 404:** the tag does not exist yet, or the repository is private, or its name is not `OneNomad-LLC/basecamp`.

## Release after this one

`node scripts/version.ts <new version>`, add `## <new version>` to `CHANGELOG.md`, `node scripts/third-party-licenses.ts` if the
dependencies changed, commit, merge, and repeat sections 4 to 6 (the secrets and settings stay).
