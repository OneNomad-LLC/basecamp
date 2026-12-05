# Moving a Next.js app from Vercel

This is for a person with a Next.js app on Vercel who wants it on their own server running Nomad Basecamp. It says what carries over, what does not, and the steps. It is a start: the parts marked UNVERIFIED were read from the code, not run.

Commands are written as `camp ...`. Installing the server is in [the install guide](../agents/INSTALL.md); a person can follow it too, or hand it to an AI agent.

## What works the same

- **Git push deploys.** Connect GitHub once; each push to the production branch of a repository deploys it. A pull request gets a preview that follows its pushes, and so does a long-lived branch (such as `stage`) that has a [branch domain](domains.md): a push to it deploys its preview. A push to any other branch deploys nothing.
- **A preview per pull request, with its URL on the PR.** Opening or pushing to a pull request builds a preview at its own address and posts one comment on the pull request with the address, edited in place on each push. Closing the pull request removes the preview. GitHub also shows a commit status for each deployment.
- **Environment variables per environment.** Production and preview each have their own set (`camp env set KEY --preview`). Secret variables are stored encrypted and hidden from most people. A change applies on the next deploy, as on Vercel.
- **`vercel.json` crons.** The `crons` list (`path` and `schedule`) in `vercel.json` becomes cron jobs when a production deploy goes live, and the server calls the path on the schedule. Like Vercel, the schedule is in UTC and the call is sent with `Authorization: Bearer <CRON_SECRET>`, and the app reads `CRON_SECRET` from its environment. Other `vercel.json` settings are ignored.
- **ISR data and image caches.** The data (`fetch`) cache and the image optimisation cache survive a deploy, so a new version does not start cold. Rendered ISR pages start fresh with each version, as they do on Vercel. The caches are capped at 1 GiB per app.
- **Skew protection.** A browser tab opened on the previous version keeps working after a deploy: the previous version stays running for a window (60 minutes by default, `camp apps set <app> --skew-window <minutes>`, 0 turns it off). While it runs, the app uses one more container.
- **Rollbacks, logs, and domains with automatic certificates.**

## What differs

- **Each server registers its own GitHub App, once.** There is no shared "Nomad Basecamp" app on GitHub that you install. The owner of the server connects GitHub in the dashboard (from New Project) and confirms on GitHub's own page, which creates a GitHub App for that server. The server needs an HTTPS address for this, because GitHub sends its events only to HTTPS. The app is registered public, so it can be installed on an organisation; because anyone on GitHub can install a public app, the server records only an install that an owner or admin finishes from Basecamp (a signed-in session and a single-use link Basecamp issued). An install made any other way on GitHub is ignored and never shown.
- **Edge runtime and middleware run in the Node server.** There is no separate edge network: code you mark `runtime = "edge"` and your middleware run inside your app's own Node.js process, next to everything else. UNVERIFIED: read from how `next start` works, not tried with an edge route.
- **Postgres, Redis and storage are built in, but they are not Vercel's products.** Instead of Vercel Postgres, KV or Blob, create a Postgres database (`camp db create main`), a Redis-compatible Valkey (`camp db create cache --kind redis`) or a bucket (`camp buckets create media`) and attach it to the app: it gets `DATABASE_URL`, `REDIS_URL` or `S3_*` variables on its next deploy. Code that uses Vercel's own SDKs (`@vercel/postgres`, `@vercel/kv`, `@vercel/blob`) needs a standard client instead (`pg`, a Redis client, an S3 client). Moving existing data is a dump and restore you do yourself (UNVERIFIED: not run against real Vercel stores).
- **Image optimisation runs in your app's container.** `next/image` is served by your app, not by a network of image servers, so the first request for each size costs your server some CPU and memory. The result is cached (above).
- **Not included:** Vercel Analytics, Speed Insights, and the edge network (a CDN in front of your app, with servers around the world). Your app is served from one server. Put a CDN in front of the server yourself if you need one.
- **Builds run on your server.** A Next.js build needs about 1 GB of memory, on the same machine as the apps. A server with 4 GB of memory can build and run a small app; two builds at once will be slow.
- **No "output: standalone" caches.** If your own Dockerfile starts the standalone server (`node .next/standalone/server.js`), the data and image caches are not kept across deploys. `next start` is what keeps them.

## The steps

1. **Install Basecamp on a server.** Follow [the install guide](../agents/INSTALL.md). You end with a server address and a sign-in as the owner. Install the `camp` command line and sign in (`camp login`).
2. **Connect GitHub.** In the dashboard choose New Project and Continue with GitHub, and confirm on GitHub. Then install the GitHub App on your account or organisation, on all repositories or the ones you choose.

   To add another account or organisation later: in the dashboard, Settings, GitHub, **Install on another account or organisation**; or `camp github install`; or the `start_github_install` tool of the MCP server. Each gives a GitHub address that works once, for half an hour, for the person who asked: open it in a browser signed in to Basecamp as that person.

   **An app registered before this change is private**, and a private app can be installed only by the account that owns it, so your organisation cannot install it. GitHub does not say through its API whether an app is public, and has no API to change it, so Basecamp cannot detect this and always shows the reminder. The owner of the app makes it public on GitHub: open the app's settings from Settings, GitHub, **App settings on GitHub** (for an organisation-owned app this is under the organisation's Settings, Developer settings, GitHub Apps), choose **Advanced**, and **Make public**. UNVERIFIED: the wording of GitHub's own screens is from memory, not checked against GitHub today.
3. **Import the repository.** In New Project, pick the repository and the production branch, and import it. The first build runs and its address appears when it is live. From the command line: `camp apps import <owner>/<repo> --project <project>`.
4. **Copy the environment variables.** In Vercel, download your production variables to a file (the Vercel command line has `vercel env pull`; the dashboard shows the variables too). Do not paste values into a chat or a command line. Then:

   ```sh
   camp env import .env.production --project <project> --app <app>
   camp env import .env.preview --preview --project <project> --app <app>
   ```

   Add `--secret` to make every variable in a file secret, or set the secret ones one by one from standard input (`printf %s "$VALUE" | camp env set DATABASE_URL --secret ...`). Variables apply on the next deploy, so deploy once more (`camp apps sync --app <app> --project <project> --force`, or push a commit).
5. **Check crons.** If `vercel.json` has `crons`, `camp cron list --project <project> --app <app>` shows them with the source `vercel.json` after a production deploy. Make the route check `Authorization: Bearer $CRON_SECRET`, and deploy once more if you add the first cron job after the app's last deploy, so the app has the secret.
6. **Point DNS.** Add the domain to the app (`camp domains add shop.example.com --project <project> --app <app>`, which needs the owner or a token with the `domains` scope). It answers with a record: an A record from the name to the server's public IPv4 address, set to "DNS only" if your DNS provider can proxy. Lower the TTL of your current record first, add and set up the domain on Basecamp while Vercel still answers, then switch the record. The server verifies the domain on its own within a minute or so and asks for its certificate on the first visits; `camp domains verify shop.example.com ...` checks at once. The [domains guide](domains.md) has the whole move step by step, and also the apex and www pair (`--www apex-to-www`), redirects, branch domains and wildcards.
7. **Add the domain in the dashboard** if you prefer it to the command line: the app's Domains page shows the same record and the same check.
8. **Switch off Vercel** when you are happy: remove the domain there, and the project when you no longer need it.

UNVERIFIED: this guide was written from the code and the platform's own tests, not by moving a real Vercel project. The pieces it relies on were run separately: previews and the pull request comment against a stand-in for GitHub; the caches, skew protection and cron jobs by the phase 5 end-to-end test (`e2e/phase-5.test.ts`) on a Next.js 16 fixture; variables by the phase 2 end-to-end test; domains by the phase 11 end-to-end test (`e2e/phase-11.test.ts`), which verifies domains through a DNS server of its own and uses Caddy's test authority for the certificates, not a real one. Import from a real GitHub account was not run.
