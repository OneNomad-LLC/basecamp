# Environment variables

Environment variables are how an app gets its settings and secrets: a database address, an API key, a flag. This guide covers setting them, which ones an app gets without being asked, shared variables, importing a `.env` file, and when a change reaches the app. It is for people and AI agents. UNVERIFIED marks what was read from the code and not run.

For the first app, see [getting started](getting-started.md). Every command takes `--project <slug> --app <slug>` (or runs in a folder you deployed from). The placeholders below, `$VALUE` and the like, stand for values you provide: never paste a real secret into a chat or a command line.

## The short version

- A variable belongs to one app and one **environment**: `production`, or `preview`. All previews of an app share one set.
- **A change applies on the next deploy.** The running version is not touched.
- A **secret** is stored encrypted and its value is shown only to the owner, project admins and tokens with `secrets:read`.
- A value never goes on a command line. It comes from standard input or a file.

## Set a variable

```sh
printf %s "$VALUE" | camp env set LOG_LEVEL --project my-site --app web
printf %s "$VALUE" | camp env set API_KEY --secret --project my-site --app web
printf %s "$VALUE" | camp env set API_BASE --preview --project my-site --app web
camp env set TLS_KEY --secret --from-file ./key.pem --project my-site --app web
```

`camp env set KEY` creates the variable or replaces the one with that name. One line break at the end of the input is dropped, so `echo` works; `printf %s` is exact. `KEY=value` on the command line is refused (exit 2) because it would land in shell history. Leave out `--secret` to keep what the variable is now; a new one is plain. Add `--dry-run` to check the value and see what would change without saving.

```sh
camp env list --project my-site --app web
camp env list --preview --project my-site --app web
camp env rm OLD_KEY --yes --project my-site --app web
```

`list` shows names, and the value of a plain variable. A secret shows `(secret, hidden)` unless you may read secrets. `rm` cannot be undone; at a terminal it asks you to type the name, with no terminal it needs `--yes`.

- **Dashboard:** the app's **Variables** tab. The **Environment** menu switches between **Production** and **Preview (every preview shares these)**. **Add Variable** opens the form with a **Secret** switch; each row has an edit and a delete (**Delete Variable** shows what will change first).
- **MCP:** `list_env_vars`, `set_env_vars` (several at once, each with `key`, `value` and optional `secret`), `delete_env_var`, each with an `environment` of `production` or `preview`. Anything an agent sets passes through the agent's conversation, so prefer to have the person set real secrets in the dashboard or through the shell.

### Rules for names and values

- A name uses letters, digits and underscores and does not start with a digit; at most 256 characters.
- A value is at most 64 KiB and has no NUL character.
- `PORT` is set by the platform and cannot be set (it is the app's port setting, see [projects and apps](projects-and-apps.md#settings)).
- At most 500 variables per app and environment.

## Import a `.env` file

```sh
camp env import .env.production --project my-site --app web
camp env import .env.preview --preview --project my-site --app web
camp env import .env --secret --dry-run --project my-site --app web
```

Every variable in the file is set in one call: all or none. Variables not in the file are kept. The format is `KEY=value` lines, `#` comments, an `export ` prefix, `"double quoted"` values (with `\n`, `\"` and `\\` escapes, possibly over several lines), `'single quoted'` values (literal), and a trailing ` # comment` after an unquoted value. A name that appears twice keeps its last value. Values are never printed, and a bad line is reported by its number only. With `--secret` every variable in the file is a secret; without it they are plain, or keep what they are now.

- **Dashboard:** **Import .env** on the app's Variables tab. Pasting a whole `.env` into the name field of **Add Variable** fills the paste box. The **New Project** configure page has an **Environment Variables** section too, so the first build already has them.
- **From GitHub:** `camp apps import acme/web --env-file .env.production --secret` sets the file's variables for production and preview before the first build.
- **MCP:** `set_env_vars` with a list.

An uploaded folder never carries your `.env` files: `camp deploy` leaves out `.env` and `.env.*` unless you pass `--include-secrets`. Set variables with the commands above, not by shipping the file.

## Preview variables for one branch

A preview variable can be for one git branch, as in Vercel. The preview of that branch gets the variable; every other preview gets the general preview variable of the same name, if there is one.

```sh
printf %s "$VALUE" | camp env set API_BASE --preview --branch feature/x --project my-site --app web
camp env list --preview --project my-site --app web      # a BRANCH column appears when any variable has one
camp env rm API_BASE --preview --branch feature/x --yes --project my-site --app web
```

- A preview of branch `X` builds with the general preview variables plus those for `X`. For the same name, the one for `X` wins.
- Production ignores branch variables, and a build that is not tied to a branch (for example an upload with no branch) uses only the general ones. Only a preview variable can name a branch; one for production is refused.
- A name can exist once per branch, and once with no branch. `camp env set`, `rm` and `import` take `--branch` (with `--preview`); without it they work on the general variable, as before.
- **Dashboard:** with **Preview** chosen, **Add Variable** has an optional **Branch** field, and a variable for a branch shows a branch badge in the list. **MCP:** `set_env_vars`, `list_env_vars` and `delete_env_var` take `branch`; over the API a variable carries `branch` (null for a general one), and `DELETE .../env/preview/{key}?branch=feature/x` removes one.
- Like any change, it applies from the next build of that branch's preview. Shared (account-level) variables have no branch.

## When a change applies

Setting, changing or removing a variable does not touch what is running. A deployment reads the variables once when its build starts and keeps that set, so:

- a **new deploy** (a `camp deploy`, a push, a pull request update) uses the variables as they are then;
- a **redeploy** of an earlier deployment uses them as they are now, without uploading anything: `camp deployments redeploy dep_...` (an app from GitHub: `camp apps sync --force`);
- a **rollback** starts the old version with the set it had, so it does not pick up changes since.

The dashboard's Variables page says this and shows the command to run. A redeploy changes the running app by building it again; it takes as long as a build.

Variables are available both while the app **builds** and while it **runs**, with one exception: what the platform attaches for data and flags (below) is given to the running app only.

## What an app gets without being asked

| Variable | When | Notes |
|---|---|---|
| `PORT` | always | the app's port setting, 3000 by default |
| `CRON_SECRET` | production, once the app has a cron job | the secret a cron call carries as `Authorization: Bearer ...`. A variable of that name you set yourself wins. See [Moving from Vercel](vercel.md) for how `vercel.json` crons become cron jobs |
| `DATABASE_URL`, `REDIS_URL`, `S3_*` | when a database or bucket is attached | the connection details, runtime only, for production and for previews as chosen when attaching. Your own variable of the same name wins |
| `CAMP_FLAGS_URL`, `CAMP_FLAGS_TOKEN` | when the server's flags are on | where to read feature flags and the app's read-only token for this environment, runtime only; see [feature flags](flags.md) |
| `NEXT_DEPLOYMENT_ID` | Next.js apps | the deployment's id, used for the [skew window](projects-and-apps.md#the-skew-window) |

These do not appear in `camp env list`, except what you set yourself. Databases and buckets have their own guides when written; until then the [command reference](../cli/reference.md#camp-db) covers `camp db` and `camp buckets`.

## Shared variables

A shared variable is set once for the account and given to every app of the projects you link it to. Only the **owner** manages them (a token needs the `deploy` scope and no project list).

```sh
printf %s "$VALUE" | camp env set SENTRY_DSN --shared --projects my-site,docs --environments production,preview
camp env list --shared
camp env rm SENTRY_DSN --shared --yes
```

- `--projects` is a comma-separated list of project slugs, and it **replaces** the current links. `--environments` is `production`, `preview` or both (default `production`).
- An app gets the variable at its **next deploy**. An app's own variable of the same name wins, and so do what is attached to it (`CRON_SECRET`, a database's variables). A shared variable is applied last.
- A shared secret's value is never shown again, to anyone.
- `--app`, `--project` and `--preview` do not apply to `--shared`.
- **Dashboard:** the sidebar's **Environment Variables** page (`/variables`) lists every variable of every app, filtered by environment and type, and has **Add Shared Variable**. **MCP:** `list_shared_env_vars`, `set_shared_env_vars`, `delete_shared_env_var`.

## Who may do what

| | Viewer | Developer | Project admin, owner |
|---|---|---|---|
| list names and plain values | no | yes | yes |
| set a plain variable, add or replace a secret | no | yes | yes |
| read or delete an existing secret | no | no | yes |
| shared variables | no | no | owner only |

A token needs the `deploy` scope to set or remove variables; `secrets:read` lets it read and delete secrets as an admin would. An agent on a default token (deploy, logs and rollback) can list names, set variables and replace a secret, without ever seeing a secret's value: replacing writes a new value and the old one is never shown.

## Gaps and notes

- A preview does not copy production's variables: set what previews need with `--preview`. Previews of an app share one set, so a pull request cannot have its own values.
- A secret in a preview is used to build code from the pull request. A preview from a fork is off for that reason; see [GitHub](github.md#pull-request-previews).
- `camp env` cannot copy production's variables to preview in one step; import a file for each.

UNVERIFIED: read from the routes, the commands, the MCP tools and the code that gathers a deployment's variables (`apps/server/src/projects/env-vars.ts`). The phase 2 end-to-end test ran setting and importing; shared variables, the precedence and the build-versus-runtime split were not run.
