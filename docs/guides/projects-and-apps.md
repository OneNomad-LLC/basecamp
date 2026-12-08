# Projects and apps

A **project** groups apps. An **app** is one thing that runs: it has settings, variables, domains, and a list of deployments. Each app has one **production** environment and one **preview** environment for every branch you deploy. Each time you send new code, the server makes a **deployment**: a build, then a new container, then a switch of traffic.

This guide is for people and AI agents. It shows the dashboard, the `camp` command line and the MCP tools where they exist. First time here? Start with [getting started](getting-started.md). UNVERIFIED marks what was read from the code and not run.

Every command takes `--project <slug>` (or `CAMP_PROJECT`) and, for an app, `--app <slug>`. With one project, or one app in it, they may be left out; a folder you have deployed from remembers its app.

## Projects

```sh
camp projects create "My site" --slug my-site
camp projects list
camp projects update my-site --name "My new site"
camp projects delete my-site --dry-run
```

The slug comes from the name unless you give one, and it never changes. A taken slug exits 11. `delete` removes the project with all its apps, deployments and logs; it cannot be undone, asks you to confirm at a terminal, and needs `--yes` with no terminal and the `delete` scope. Run `--dry-run` first: it lists what would go.

- **Dashboard:** **Projects** lists them; **New Project** makes one; a project's **Settings** renames or deletes it.
- **MCP:** `list_projects`, `create_project`. There is no MCP tool to rename or delete a project (see the gaps at the end).

Who may do what in a project (admin, developer, viewer) is set by its members; the dashboard's **Members** tab and `camp members` manage them.

## Apps

```sh
camp apps create web --port 8080 --project my-site
camp apps list --project my-site
camp apps get web --project my-site
camp apps delete web --dry-run --project my-site
```

`apps create` makes an app that takes uploaded folders and has nothing deployed yet; its first deploy is `camp deploy --app web`, or `camp deploy --app web --create` does both. To make an app from a GitHub repository use `camp apps import owner/name`, see [GitHub](github.md). The slug comes from the name and cannot change. `apps delete` stops the app and removes its deployments and logs, needs the `delete` scope and `--yes` with no terminal.

- **Dashboard:** a project's **Overview** or **Apps** tab lists the apps. **New Project**, or a project's **Add App**, creates one. An app's **Overview** shows the live deployment (**Production Deployment**, with **Visit**) and the **Recent Deployments**.
- **MCP:** `list_apps`, `get_app`, `create_app`, `update_app`. No delete (see the gaps).

### Settings

An app's settings are on its **Settings** tab, and `camp apps set web` (for the app `web`) changes them. Only the settings you give are sent. **A change does not touch the running app: it applies on the next deploy.** The defaults:

| Setting | Flag | Default |
|---|---|---|
| Port the app listens on, given to it as `PORT` | `--port` | 3000 |
| Health check path, must answer 200 | `--health-path` | `/` |
| CPU limit, in cores | `--cpu` | 1 |
| Memory limit, in MB | `--memory` | 512 |
| Builder: `auto` detects the project, `dockerfile` uses its Dockerfile | `--builder` | `auto` |
| Root directory, the folder that holds the app inside what you deploy | `--root-dir` | `.` |
| Install, build and start commands | `--install-command`, `--build-command`, `--start-command` | detected; an empty string goes back to the detected one |
| Memory for building, in MB (apart from the app's own) | `--build-memory` | 1024 |
| A build still running after this many minutes is stopped | `--build-timeout` | 30 |
| Minutes the previous version keeps running (Next.js apps), see below | `--skew-window` | 60 |
| Whether a pull request from a fork gets a preview, see [GitHub](github.md) | `--fork-previews` | off |
| GitHub apps: the branch that deploys to production. Applies at once and deploys nothing | `--production-branch` | `main` when the repository has it |
| GitHub apps: whether a push to the production branch deploys it. Applies at once | `--deploy-on-push` | on |
| GitHub apps: whether other branches get previews, and which. Applies at once | `--previews`, `--preview-branches` | on, every branch |

```sh
camp apps set web --memory 1024 --health-path /health --project my-site
camp apps set web --build-memory 2048 --build-timeout 45 --project my-site
camp apps set web --dry-run --port 8080 --project my-site
```

A build of a small Next.js app peaks a little over 1 GB, so the default build memory (2,048 MB) is enough for a small one and a large one needs more. Builds run on the same server as the apps.

### The skew window

A browser tab opened on the previous version of a Next.js app keeps working after a deploy. The previous version stays running for the **skew window**, 60 minutes by default, and requests that name its deployment go to it. While it runs the app uses one more container. `camp apps set web --skew-window 0` turns it off; the most is 1440 minutes. The details and the caches that survive a deploy are in the install guide, section 7.5, and [Moving a Next.js app from Vercel](vercel.md).

## Deployments

A deployment goes through these statuses: `queued`, `building`, `starting`, `checking`, then `live`. One that does not make it is `failed` or `cancelled`; one that was live and has been replaced is `superseded`. Inside a deployment there are four steps with their own times: `build`, `start_container`, `health_check` and `switch_traffic`. The old version serves until the new one has started and answered its health check, so a failed deployment changes nothing for visitors.

```sh
camp deploy --project my-site --app web
camp deployments list --project my-site --app web
camp deployments list --status failed --project my-site --app web
camp deployments get dep_...
camp deployments cancel dep_...
```

- `deploy` (folders) and a push to GitHub (apps from GitHub) make a deployment. A deployment from GitHub records its commit; `deployments get` shows it.
- `deployments get` on a failed one shows the failing step, a stable `kind`, the reason, the last lines of output, the next action and which deployment is still serving.
- `deployments cancel` stops one that is queued, building or starting. Traffic stays on the current version. One that has ended answers conflict (exit 11).
- `deploy --no-wait` returns at once with the deployment's id. `--timeout 30m` changes how long it waits (15 minutes by default); the deployment is not cancelled when the wait ends.
- **Dashboard:** the app's **Deployments** tab (filter by status), and a deployment's page with its **Deployment** and **Logs** tabs.
- **MCP:** `list_deployments`, `get_deployment`, `cancel_deployment`, `redeploy`, `sync_from_git`, and `deploy_folder` (only when the MCP server runs on your machine).

### Redeploy

A new deploy sends new code. A redeploy builds an earlier deployment's source again with the app's **current** settings and variables, uploading nothing. Use it after changing a setting or a variable, which only take effect on the next deploy:

```sh
camp deployments redeploy dep_...
camp apps sync --app web --project my-site --force
```

`apps sync` is for apps from GitHub: it deploys the newest commit of the production branch (`--force` even if it is already live). The server keeps the source of the live version, the versions you can roll back to, and recent failures; for older ones redeploy answers conflict. In the dashboard it is **Redeploy** on a deployment. MCP: `redeploy`, `sync_from_git`.

### Roll back

```sh
camp rollback web --dry-run --project my-site
camp rollback web --to dep_... --project my-site
```

A rollback makes an earlier version live again **without building**, in about a second, once it passes its health check. It needs the `rollback` scope. Without `--to` it goes to the version that was live before the current one. Only a version that went live and still has its image can be chosen: the last 10 are kept (`deployments list` shows them). If the old version does not start, traffic does not move and the reasons are shown. A preview is deployed again, not rolled back. The old version starts with the variables it was built with (each deployment keeps its own set), so a rollback does not pick up a variable you changed since; if the app's saved settings differ from the ones it runs with, the result says so (`note`). To change a variable for what is live, set it and redeploy. In the dashboard it is **Roll back to this** (or **Roll back** on the live one). MCP: `rollback`, with `dry_run` first.

## Previews

An app has one preview for each branch name you have deployed, at an address of its own. A preview uses the **preview** variables (one set shared by all previews of the app), not production's, and it does not touch production.

```sh
camp deploy --preview feature-login --project my-site --app web
camp previews list --project my-site --app web
camp previews rm feature-login --yes --project my-site --app web
```

- The branch is only a name. The first deploy makes the preview; deploying the same name again updates it at the same address.
- For an app from GitHub, a push to any branch other than production deploys that branch's preview, and so does a pull request. Deleting the branch removes its preview.
- Which branches get previews is a setting: `camp apps set web --preview-branches "*,!dependabot/*"`, or `--previews off`. A branch with a [branch domain](domains.md) always deploys. See [GitHub](github.md#branch-previews).
- At most 20 previews per app, because each is a running container. The 21st exits 11 with the reason `too_many_previews`: remove one first.
- `previews rm` stops it, takes away its address, images, logs and deployments, and cannot be undone; deploying the branch again brings it back at the same address. The preview variables stay.
- **Dashboard:** the app's **Previews** tab, with **Remove** in each row. **MCP:** `list_environments` (the preview's `env_...` id), `remove_preview`.

## Logs

There are two kinds, and they have separate commands.

```sh
camp logs web --deployment dep_...
camp logs --deployment dep_... --follow
camp logs web --follow --since 10m
camp logs web --tail 50
```

- **Build and deploy log**: what the build and the start printed, for one deployment. It works after the deployment failed. Each line carries its time and its source: `build`, or `system` for the platform's own lines, such as why a deployment failed. `--follow` on a deployment ends when it does: exit 0, or exit 7 if it failed.
- **Runtime log**: what the running app prints, for the live version. With nothing running it answers conflict (exit 11). `--follow` goes on until Ctrl-C.
- `--tail` takes 1 to 1000 lines (200 by default); `--since` takes `10m`, `2h` or a timestamp; `--raw` prints the lines only.
- The log is the command's result, so it goes to stdout and can be piped to `grep`.
- The scope is `logs:read`.
- **Dashboard:** a deployment's **Logs** tab, and the app's **Logs** tab (**Runtime Logs**). **MCP:** `get_build_logs` (optionally one `step`) and `get_app_logs`.

To send logs to another service, see [log drains](log-drains.md).

## Networking between apps

Every project has a private network of its own, and every app of the project (production and previews) runs on it and on nothing else, apart from the private networks of the databases it is connected to.

- **Apps of the same project reach each other** by container name and port. The name is the deployment's container, `nd-<deployment id>`, and it changes with each deploy, so an app that must call another one should use that app's public address.
- **Apps of different projects cannot reach each other**, by name or by address, and no app can reach the storage's admin and cluster ports. Deployment Protection and the firewall are enforced by the proxy, so the only way to an app is through them.
- An app still reaches the internet, its own databases, its buckets (through their public address, as the `S3_ENDPOINT` variable says) and the server's API port.
- Each project's network gets a /24 from the range `10.201.0.0/16` (256 projects at most). To use another range, set `CAMP_PROJECT_NETWORK_POOL` (an IPv4 range of /24 or larger) in the install's `.env` before you run the installer again; networks that exist keep their addresses. If the range overlaps something on your network, pick a free private range.
- A server updated from an earlier version moves its running apps to their project networks when the server starts, without restarting them. An app that could not be moved stays as it was and the server's log says why.

## Gaps and notes

- The MCP server has no tool to rename or delete a project, to delete an app, or to follow a log live (it returns the most recent lines). Use the dashboard or `camp` for those.
- `camp` has no command that creates a project and an app from a repository in one step (the dashboard's **Import Git Repository** and the MCP tool `import_github_project` do): make the project with `camp projects create "My site"`, then run `camp apps import acme/web`.

UNVERIFIED: this guide was read from the routes, the commands, the MCP tools and the screens. The folder deploy, a failed deploy, the rollback, previews and the skew window were run by the install guide and the phase 5 end-to-end test (`e2e/phase-5.test.ts`); the names of the dashboard's buttons and tabs were read from the source, not clicked.
