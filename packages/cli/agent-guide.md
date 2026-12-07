# Nomad Basecamp: a short guide for AI agents

Nomad Basecamp is a deploy platform that runs on one Linux server. It builds an app in a container, serves it at its own address, gives each branch a preview, and rolls back in seconds. It also runs Postgres, Redis, buckets and cron jobs for the app. `camp` is its command line. The dashboard and the MCP server use the same API, so you can do what a person can, within your token.

## Sign in

You need a server URL and an access token. A person makes the token (dashboard, Tokens page) or, on the server, root runs `camp-admin token create`. Never print it or put it on a command line.

```sh
export CAMP_SERVER=https://basecamp.example.com
export CAMP_TOKEN=...
camp whoami --json
```

`camp whoami` shows the user and the token's scopes. `camp login "$CAMP_SERVER" --token-stdin < token-file` saves a login instead, so later commands need no variables. A person at a terminal can run `camp login <server-url>` to sign in with a browser. The order is: flag, then environment variable, then the saved login.

## The core loop

```sh
camp deploy --app web --create
camp deployments get <deployment-id> --json
camp logs --deployment <deployment-id>
camp deploy --app web
camp rollback web --yes
```

1. `camp deploy` packs the current folder, uploads it, builds it, and waits until it is live or has failed. Add `--no-wait` to return at once. Files that may hold secrets (`.env`) are left out unless a person adds `--include-secrets`.
2. When a deploy fails, read the diagnosis before you change anything. `deployments get` shows the failing step, a stable `kind`, the reason, the last log lines, the next action and often one command that fixes it.
3. Fix the cause, then deploy again. A new deploy replaces the live version only when it is healthy; the old one keeps serving until then.
4. `camp rollback` makes the previous version live again without a rebuild.
5. `camp deployments list` shows the history. `camp logs web --follow` reads the running app.

## Output, exit codes, dry runs

- Add `--json` for one JSON document on stdout. Progress and hints go to stderr. Errors are `{"error":{"code","message","hint",...}}`. Streaming commands print one JSON object per line.
- Exit codes: 0 success, 2 usage, 3 not signed in, 4 refused (scope or role), 5 not found, 6 validation, 7 the operation failed (a build, deploy or rollback), 8 server unreachable, 9 rate limited, 10 timed out (the work may still be running: look before you repeat it), 11 conflict.
- A command that changes something accepts `--dry-run`: it prints what would happen and changes nothing. Use it before anything you cannot undo.
- Commands never prompt when there is no terminal. Run `camp <command> --help` for flags, examples and the exit codes of that command.

## Scopes

A token has scopes. The default three are `deploy`, `logs:read` and `rollback`. These need their own scope, which only the owner can give: `domains`, `secrets:read`, `audit:read`, `delete` and `tokens:manage`. A call outside your scopes fails with the code `missing_scope`, exit 4, and the error names the scope. Do not look for a way around it: tell the person which scope you need and why, and ask for a new token. Run `camp whoami` to see what you have.

## Previews

```sh
camp deploy --preview my-branch
camp previews list
camp previews rm my-branch
```

A preview is an environment of its own, with its own address and its own variables, and it leaves production alone.

## Variables and secrets

A value comes in on standard input or from a file, never as an argument:

```sh
printf %s "$VALUE" | camp env set API_KEY --secret
camp env list
```

Values of secrets are hidden from you unless your token has `secrets:read`. A change applies on the next deploy.

## Databases, buckets, cron

- Postgres or Redis: `camp db create main`, then `camp db attach main --app web` puts `DATABASE_URL` in the app on its next deploy.
- File storage: `camp buckets create uploads`, then `camp buckets attach uploads --app web`.
- Cron: `camp cron add "*/15 * * * *" /api/cron/cleanup --app web` calls that path of the live app on a schedule.

## MCP

Your client can use the same platform as tools. Locally, run `camp mcp` as a stdio server (it uses the saved login, or `CAMP_SERVER` and `CAMP_TOKEN`). Remotely, point the client at `<server>/mcp` with the token as a bearer token. Start with the `whoami` tool.

## Where the full guides are

- `camp --help` and `camp <command> --help`: every flag, with examples.
- `docs/cli/reference.md`: all commands in one file.
- `docs/agents/INSTALL.md`: install the server on a fresh Linux machine.
- `docs/agents/MCP.md`: connect Claude Code, Claude Desktop, Cursor, VS Code or Codex.
- `docs/guides/vercel.md`: move a Next.js app from Vercel.
- `camp agent-guide --json` prints this guide as `{"guide": "..."}`.
