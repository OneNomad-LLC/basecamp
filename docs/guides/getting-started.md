# Getting started

This takes you from an installed server to an app that is live, a preview of it, and a rollback. It is for a person or an AI agent. Each step shows the dashboard, the `camp` command line and the MCP tools where they exist. The parts marked UNVERIFIED were read from the code, not run.

Installing the server is in [the install guide](../agents/INSTALL.md). You start where it ends: the server answers at an address, and the owner has finished the setup link and chosen an email and password.

## 1. Sign in

**Dashboard.** Open the server's address and sign in with the owner's email and password.

**Command line.** Install `camp` (the install guide, section 6.1, has the steps), then:

```sh
camp login https://deploy.example.com
```

It prints a link and a short code and opens a browser. Approve it while signed in to the server. With no browser, or for an agent or CI, sign in with a token that already exists:

```sh
camp login https://deploy.example.com --token-stdin < token-file
camp whoami
```

Make a token on the dashboard's Tokens page (`/account/tokens`), or on the server with `camp-admin token create --name <name>`. A token has scopes; the default three are `deploy`, `logs:read` and `rollback`. Other scopes (`domains`, `secrets:read`, `delete`, `tokens:manage`) are asked for on purpose, and a token made by `camp-admin` never has them. `camp tokens` lists, creates and revokes tokens; see [the command reference](../cli/reference.md#camp-tokens).

**MCP.** An agent product connects to the server's `/mcp` address with a token, or runs `camp mcp` on your machine. Steps for each product are in [the MCP guide](../agents/MCP.md). `whoami` tells the agent who it is.

## 2. Make a project

A project groups apps. Its slug is its short name in addresses and commands, and it cannot change.

- **Dashboard:** **Projects**, **New Project**. The page offers **Import Git Repository**, **Or deploy from your terminal**, and a link **Create an empty project** at the bottom.
- **CLI:** `camp projects create "My site" --slug my-site`
- **MCP:** `create_project`

If you only have one project, every later command finds it. Otherwise give `--project my-site` or set `CAMP_PROJECT`.

## 3. Deploy a first app

There are two ways in. An app is made from either a folder you upload or a GitHub repository, and it keeps that source.

### From a folder

```sh
camp deploy --project my-site --app web --create
```

`--create` makes the app `web` if it is missing, and then the folder you are in is packed, uploaded and built. The command follows the build and prints the live address alone on stdout when it is done. The next time, in the same folder, `camp deploy` is enough: the folder remembers the app (in `.camp/link.json`, which holds ids and the server address, no secrets).

Files that may hold secrets (`.env`, private keys, and the like) are not uploaded. See what would be sent without sending it:

```sh
camp deploy --dry-run
```

Apps are built by detection (Node, Next.js and so on) or from a Dockerfile; the app listens on the `PORT` it is given, 3000 unless you changed it, and must answer 200 on its health check path (`/` by default). Settings are in [projects and apps](projects-and-apps.md#settings).

- **Dashboard:** the **Or deploy from your terminal** card on the New Project page shows the two commands to copy. The dashboard itself cannot upload a folder.
- **MCP:** `create_app`, then `deploy_folder`. `deploy_folder` works only when the MCP server runs on your own machine (`camp mcp`); a remote agent cannot reach your folders, so it creates the app with `create_app` and the person deploys the first folder, or the app comes from GitHub (below).

### From GitHub

Connect GitHub once (the owner, in a browser), then import a repository. The whole flow is in [the GitHub guide](github.md). In short:

```sh
camp github status
camp apps import acme/web --project my-site
```

- **Dashboard:** **New Project**, **Import Git Repository**, pick the repository, check **Configure Project**, and deploy. The page ends on "Congratulations!" when the app is live.
- **MCP:** `github_status`, `list_github_repositories`, `import_github_project` (a new project and an app) or `import_github_app` (an app in an existing project).

## 4. See it

The automatic address of the app is printed by `camp deploy`, shown by `camp apps get web --project my-site`, and in the dashboard on the app's **Overview** under **Production Deployment** with a **Visit** button. To use your own name, see [custom domains](domains.md).

```sh
camp deployments list --project my-site --app web
camp logs web --project my-site
```

`deployments list` shows the status of each deployment; the one marked `live (serving)` is what visitors get. `logs` without `--deployment` shows the running app's output.

## 5. Change something and deploy again

Edit the folder and run `camp deploy` again. The old version keeps serving until the new one starts and passes its health check, then traffic moves. A build that fails changes nothing for visitors. Read why with:

```sh
camp deployments get dep_...
camp logs --deployment dep_...
```

For an app from GitHub, a push to its production branch deploys by itself.

## 6. A preview

A preview is a second copy of the app at an address of its own, with its own variables, and no effect on production.

```sh
camp deploy --preview feature-login --project my-site --app web
camp previews list --project my-site --app web
```

The last line of the output is the preview's address. For an app from GitHub, a pull request gets a preview without any command. See [projects and apps](projects-and-apps.md#previews).

- **Dashboard:** the app's **Previews** tab.
- **MCP:** `deploy_folder` with `preview_branch` (local only), `redeploy` with `preview_branch`, `list_environments`.

## 7. Go back

```sh
camp rollback web --project my-site --dry-run
camp rollback web --project my-site
```

It makes the previous version live again without building. At a terminal it asks you to type `yes`; with no terminal it does not ask. In the dashboard open a deployment and choose **Roll back to this** (or the **Roll back** button on a live one). The MCP tool is `rollback`: call it with `dry_run` first. It needs the `rollback` scope.

## 8. Set variables

An app needs its secrets and settings as environment variables. They are set per environment and apply on the next deploy. [The variables guide](environment-variables.md) has the details; the short form is:

```sh
printf %s "$VALUE" | camp env set API_KEY --secret --project my-site --app web
camp apps sync --app web --project my-site --force
```

(The second line is for an app from GitHub. For an app from a folder, run `camp deploy` again, or `camp deployments redeploy dep_...`.)

## Where next

- [Projects and apps](projects-and-apps.md): settings, deployments, previews, logs, the skew window.
- [Environment variables](environment-variables.md).
- [GitHub](github.md): deploy on push, previews on pull requests.
- [Custom domains](domains.md) and [DNS](dns.md).
- [Moving a Next.js app from Vercel](vercel.md).
- Every command: [the command reference](../cli/reference.md).

UNVERIFIED: this guide was written from the routes, the commands, the MCP tools and the dashboard screens, not by following it on a fresh server. The install guide's sections 6 and 7 ran the sign-in and the folder deploy, preview and rollback with the same commands. The labels of the dashboard screens were read from the source.
