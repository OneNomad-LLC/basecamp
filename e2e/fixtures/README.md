# Build fixtures

Tiny apps used by the build-planning tests (`apps/server/src/build/plan.test.ts`). Each listens on `PORT` and answers `GET /` and `GET /health`. They are not part of the pnpm workspace.

- `nextjs/`: the smallest Next.js app that builds (App Router, pinned versions, npm lockfile).
- `node-api/`: a plain Node HTTP API with a `package.json` and no dependencies.
- `static-site/`: plain HTML, served by the automatic builder's static server.
- `dockerfile-app/`: has a Dockerfile, so the automatic builder is never used.
- `env-app/` and `env-app-auto/`: print an environment variable while building and serve two at run time, one plain and one secret (the Dockerfile version and the automatic-builder version).
- `pm-npm/`, `pm-pnpm/`, `pm-yarn/`, `pm-bun/`: the same app with one dependency (`ms`) and each package manager's lockfile, no `packageManager` field. The build writes the user agent of the package manager that ran it, and the app answers with it (`apps/server/test/package-managers.test.ts`).
- `broken/`: a Node app whose build step fails on purpose.
- `flags-app/`: a Node app that reads its shared variables and a flag through `@onenomad/flags` (installed from `flags.tgz`, a packed copy the end-to-end test puts in; `e2e/phase-8.test.ts`).
- `insights-app/`: a Node app that answers 200 on `/`, `/items/<n>` and `/products/<n>` (a page with the Speed Insights script tag, written in by the test), 500 on `/boom` and 404 elsewhere (`e2e/phase-9.test.ts`).
- `release-app/`: a Node app that answers its `version.txt` on `/` and 500 on `/work` when the version contains "bad", and logs each request (rolling releases and log drains, `e2e/phase-10.test.ts`).
