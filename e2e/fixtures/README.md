# Build fixtures

Tiny apps used by the build-planning tests (`apps/server/src/build/plan.test.ts`). Each listens on `PORT` and answers `GET /` and `GET /health`. They are not part of the pnpm workspace.

- `nextjs/`: the smallest Next.js app that builds (App Router, pinned versions, npm lockfile).
- `node-api/`: a plain Node HTTP API with a `package.json` and no dependencies.
- `static-site/`: plain HTML, served by the automatic builder's static server.
- `dockerfile-app/`: has a Dockerfile, so the automatic builder is never used.
- `broken/`: a Node app whose build step fails on purpose.
