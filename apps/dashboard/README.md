# Dashboard

The web dashboard: a React single-page app built to static files, served by the server process at `/`
(`apps/server/src/http/pages/dashboard.ts`). It is a client of the same API as the CLI: every screen calls it through
`@onenomad/sdk`, signed in with the browser's session cookie.

The look is the approved design: `design/tokens.css` (imported as it is), the fonts in `design/prototype/fonts`, and
the components of `design/prototype/proto.css`, rebuilt in `src/styles.css`.

```sh
pnpm --filter @onenomad/dashboard build        # to dist/, which the server serves (CAMP_DASHBOARD_DIR)
node apps/server/test/dashboard-dev.ts             # a local server with made-up data on :3000 (needs Docker)
pnpm --filter @onenomad/dashboard dev          # a reloading dashboard on :5173, its API proxied to :3000 (CAMP_DEV_API)
```

Screens: sign-in (`/login`), projects (`/`), a project's apps and settings (rename, delete), an app's overview,
deployments, a deployment with its steps, each step's own log, the diagnosis, redeploy and rollback, the running app's
logs, app settings (and delete), and tokens. Phase 2 adds an app's variables (production and preview, `.env` import), domains (DNS record, verify),
previews (one per branch), the repository and Sync of a GitHub app, "Import from GitHub" in a project, and server Settings with the GitHub connection
(its Connect button is a link to the server's own `/github/connect` page). `/settings` must be in the server's `spaPaths` to survive a reload. `/setup` and `/cli-login` stay the server's plain pages. Each screen is
its own chunk, loaded when first opened.
