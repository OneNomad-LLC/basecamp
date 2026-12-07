# GitHub

Connect a server to GitHub once, and an app made from a repository deploys by itself: a push to its production branch deploys production, and a pull request gets a preview with its address on the pull request. This guide is for people and AI agents. It covers connecting, installing on an account or organisation, importing a repository, what each push and pull request does, and what GitHub shows. UNVERIFIED marks what was read from the code and not run against GitHub itself.

For a folder you upload instead, see [getting started](getting-started.md). For moving from Vercel, see [that guide](vercel.md).

## How it works

**Each server registers its own GitHub App.** There is no shared "Nomad Basecamp" app that you install. The owner of the server connects GitHub in a browser and confirms on GitHub's own page, which creates a GitHub App named `Nomad Basecamp (<host>)` for this server only, through GitHub's manifest flow. GitHub then sends the owner back to install it on an account or organisation, on all repositories or chosen ones. GitHub sends its events (pushes, pull requests, installs) to the server at `/v1/github/webhook`; the server checks each delivery's signature before it does anything.

**The server needs a public HTTPS address** for this, because GitHub sends its events only to HTTPS. On a server installed by IP address with plain HTTP, `camp github status` says `needsHttps` and nothing can be connected yet: see the install guide, sections 3.1 and 3.2.

## 1. Connect (once, the owner, in a browser)

- **Dashboard:** **New Project**, **Import Git Repository**, **Continue with GitHub**; or the **Settings** page, **GitHub** card. GitHub asks you to confirm creating the app, then to choose the repositories it may see.
- **CLI and MCP:** there is no command that connects, because it needs a signed-in browser and GitHub's own page. An agent hands the person the address `<server>/github/connect` and waits. `camp github status` (MCP: `github_status`) shows whether it is done.

```sh
camp github status
```

It shows whether GitHub is connected, the app's name and the accounts it is installed on. It never shows a key or secret. Any signed-in person or token can read it.

## 2. Install on an account or organisation

The first install is part of connecting. To add another account or organisation later:

- **Dashboard:** **Settings**, **GitHub**, **Install on another account or organisation**.
- **CLI:** `camp github install` prints GitHub's install address and opens a browser; `--no-browser` prints it only.
- **MCP:** `start_github_install` returns the address as `installUrl`.

```sh
camp github install --no-browser
```

The address works once, for half an hour, for the person who asked: open it in a browser **signed in to Basecamp as that same person**, choose the account and the repositories on GitHub. Only an install finished that way is recorded, so one made any other way on GitHub is ignored and never shown. This needs the owner or a project admin and, for a token, the `deploy` scope.

An **organisation** can install the app only when the app is **public** on GitHub. New servers register it public. A server connected before that change has a private app, which only the account that owns it can install, and GitHub's API cannot say which it is, so the dashboard always shows the reminder: the owner of the app opens its settings (**App settings on GitHub**), chooses **Advanced**, and **Make public**. UNVERIFIED: the wording of GitHub's own screens is from memory.

If the app is removed from an account on GitHub, apps that deploy from that account are refused with the reason `github_access_removed` (or `github_access_lost` when only one repository's access went) until the person installs it again.

## 3. Import a repository

```sh
camp github repos --search shop
camp apps import acme/web --project my-site
camp apps import acme/monorepo --app admin --root apps/admin --branch release --project my-site
camp apps import acme/web --env-file .env.production --secret --project my-site
```

`github repos` lists the repositories the server's app can see, newest push first (`--account` keeps one account's, `--all` follows every page). `apps import` creates the app, sets its production branch (`main` when the repository has one, else its default branch, unless `--branch`), deploys the latest commit and follows the build like `camp deploy`; `--no-wait` returns at once. `--root` is the folder to build in a monorepo. `--env-file` sets variables for production and preview before the first build, so the first build already has them (see [environment variables](environment-variables.md)). Add `--dry-run` to see what would be created. A repository the app cannot see exits 5. It needs a project admin or the owner, and the `deploy` scope.

- **Dashboard:** **New Project** (or a project's **Add App**), **Import Git Repository**. Pick the repository, then **Configure Project**: the production branch (`main` is picked when there is one), the **Framework Preset** (detected, you can change it), the **Root Directory** (the page offers the folders of a monorepo), **Build and Output Settings** (automatic, or override a command), the port and **Environment Variables**. Deploy, and the page ends on "Congratulations!" when the app is live. Missing a repository? The page links to GitHub's page that adds repositories to the app.
- **MCP:** `list_github_repositories`, `list_github_branches`, `inspect_github_repository` (framework, monorepo folders, Dockerfile, commands, port), then `import_github_app` for an app in an existing project, or `import_github_project` for a new project and its app. `camp` has no one-step command for the project and the app: make the project first (`camp projects create "My site"`).

## What each event does

| What happens on GitHub | What Basecamp does |
|---|---|
| A push to the app's production branch | Deploys that commit to production. Skipped when that commit is already live or already building, or when the app's **Deploy on push** is off |
| A push to any other branch | Deploys that branch's preview (made on the first push), when the app's [preview branches](#branch-previews) take the branch. Otherwise nothing |
| A push to a branch that has a [branch domain](domains.md) | Deploys that branch's preview, whatever the preview settings say; the domain serves it |
| A pull request opened, reopened, or pushed to | Makes the branch's preview if it is not there and deploys the pull request's head commit to it. A branch the preview settings leave out gets no preview, and the comment says why |
| A pull request closed (merged or not) | Removes the preview and says so on the pull request |
| A branch deleted | Removes that branch's preview. Production is never removed |
| The app uninstalled from an account | Marks that installation removed |

A commit is built once per environment, even when a push and a pull request both bring it. A preview counts toward the limit of 20 per app (see [projects and apps](projects-and-apps.md#previews)). Everything is done as the server's owner, and the audit log names the person who pushed, from GitHub's own record. A deploy refused for a reason (the limit, a failed access check) is logged and, for a pull request, said in the comment.

To deploy the newest commit of the production branch by hand, or deploy it again:

```sh
camp apps sync --app web --project my-site
camp apps sync --app web --force --project my-site
```

When that commit is already live it exits 11 (reason `already_live`) and changes nothing; `--force` deploys it again. An app made from an uploaded folder exits 11 with `not_github_source`. In the dashboard it is **Sync** on the app's **Overview**; MCP: `sync_from_git`.

## Branch previews

The production branch deploys to production, and every other branch is a preview. A push to a branch makes its preview and deploys to it, at the same address each time. Previews are on by default, for every branch.

```sh
camp apps set web --preview-branches "*,!dependabot/*" --project my-site
camp apps set web --previews off --project my-site
camp apps set web --production-branch release --project my-site
```

- `--preview-branches` takes patterns, comma-separated. `*` matches anything, including `/`. A pattern that starts with `!` leaves branches out. Empty (`""`) means every branch.
- `--previews off` stops branch and pull request previews. A branch with a [branch domain](domains.md) still deploys.
- `--production-branch` changes which branch deploys to production. It deploys nothing by itself: the next push to it, or `camp apps sync`, does. The old production branch is a preview branch from then on.
- `--deploy-on-push off` stops pushes to the production branch from deploying it. Deploy it yourself with `camp apps sync` (the dashboard's **Sync**). Previews keep their own switch, `--previews`.
- These apply at once. Only the owner or a project admin can change them.
- **Dashboard:** the app's **Settings**, **Production Branch** (with the **Deploy on push** switch) and **Preview Deployments**. **MCP:** `update_app` (`production_branch`, `deploy_on_push`, `preview_branches`); `get_app` shows them.

## Pull request previews

Opening a pull request builds a preview at an address of its own, with the app's **preview variables**, and the address is posted on the pull request in **one comment per app**. The comment is edited in place on each push, never added again; if someone deletes it, the next update makes it again. It shows:

```text
Nomad Basecamp preview
Status: Live
Preview: https://web-my-site-feature-login.example.com
Commit: `a1b2c3d` `Fix the login redirect`
```

The status reads `Waiting to build`, `Building`, `Starting`, `Live`, `Failed` with the reason, `Cancelled`, `Removed` (the pull request closed) or `Not deployed` with why. The preview is removed when the pull request is closed, and deploying it again brings it back at the same address.

**Fork previews are off by default.** A preview builds the pull request's code with the app's preview variables, which can hold secrets, so the author of a pull request from a fork, who may be anyone, could read them by changing the build. A pull request from a fork then does nothing. A project admin can turn it on, and should decide knowing that:

```sh
camp apps set web --fork-previews off --project my-site
camp apps set web --fork-previews on --project my-site
```

It applies at once. A fork's preview is named with its owner in front, so it never meets a real branch.

## What GitHub shows

Each deployment of a commit reports a **commit status** on that commit, with the name `Nomad Basecamp/production` or `Nomad Basecamp/preview`:

| State on GitHub | Meaning |
|---|---|
| pending | `Waiting to build`, `Building`, or `Starting the new version` |
| success | `Live`, with the address as the status link |
| failure | the failure's kind and reason |
| error | `Cancelled`, or `A newer deployment was already live` |

If GitHub refuses a report, the deployment is not affected. Nothing is reported for an uploaded folder.

## Trust

Whoever can push to a connected repository's production branch is running code on this server with the app's **production** variables, and, with fork previews on, whoever can open a pull request does so with the **preview** variables. The platform trusts whoever can deploy. Keep secrets that only production needs out of the preview variables, and protect the production branch on GitHub.

## Disconnecting

Only the owner can: **Settings**, **GitHub**, **Disconnect**. It removes the connection and its installations from this server. The GitHub App itself stays on GitHub until it is deleted there; the answer links to its settings page. Apps already made from repositories stay, but no longer deploy on a push. There is no CLI command or MCP tool for it.

## Problems

| You see | Likely cause |
|---|---|
| `camp github status` says `needsHttps` | the server has no public HTTPS address yet |
| `camp github repos` exits 5 | GitHub is not connected, or you are not a project admin or the owner |
| a repository is missing from the list | the app is not installed on it: install on the account, or add the repository on GitHub |
| a push does nothing | the push was to the production branch and the app's Deploy on push is off; or to another branch that the app's preview branches leave out (or previews are off) and that has no branch domain; or the commit is already live or building; or the delivery failed (the app's Advanced tab on GitHub lists recent deliveries; UNVERIFIED wording) |
| `github_access_removed`, exit 11 | the app was uninstalled from the owner of the repository: install it again |
| `github_error`, exit 7 | GitHub did not answer: try again in a moment |
| a pull request from a fork has no preview | fork previews are off |

UNVERIFIED: none of this was run against GitHub itself. It was read from the code and checked against the repository's fake of GitHub (`apps/server/test/github-deploy.e2e.test.ts`: the manifest flow, the installation, import, pushes, pull requests, statuses, the comment and the refusal of forks). The first real connection is still to do.
