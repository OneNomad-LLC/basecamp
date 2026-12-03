# Dashboard

The web dashboard: a React single-page app built to static files, served by the server process at `/`
(`apps/server/src/http/pages/dashboard.ts`). It is a client of the same API as the CLI: every screen calls it through
`@nomad-deploy/sdk`, signed in with the browser's session cookie.

The look is the approved design: `design/tokens.css` (imported as it is), the fonts in `design/prototype/fonts`, and
the components of `design/prototype/proto.css`, rebuilt in `src/styles.css`.

```sh
pnpm --filter @nomad-deploy/dashboard build        # to dist/, which the server serves (ND_DASHBOARD_DIR)
node apps/server/test/dashboard-dev.ts             # a local server with made-up data on :3000 (needs Docker)
pnpm --filter @nomad-deploy/dashboard dev          # a reloading dashboard on :5173, its API proxied to :3000 (ND_DEV_API)
```

Screens: sign-in (`/login`), projects (`/`), a project's apps and settings (rename, delete), an app's overview,
deployments, a deployment with its steps, each step's own log, the diagnosis, redeploy and rollback, the running app's
logs, app settings (and delete), and tokens. `/setup` and `/cli-login` stay the server's plain pages. Each screen is
its own chunk, loaded when first opened.
