# Releasing: the maintainer's steps

A release is a tag. Pushing `v<version>` runs `.github/workflows/release.yml`, which checks the code, pushes the server image to
`ghcr.io/onenomad-llc/basecamp-server`, publishes the six npm packages (`@onenomad/schema`, `sdk`, `flags`, `insights`, `mcp`, `cli`) and
creates the GitHub release. Nothing is ever published from a person's machine.

A version with a suffix (`0.1.0-beta.1`, `0.2.0-rc1`) is a pre-release: its image is not tagged `latest`, its packages go to npm under the
tag `next` instead of `latest`, and its GitHub release is marked as a pre-release.

## Once per repository

1. **The repository is public.** npm provenance, which the workflow uses, only works for a public repository; while it is private the
   workflow builds the image without pushing it and skips npm.
2. **Actions may write packages.** In the organisation: Settings, Actions, General. The workflow asks for `packages: write`,
   `contents: write` and `id-token: write` itself, so the default read-only setting is fine unless the organisation caps it. Settings,
   Packages: allow public packages.
3. **An npm token.** At npmjs.com: Access Tokens, Generate New Token, Granular access token, Read and write on the `@onenomad` scope, with
   "bypass two-factor authentication" allowed (the workflow cannot type a code) and the shortest expiry you are comfortable with. Add it to
   the repository as a secret named `NPM_TOKEN` (Settings, Secrets and variables, Actions).
4. **After the first image push, make the package public.** The first push creates it private, and an anonymous `docker pull` fails until
   then. On github.com: the organisation, Packages, `basecamp-server`, Package settings, Change visibility, Public.

## Each release

1. **Set the version and write its notes**, on a branch from `development`:
   `node scripts/version.ts <version>`, a `## <version>` section in `CHANGELOG.md` (it becomes the release notes), and
   `node scripts/third-party-licenses.ts` if the dependencies changed. Merge it into `development` by pull request.
   When the release needs something from the person who installs it (a setting to change, a step to run), put it under a heading
   `### Breaking changes` in that section: servers read the notes, warn the owner before the update, and never install such a release
   automatically. A higher major version is treated the same way.
2. **Promote.** Open a pull request from `development` into `main` and merge it when CI is green: `ci.yml` runs the whole test set for a
   pull request into `main`, and `e2e.yml` the core loop on a runner.
3. **Rehearse (optional).** Actions, Release, Run workflow, branch `main`, `dry_run` ticked. It does everything except push and publish,
   and prints the release notes at the end of the last job. The arm64 image builds under emulation and takes 15 to 25 minutes.
4. **Tag and push.** The tag must be `v` plus the version in `package.json`, or the workflow stops at its first step.
   ```sh
   git checkout main && git pull
   git tag -a v<version> -m "Nomad Basecamp <version>"
   git push origin v<version>
   ```
   The workflow pushes the image first, then publishes the packages, then creates the release with `install.sh`, `compose.yml`,
   `camp-admin`, `SHA256SUMS` and `image-digest` attached. `image-digest` is one line, `ghcr.io/onenomad-llc/basecamp-server@sha256:<digest>`,
   the multi-platform image the workflow just pushed, and `SHA256SUMS` lists it with the three install files. `install.sh --version` downloads
   the three files from the tag and the sums and the digest from the release, and stops with exit 20 (`files_checksum`) before changing anything
   if one does not match. It then pulls the image by that digest, so pushing the tag again later cannot change what the release installs
   (`CAMP_IMAGE` in the server's env file holds the `@sha256:` reference). A release made before this (or a private one, which has no image)
   has no `image-digest`: the installer says so with a warning and pulls the image by its tag.

## Verify as a user would

1. On a fresh server (Ubuntu 24.04, 4 GB or more, `curl` installed), first the dry run, then the real thing:
   ```sh
   curl -fsSL https://raw.githubusercontent.com/OneNomad-LLC/basecamp/v<version>/install/install.sh | sudo sh -s -- --version <version> --public-url "https://<server-ip>" --dry-run
   curl -fsSL https://raw.githubusercontent.com/OneNomad-LLC/basecamp/v<version>/install/install.sh | sudo sh -s -- --version <version> --public-url "https://<server-ip>"
   ```
   Open the setup link it prints. Then `camp-admin status` (the new version) and `camp-admin doctor`.
2. On your own machine: `npm install -g @onenomad/cli` (`@onenomad/cli@next` for a pre-release), then `camp --version` and `camp agent-guide`.
3. `docker pull ghcr.io/onenomad-llc/basecamp-server:<version>` from a machine that is not signed in to GitHub.
4. The GitHub release page: the notes and the five attached files. `sha256sum -c SHA256SUMS` in a folder with the four downloads (the three install files and
   `image-digest`) prints four `OK`, and `cat image-digest` names the digest that `docker buildx imagetools inspect ghcr.io/onenomad-llc/basecamp-server:<version>` reports.
5. An existing server: `sudo camp-admin upgrade --version <version> --dry-run`, then without `--dry-run`.

## If something goes wrong

- **The workflow fails before it publishes anything** (the checks, the tests, the tag check): fix it, delete the tag
  (`git push origin :refs/tags/v<version>` and `git tag -d v<version>`), and tag the fixed commit.
- **It fails part way through publishing.** The image is pushed first and the packages only after it, because a version on npm can never
  be published again: so either nothing is on npm yet, or the image is out and some packages are missing. Run the failed jobs again from
  the same tag (Actions, the failed run, Re-run failed jobs). Packages already on npm are skipped, and pushing the image again is harmless.
- **A published version is bad.** Never reuse the number: fix, set the next version and release that. Mark the bad one with
  `npm deprecate @onenomad/<package>@<version> "use <next>"` for each package, and edit the GitHub release. npm allows removing a version
  only within 72 hours and only if nothing depends on it; do not rely on that.
- **The install one-liner returns 404:** the tag does not exist, or the repository is private.
