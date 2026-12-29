# API reference

<!-- Generated from the route registry by `pnpm --filter @onenomad/schema reference`. Do not edit by hand: a test fails when this file is out of date. -->

Every route of the API (223 in all), grouped by area. The same facts, as an OpenAPI 3.1 document stamped with the server's version, are at `GET /v1/openapi.json` on every server, with no sign-in.

## Using the API

- Examples use `$SERVER_URL` (the server's address, for example `https://basecamp.example.com`) and `$TOKEN` (an API token made in the dashboard or with `camp tokens create`). A token goes in the `Authorization: Bearer` header. A browser session (the `__Host-camp_session` cookie; `camp_session` on a server without https) works on the routes that allow a session.
- A token needs the scope a route names, and may be limited to some projects. A person's role on a project decides what a token of theirs can do: a token never exceeds its person.
- Every error is a JSON object with `code`, `message`, `hint`, `status` and sometimes `detail`. The codes under each route are the ones it can return.
- Every route that changes something takes `?dryRun=true`. Lists take `limit` and `cursor`; pass the answer's `nextCursor` as `cursor` for the next page.
- Anything a client does not know in an enumerated field of an answer (a status, a kind) must be shown as it is, never fail.

## Contents

- [Server health and the API document](#server-health-and-the-api-document) (2)
- [Sign-in and sessions](#sign-in-and-sessions) (9)
- [Tokens](#tokens) (4)
- [Projects](#projects) (6)
- [Apps](#apps) (10)
- [Uploads](#uploads) (1)
- [Deployments](#deployments) (6)
- [Environment variables](#environment-variables) (8)
- [GitHub](#github) (7)
- [Domains](#domains) (8)
- [Environments](#environments) (2)
- [Audit](#audit) (1)
- [Cron jobs](#cron-jobs) (8)
- [Feature flags](#feature-flags) (11)
- [Databases (project level)](#databases-project-level) (10)
- [Buckets (project level)](#buckets-project-level) (11)
- [Databases and buckets (account level)](#databases-and-buckets-account-level) (20)
- [Backups](#backups) (7)
- [Server](#server) (5)
- [Notifications](#notifications) (18)
- [Invites](#invites) (5)
- [Members](#members) (3)
- [Users](#users) (3)
- [Your account](#your-account) (7)
- [Usage](#usage) (3)
- [Metrics](#metrics) (3)
- [Insights](#insights) (3)
- [Analytics](#analytics) (3)
- [Drains](#drains) (5)
- [DNS](#dns) (16)
- [Protection](#protection) (2)
- [Firewall](#firewall) (9)
- [Rollouts](#rollouts) (7)

## Server health and the API document

#### `GET /v1/health`

Is the server up, and are its parts working. Always 200 while the API answers; read `status`.

Operation id: `healthGet`.

Access: No sign-in needed.

Answer (status 200):

- `status` (string, required): One of the known values (ok, degraded). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `version` (string, required)
- `checks` (object, required): For example database, docker, proxy.

Errors, each with the HTTP status it comes with:

`internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/health"
````

CLI: `camp version`. MCP: none.

#### `GET /v1/openapi.json`

This API as an OpenAPI 3.1 document, stamped with the server's version. Each operation also says the role it needs, its `camp` command and its MCP tools.

Operation id: `openapiGet`.

Access: No sign-in needed.

Answer (status 200):

- object

Errors, each with the HTTP status it comes with:

`internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/openapi.json"
````

CLI: none. MCP: none.

## Sign-in and sessions

#### `POST /v1/auth/setup`

Create the owner account from the one-time setup link. Signs the new owner in.

Operation id: `authSetup`.

Access: No sign-in needed.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `setupToken` (string, required): The token in the setup link.
- `email` (string (email), required)
- `password` (string, required)
- `organisationName` (string): What to call the organisation. Blank or left out means "My organisation".

Answer (status 201):

- `user` (object, required)
  - `user.id` (string, required)
  - `user.organisationId` (string, required)
  - `user.email` (string (email), required)
  - `user.isOwner` (boolean, required)
  - `user.twoFactorEnabled` (boolean, required)
  - `user.createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`setup_link_invalid` (410), `forbidden` (403), `validation_failed` (400), `conflict` (409), `rate_limited` (429), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/auth/setup" \
  -H "Content-Type: application/json" \
  -d '{"setupToken":"<setupToken>","email":"<email>","password":"<password>"}'
````

CLI: none. MCP: none.

#### `POST /v1/auth/sign-in`

Sign in with email and password. Sets the session cookie. When the account has two-factor sign-in on and the password is right, no session is made: the answer is `two_factor_required` with a `challenge` in its detail, to send with the code to `authSignInTwoFactor`.

Operation id: `authSignIn`.

Access: No sign-in needed.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `email` (string (email), required)
- `password` (string, required)

Answer (status 200):

- `user` (object, required)
  - `user.id` (string, required)
  - `user.organisationId` (string, required)
  - `user.email` (string (email), required)
  - `user.isOwner` (boolean, required)
  - `user.twoFactorEnabled` (boolean, required)
  - `user.createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`invalid_credentials` (401), `two_factor_required` (401), `forbidden` (403), `validation_failed` (400), `rate_limited` (429), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/auth/sign-in" \
  -H "Content-Type: application/json" \
  -d '{"email":"<email>","password":"<password>"}'
````

CLI: none. MCP: none.

#### `POST /v1/auth/sign-in/two-factor`

The second step of a sign-in that answered `two_factor_required`: the challenge from that answer and a code (from the authenticator app, or a recovery code, which works once). Sets the session cookie. A challenge lasts 5 minutes and allows 5 wrong codes; 10 wrong codes in a row lock the account's two-factor sign-in for 15 minutes. If the challenge has expired the answer is `two_factor_required` without a challenge: enter the password again.

Operation id: `authSignInTwoFactor`.

Access: No sign-in needed.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `challenge` (string, required)
- `code` (string, required): The 6-digit code from the authenticator app, or a recovery code.

Answer (status 200):

- `user` (object, required)
  - `user.id` (string, required)
  - `user.organisationId` (string, required)
  - `user.email` (string (email), required)
  - `user.isOwner` (boolean, required)
  - `user.twoFactorEnabled` (boolean, required)
  - `user.createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`two_factor_required` (401), `two_factor_invalid` (401), `two_factor_locked` (429), `forbidden` (403), `validation_failed` (400), `rate_limited` (429), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/auth/sign-in/two-factor" \
  -H "Content-Type: application/json" \
  -d '{"challenge":"<challenge>","code":"<code>"}'
````

CLI: none. MCP: none.

#### `POST /v1/auth/sign-out`

End the current session.

Operation id: `authSignOut`.

Access: A signed-in person only; tokens are refused. Role: no project role is needed (or the handler decides what you may see).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Answer (status 200):

- `signedOut` (true, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/auth/sign-out" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: none. MCP: none.

#### `GET /v1/auth/me`

The signed-in user. With a token, the user the token acts for, and the token's scopes.

Operation id: `authMe`.

Access: A session or any valid token. Role: no project role is needed (or the handler decides what you may see).

Answer (status 200):

- `user` (object, required)
  - `user.id` (string, required)
  - `user.organisationId` (string, required)
  - `user.email` (string (email), required)
  - `user.isOwner` (boolean, required)
  - `user.twoFactorEnabled` (boolean, required)
  - `user.createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `organisation` (object, required)
  - `organisation.id` (string, required)
  - `organisation.name` (string, required)
- `token` (object or null, required)
  - `token.id` (string, required)
  - `token.scopes` (array of string, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/auth/me" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp whoami`. MCP: `whoami`.

#### `POST /v1/auth/cli-login`

Start a CLI login. Returns a code for the person to approve and a secret to poll with.

Operation id: `cliLoginStart`.

Access: No sign-in needed.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `clientName` (string): Shown on the approval page, for example the machine name. Default: `"cli"`.

Answer (status 201):

- `deviceCode` (string, required): Secret. Only the polling client holds it.
- `userCode` (string, required): Short code the person sees and confirms.
- `verificationUrl` (string, required): Page where a signed-in person approves. Includes the code.
- `expiresInSeconds` (integer, required)
- `intervalSeconds` (integer, required): Minimum gap between polls.

Errors, each with the HTTP status it comes with:

`forbidden` (403), `validation_failed` (400), `rate_limited` (429), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/auth/cli-login" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: `camp login`. MCP: none.

#### `GET /v1/auth/cli-login/pending`

What a pending CLI login says about itself, so the person approving can check it. clientName is whatever the program sent when it started: show it as that, not as verified.

Operation id: `cliLoginLookup`.

Access: A signed-in person only; tokens are refused. Role: no project role is needed (or the handler decides what you may see).

Query:

- `code` (string, required): The code the CLI printed, for example BCDF-GHJK.

Answer (status 200):

- `clientName` (string, required): What the program calls itself. Unverified.
- `requestedFrom` (string, required): The network address the login was started from, as the server saw it.
- `requestedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `expiresAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `not_found` (404), `validation_failed` (400), `rate_limited` (429), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/auth/cli-login/pending?code=%3Ccode%3E" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: none. MCP: none.

#### `POST /v1/auth/cli-login/approve`

Approve or deny a pending CLI login. On approval the CLI receives a token with the chosen scopes.

Operation id: `cliLoginApprove`.

Access: A signed-in person only; tokens are refused. Role: no project role is needed (or the handler decides what you may see).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `userCode` (string, required)
- `scopes` (array of "deploy" | "logs:read" | "rollback" | "delete" | "domains" | "secrets:read" | "tokens:manage" | "audit:read"): Default: `["deploy","logs:read","rollback"]`.
- `deny` (boolean): Default: `false`.

Answer (status 200):

- `status` (string, required): One of the known values (approved, denied). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `not_found` (404), `validation_failed` (400), `rate_limited` (429), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/auth/cli-login/approve" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"userCode":"<userCode>"}'
````

CLI: none. MCP: none.

#### `POST /v1/auth/cli-login/poll`

Poll for the result of a CLI login. The token is returned once, on the first poll after approval.

Operation id: `cliLoginPoll`.

Access: No sign-in needed.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `deviceCode` (string, required)

Answer (status 200):

- `status` ("pending", required)

Errors, each with the HTTP status it comes with:

`forbidden` (403), `validation_failed` (400), `rate_limited` (429), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/auth/cli-login/poll" \
  -H "Content-Type: application/json" \
  -d '{"deviceCode":"<deviceCode>"}'
````

CLI: `camp login`. MCP: none.

## Tokens

#### `POST /v1/tokens`

Create a token. The secret is in the response and never shown again. A token needs the scope `tokens:manage`, and can only create a token whose scopes, projects and expiry are within its own.

Operation id: `tokensCreate`.

Access: A session, or a token with the `tokens:manage` scope. Role: no project role is needed (or the handler decides what you may see).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `name` (string, required)
- `scopes` (array of "deploy" | "logs:read" | "rollback" | "delete" | "domains" | "secrets:read" | "tokens:manage" | "audit:read"): Default: `["deploy","logs:read","rollback"]`.
- `projectIds` (array of string or null): Default: `null`.
- `expiresAt` (string (date-time) or null): Default: `null`.

Answer (status 201):

- `id` (string, required)
- `organisationId` (string, required)
- `userId` (string, required)
- `name` (string, required)
- `scopes` (array of string, required)
- `projectIds` (array of string or null, required)
- `createdFrom` (string, required): One of the known values (api, server). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `lastUsedAt` (string (date-time) or null, required)
- `expiresAt` (string (date-time) or null, required)
- `revokedAt` (string (date-time) or null, required)
- `secret` (string, required): The token itself, shown once. Send it as `Authorization: Bearer <secret>`.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/tokens" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"<name>"}'
````

CLI: `camp tokens create`. MCP: none.

#### `GET /v1/tokens`

List your tokens, without secrets. A token needs the scope `tokens:manage`. The owner can pass everyone=true from a browser session to list every token in the organisation, each with its owner.

Operation id: `tokensList`.

Access: A session, or a token with the `tokens:manage` scope. Role: no project role is needed (or the handler decides what you may see).

Query:

- `limit` (integer): How many items to return, 1 to 100. Default: `50`.
- `cursor` (string): Opaque. Pass the previous page's `nextCursor` to get the next page; leave it out for the first.
- `everyone` (boolean): Every token in the organisation, not only yours. Owner only; anyone else gets forbidden.

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].organisationId` (string, required)
  - `items[].userId` (string, required)
  - `items[].name` (string, required)
  - `items[].scopes` (array of string, required)
  - `items[].projectIds` (array of string or null, required)
  - `items[].createdFrom` (string, required): One of the known values (api, server). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `items[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].lastUsedAt` (string (date-time) or null, required)
  - `items[].expiresAt` (string (date-time) or null, required)
  - `items[].revokedAt` (string (date-time) or null, required)
  - `items[].owner` (object, required)
    - `items[].owner.id` (string, required)
    - `items[].owner.email` (string, required)
- `nextCursor` (string or null, required): Pass it as `cursor` to get the next page; null means this was the last.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/tokens" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp tokens list`. MCP: none.

#### `DELETE /v1/tokens/{token}`

Revoke a token. It stops working at once, and so do the tokens it created (and the ones those created). A token needs the scope `tokens:manage` and can revoke only its own user's tokens. Returns the token with revokedAt set.

Operation id: `tokensRevoke`.

Access: A session, or a token with the `tokens:manage` scope. Role: no project role is needed (or the handler decides what you may see).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `token` (string, required): Token id.

Answer (status 200):

- `id` (string, required)
- `organisationId` (string, required)
- `userId` (string, required)
- `name` (string, required)
- `scopes` (array of string, required)
- `projectIds` (array of string or null, required)
- `createdFrom` (string, required): One of the known values (api, server). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `lastUsedAt` (string (date-time) or null, required)
- `expiresAt` (string (date-time) or null, required)
- `revokedAt` (string (date-time) or null, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/tokens/<token>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp tokens revoke`. MCP: none.

#### `DELETE /v1/tokens/current`

End the access of the token that makes this request: it is revoked and stops working at once, and so are the tokens it created. It needs no scope, and it can only ever end itself. A browser session is refused: use authSignOut. Returns the token with revokedAt set.

Operation id: `tokensRevokeCurrent`.

Access: A token only (any token, whatever its scopes); a browser session is refused. Role: no project role is needed (or the handler decides what you may see).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Answer (status 200):

- `id` (string, required)
- `organisationId` (string, required)
- `userId` (string, required)
- `name` (string, required)
- `scopes` (array of string, required)
- `projectIds` (array of string or null, required)
- `createdFrom` (string, required): One of the known values (api, server). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `lastUsedAt` (string (date-time) or null, required)
- `expiresAt` (string (date-time) or null, required)
- `revokedAt` (string (date-time) or null, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/tokens/current" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp logout`. MCP: none.

## Projects

#### `POST /v1/projects`

Create a project.

Operation id: `projectsCreate`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `name` (string, required)
- `slug` (string)

Answer (status 201):

- `id` (string, required)
- `organisationId` (string, required)
- `name` (string, required)
- `slug` (string, required)
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"<name>"}'
````

CLI: `camp projects create`. MCP: `create_project`.

#### `POST /v1/projects/import`

Import a GitHub repository as a new project, the way Vercel's "Import Git Repository" does, in one call: create the project (named `projectName`, else the repository's name), create the app in it from the repository (named `name`, else the repository's name) with its build settings, set its environment variables (production and preview, secrets encrypted) and only then queue the first deploy of the production branch, so the first build uses them. For an existing project use appsImport. Same rules as projectsCreate (the owner, or a token with the deploy scope and no project list). `?dryRun=true` lists everything it would create.

Operation id: `projectsImport`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `repository` (string, required): The repository as `owner/name`, or GitHub's numeric repository id. It must be one this server's GitHub App can see.
- `name` (string): The app's name. Defaults to the repository's name.
- `branch` (string): The production branch. Defaults to `main` when the repository has a branch of that name, otherwise the repository's default branch.
- `rootDirectory` (string): The folder of the repository to build, relative to its root. Defaults to the repository root (`.`). `buildSettings.rootDirectory` wins when both are sent.
- `buildSettings` (object)
  - `buildSettings.rootDirectory` (string): The folder of the repository to build. Defaults to the repository root (`.`).
  - `buildSettings.installCommand` (string or null)
  - `buildSettings.buildCommand` (string or null)
  - `buildSettings.startCommand` (string or null)
- `port` (integer)
- `healthCheckPath` (string)
- `env` (array of object): Environment variables to set before the first deploy is queued.
  - `env[].key` (string, required)
  - `env[].value` (string): The value. Leave it out when `generate` is given.
  - `env[].generate` ("secret" | "appUrl"): Instead of `value`: `secret` makes a random 32-byte secret (base64url) and stores it as a secret; `appUrl` sets the app's production address (production only).
  - `env[].secret` (boolean): A secret is encrypted at rest and hidden from the log of the build. Default: `false`.
  - `env[].target` (array of "production" | "preview"): `production`, `preview`, or both (the default). Default: `["production","preview"]`.
- `services` (array of object): Databases and buckets to create for the app (named after it) and attach before the first deploy: pass back what the inspection's `services` suggests. The owner only, since creating storage is the owner's.
  - `services[].kind` ("postgres" | "redis" | "bucket", required)
  - `services[].variable` (string): Postgres and Redis: the variable it is attached as (default DATABASE_URL or REDIS_URL). A bucket: the prefix of its variables (default S3), at most 30 characters.
  - `services[].extensions` (array of "vector"): Postgres only: `vector` creates the database with pgvector.
- `projectName` (string): The new project's name. Defaults to the repository's name. Its slug comes from it.

Answer (status 201):

- `app` (object, required)
  - `app.id` (string, required)
  - `app.organisationId` (string, required)
  - `app.projectId` (string, required)
  - `app.serverId` (string, required)
  - `app.name` (string, required)
  - `app.slug` (string, required)
  - `app.source` (object, required)
    - `app.source.type` ("upload", required)
  - `app.buildSettings` (object, required)
    - `app.buildSettings.builder` ("auto" | "dockerfile", required): Default: `"auto"`.
    - `app.buildSettings.rootDirectory` (string, required): Default: `"."`.
    - `app.buildSettings.installCommand` (string or null, required): Default: `null`.
    - `app.buildSettings.buildCommand` (string or null, required): Default: `null`.
    - `app.buildSettings.startCommand` (string or null, required): Default: `null`.
    - `app.buildSettings.buildMemoryLimitMb` (integer or null, required): Default: `null`.
    - `app.buildSettings.buildTimeoutMinutes` (integer or null, required): Default: `null`.
  - `app.port` (integer, required): Default: `3000`.
  - `app.healthCheckPath` (string, required): Default: `"/"`.
  - `app.cpuLimit` (number, required): Default: `1`.
  - `app.memoryLimitMb` (integer, required): Default: `512`.
  - `app.url` (string (uri) or null, required)
  - `app.downSince` (string (date-time) or null, required): Since when the live production version has not answered its health check, UTC with milliseconds; null while it answers, and when nothing is live. The server asks once a minute and sets this after three failures in a row, when it also sends `app.down`. A deployment's `live` status says which version serves, not that it answers: read this for that. Default: `null`.
  - `app.deployOnPush` (boolean, required): GitHub apps: whether a push to the production branch deploys it at once. On by default. Off: a push builds nothing for production; deploy with a sync. Previews have their own switch, `previewBranches.enabled`. Default: `true`.
  - `app.previewBranches` (object, required): Which branches other than the production branch get a preview deployment. Default: every branch.
    - `app.previewBranches.enabled` (boolean, required): Whether a push to a branch, or a pull request, makes a preview. Off: only a branch with a domain of its own is deployed. Default: `true`.
    - `app.previewBranches.patterns` (array of string, required): Which branches get a preview. Empty means every branch. `*` matches any characters, including `/`. A pattern that starts with `!` leaves branches out, for example `["*", "!dependabot/*"]`. Default: `[]`.
  - `app.previewsFromForks` (boolean, required): Whether a pull request from a fork gets a preview. Off by default: a fork's code is built with the preview variables, which can hold secrets. Only a project admin turns it on. Default: `false`.
  - `app.skewProtectionMinutes` (integer, required): Next.js apps only: how many minutes the previous version keeps running after a deploy so tabs opened on it keep working (0 turns it off, at most 1440). Default 60. Only the immediately previous version is kept. Default: `60`.
  - `app.rollbackVersionsKept` (integer, required): How many earlier versions that went live are kept so a rollback can reach them, besides the one serving now (1 to 50). Default 10. Older ones lose their image, log and source. Default: `10`.
  - `app.createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `deployment` (object, required): The production deployment of the branch's latest commit, just queued.
  - `deployment.id` (string, required)
  - `deployment.organisationId` (string, required)
  - `deployment.appId` (string, required)
  - `deployment.environmentId` (string, required)
  - `deployment.environmentKind` (string, required): One of the known values (production, preview). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `deployment.ref` (string, required)
  - `deployment.commit` (object or null, required): Default: `null`.
    - `deployment.commit.sha` (string, required): The full commit sha.
    - `deployment.commit.message` (string, required): The first line of the commit message, cut at 200 characters.
    - `deployment.commit.author` (string or null, required): The author's GitHub login, else the name on the commit.
    - `deployment.commit.repository` (string, required): `owner/name` at the time of the deploy.
  - `deployment.image` (string or null, required)
  - `deployment.status` (string, required): One of the known values (queued, building, starting, checking, live, failed, superseded, cancelled). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `deployment.url` (string (uri) or null, required)
  - `deployment.rolledBackFrom` (string or null, required)
  - `deployment.steps` (array of object, required)
    - `deployment.steps[].name` (string, required): One of the known values (build, start_container, health_check, switch_traffic). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
    - `deployment.steps[].status` (string, required): One of the known values (pending, running, succeeded, failed, skipped). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
    - `deployment.steps[].startedAt` (string (date-time) or null, required)
    - `deployment.steps[].finishedAt` (string (date-time) or null, required)
  - `deployment.failure` (object or null, required)
    - `deployment.failure.step` (string, required): One of the known values (build, start_container, health_check, switch_traffic). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
    - `deployment.failure.kind` (string, required): One of the known values (cancelled, server_restarted, address_unavailable, proxy_unavailable, address_conflict, route_not_serving, certificate_not_issued, source_unavailable, source_too_large, disk_full, image_missing, out_of_memory, build_out_of_memory, build_timeout, no_build_method, package_manager_unavailable, lockfile_missing, lockfile_out_of_step, install_network, install_package_missing, build_script_missing, start_command_missing, compile_error, dockerfile_step_failed, port_in_use, missing_env_var, missing_module, start_command_not_found, exited_early, wrong_port, localhost_only, health_path_not_found, health_status_error, health_timeout, health_refused, unrecognised). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error. Default: `"unrecognised"`.
    - `deployment.failure.reason` (string, required)
    - `deployment.failure.lastLines` (array of string, required): The last lines of the failing step's log. Log content: empty (and `logsHidden` true) unless the caller may read logs: a member of the project, or a token with `logs:read`.
    - `deployment.failure.nextAction` (string, required)
    - `deployment.failure.command` (string or null, required): Default: `null`.
    - `deployment.failure.servingDeploymentId` (string or null, required): Default: `null`.
    - `deployment.failure.logsHidden` (boolean, required): Default: `false`.
  - `deployment.envHash` (string or null, required): Default: `null`.
  - `deployment.createdBy` (object, required)
    - `deployment.createdBy.type` ("user", required)
    - `deployment.createdBy.userId` (string or null, required)
    - `deployment.createdBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.
  - `deployment.createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `deployment.startedAt` (string (date-time) or null, required)
  - `deployment.finishedAt` (string (date-time) or null, required)
- `project` (object, required)
  - `project.id` (string, required)
  - `project.organisationId` (string, required)
  - `project.name` (string, required)
  - `project.slug` (string, required)
  - `project.createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `github_error` (502), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/import" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"repository":"<repository>"}'
````

CLI: none. MCP: `import_github_project`.

#### `GET /v1/projects`

List the projects you can reach, each with its apps (id, slug, name, url and the status of the newest deployment), so an overview needs no further requests.

Operation id: `projectsList`.

Access: A session or any valid token. Role: no project role is needed (or the handler decides what you may see).

Query:

- `limit` (integer): How many items to return, 1 to 100. Default: `50`.
- `cursor` (string): Opaque. Pass the previous page's `nextCursor` to get the next page; leave it out for the first.

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].organisationId` (string, required)
  - `items[].name` (string, required)
  - `items[].slug` (string, required)
  - `items[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].apps` (array of object, required): The project's apps, oldest first.
    - `items[].apps[].id` (string, required)
    - `items[].apps[].slug` (string, required)
    - `items[].apps[].name` (string, required)
    - `items[].apps[].url` (string (uri) or null, required)
    - `items[].apps[].downSince` (string (date-time) or null, required): Since when the live production version has not answered its health check, UTC with milliseconds; null while it answers, and when nothing is live. The server asks once a minute and sets this after three failures in a row, when it also sends `app.down`. A deployment's `live` status says which version serves, not that it answers: read this for that. Default: `null`.
    - `items[].apps[].latestDeploymentStatus` (string or null, required): The status of the app's newest deployment: `live` while it serves, `building` or `failed` when a newer one is in progress or went wrong (`url` is still set while an older one serves). Null when the app was never deployed.
- `nextCursor` (string or null, required): Pass it as `cursor` to get the next page; null means this was the last.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp projects list`. MCP: `list_projects`.

#### `GET /v1/projects/{project}`

Get a project.

Operation id: `projectsGet`.

Access: A session or any valid token. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.

Answer (status 200):

- `id` (string, required)
- `organisationId` (string, required)
- `name` (string, required)
- `slug` (string, required)
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp deploy`, `camp projects get`, `camp projects delete`, `camp tokens create`. MCP: `get_project`.

#### `PATCH /v1/projects/{project}`

Rename a project. Its slug is stable and cannot change.

Operation id: `projectsUpdate`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.

Body (JSON):

- `name` (string)

Answer (status 200):

- `id` (string, required)
- `organisationId` (string, required)
- `name` (string, required)
- `slug` (string, required)
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X PATCH "$SERVER_URL/v1/projects/<project>" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: `camp projects update`. MCP: `update_project`.

#### `DELETE /v1/projects/{project}`

Delete a project and everything in it.

Operation id: `projectsDelete`.

Access: A session, or a token with the `delete` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.

Answer (status 200):

- `id` (string, required)
- `deleted` (true, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/projects/<project>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp projects delete`. MCP: none.

## Apps

#### `POST /v1/projects/{project}/apps`

Create an app. Its slug is derived from the name and cannot change.

Operation id: `appsCreate`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.

Body (JSON):

- `name` (string, required)
- `source` (object): Default: `{"type":"upload"}`.
  - `source.type` ("upload", required)
- `buildSettings` (object): Default: `{}`.
  - `buildSettings.builder` ("auto" | "dockerfile"): Default: `"auto"`.
  - `buildSettings.rootDirectory` (string): Default: `"."`.
  - `buildSettings.installCommand` (string or null): Default: `null`.
  - `buildSettings.buildCommand` (string or null): Default: `null`.
  - `buildSettings.startCommand` (string or null): Default: `null`.
  - `buildSettings.buildMemoryLimitMb` (integer or null): Default: `null`.
  - `buildSettings.buildTimeoutMinutes` (integer or null): Default: `null`.
- `port` (integer): Default: `3000`.
- `healthCheckPath` (string): Default: `"/"`.
- `cpuLimit` (number): Default: `1`.
- `memoryLimitMb` (integer): Default: `512`.

Answer (status 201):

- `id` (string, required)
- `organisationId` (string, required)
- `projectId` (string, required)
- `serverId` (string, required)
- `name` (string, required)
- `slug` (string, required)
- `source` (object, required)
  - `source.type` ("upload", required)
- `buildSettings` (object, required)
  - `buildSettings.builder` ("auto" | "dockerfile", required): Default: `"auto"`.
  - `buildSettings.rootDirectory` (string, required): Default: `"."`.
  - `buildSettings.installCommand` (string or null, required): Default: `null`.
  - `buildSettings.buildCommand` (string or null, required): Default: `null`.
  - `buildSettings.startCommand` (string or null, required): Default: `null`.
  - `buildSettings.buildMemoryLimitMb` (integer or null, required): Default: `null`.
  - `buildSettings.buildTimeoutMinutes` (integer or null, required): Default: `null`.
- `port` (integer, required): Default: `3000`.
- `healthCheckPath` (string, required): Default: `"/"`.
- `cpuLimit` (number, required): Default: `1`.
- `memoryLimitMb` (integer, required): Default: `512`.
- `url` (string (uri) or null, required)
- `downSince` (string (date-time) or null, required): Since when the live production version has not answered its health check, UTC with milliseconds; null while it answers, and when nothing is live. The server asks once a minute and sets this after three failures in a row, when it also sends `app.down`. A deployment's `live` status says which version serves, not that it answers: read this for that. Default: `null`.
- `deployOnPush` (boolean, required): GitHub apps: whether a push to the production branch deploys it at once. On by default. Off: a push builds nothing for production; deploy with a sync. Previews have their own switch, `previewBranches.enabled`. Default: `true`.
- `previewBranches` (object, required): Which branches other than the production branch get a preview deployment. Default: every branch.
  - `previewBranches.enabled` (boolean, required): Whether a push to a branch, or a pull request, makes a preview. Off: only a branch with a domain of its own is deployed. Default: `true`.
  - `previewBranches.patterns` (array of string, required): Which branches get a preview. Empty means every branch. `*` matches any characters, including `/`. A pattern that starts with `!` leaves branches out, for example `["*", "!dependabot/*"]`. Default: `[]`.
- `previewsFromForks` (boolean, required): Whether a pull request from a fork gets a preview. Off by default: a fork's code is built with the preview variables, which can hold secrets. Only a project admin turns it on. Default: `false`.
- `skewProtectionMinutes` (integer, required): Next.js apps only: how many minutes the previous version keeps running after a deploy so tabs opened on it keep working (0 turns it off, at most 1440). Default 60. Only the immediately previous version is kept. Default: `60`.
- `rollbackVersionsKept` (integer, required): How many earlier versions that went live are kept so a rollback can reach them, besides the one serving now (1 to 50). Default 10. Older ones lose their image, log and source. Default: `10`.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/apps" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"<name>"}'
````

CLI: `camp apps create`. MCP: `create_app`.

#### `GET /v1/projects/{project}/apps`

List the apps in a project.

Operation id: `appsList`.

Access: A session or any valid token. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.

Query:

- `limit` (integer): How many items to return, 1 to 100. Default: `50`.
- `cursor` (string): Opaque. Pass the previous page's `nextCursor` to get the next page; leave it out for the first.

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].organisationId` (string, required)
  - `items[].projectId` (string, required)
  - `items[].serverId` (string, required)
  - `items[].name` (string, required)
  - `items[].slug` (string, required)
  - `items[].source` (object, required)
    - `items[].source.type` ("upload", required)
  - `items[].buildSettings` (object, required)
    - `items[].buildSettings.builder` ("auto" | "dockerfile", required): Default: `"auto"`.
    - `items[].buildSettings.rootDirectory` (string, required): Default: `"."`.
    - `items[].buildSettings.installCommand` (string or null, required): Default: `null`.
    - `items[].buildSettings.buildCommand` (string or null, required): Default: `null`.
    - `items[].buildSettings.startCommand` (string or null, required): Default: `null`.
    - `items[].buildSettings.buildMemoryLimitMb` (integer or null, required): Default: `null`.
    - `items[].buildSettings.buildTimeoutMinutes` (integer or null, required): Default: `null`.
  - `items[].port` (integer, required): Default: `3000`.
  - `items[].healthCheckPath` (string, required): Default: `"/"`.
  - `items[].cpuLimit` (number, required): Default: `1`.
  - `items[].memoryLimitMb` (integer, required): Default: `512`.
  - `items[].url` (string (uri) or null, required)
  - `items[].downSince` (string (date-time) or null, required): Since when the live production version has not answered its health check, UTC with milliseconds; null while it answers, and when nothing is live. The server asks once a minute and sets this after three failures in a row, when it also sends `app.down`. A deployment's `live` status says which version serves, not that it answers: read this for that. Default: `null`.
  - `items[].deployOnPush` (boolean, required): GitHub apps: whether a push to the production branch deploys it at once. On by default. Off: a push builds nothing for production; deploy with a sync. Previews have their own switch, `previewBranches.enabled`. Default: `true`.
  - `items[].previewBranches` (object, required): Which branches other than the production branch get a preview deployment. Default: every branch.
    - `items[].previewBranches.enabled` (boolean, required): Whether a push to a branch, or a pull request, makes a preview. Off: only a branch with a domain of its own is deployed. Default: `true`.
    - `items[].previewBranches.patterns` (array of string, required): Which branches get a preview. Empty means every branch. `*` matches any characters, including `/`. A pattern that starts with `!` leaves branches out, for example `["*", "!dependabot/*"]`. Default: `[]`.
  - `items[].previewsFromForks` (boolean, required): Whether a pull request from a fork gets a preview. Off by default: a fork's code is built with the preview variables, which can hold secrets. Only a project admin turns it on. Default: `false`.
  - `items[].skewProtectionMinutes` (integer, required): Next.js apps only: how many minutes the previous version keeps running after a deploy so tabs opened on it keep working (0 turns it off, at most 1440). Default 60. Only the immediately previous version is kept. Default: `60`.
  - `items[].rollbackVersionsKept` (integer, required): How many earlier versions that went live are kept so a rollback can reach them, besides the one serving now (1 to 50). Default 10. Older ones lose their image, log and source. Default: `10`.
  - `items[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `nextCursor` (string or null, required): Pass it as `cursor` to get the next page; null means this was the last.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/apps" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp apps list`. MCP: `list_apps`.

#### `GET /v1/projects/{project}/apps/{app}`

Get an app.

Operation id: `appsGet`.

Access: A session or any valid token. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.

Answer (status 200):

- `id` (string, required)
- `organisationId` (string, required)
- `projectId` (string, required)
- `serverId` (string, required)
- `name` (string, required)
- `slug` (string, required)
- `source` (object, required)
  - `source.type` ("upload", required)
- `buildSettings` (object, required)
  - `buildSettings.builder` ("auto" | "dockerfile", required): Default: `"auto"`.
  - `buildSettings.rootDirectory` (string, required): Default: `"."`.
  - `buildSettings.installCommand` (string or null, required): Default: `null`.
  - `buildSettings.buildCommand` (string or null, required): Default: `null`.
  - `buildSettings.startCommand` (string or null, required): Default: `null`.
  - `buildSettings.buildMemoryLimitMb` (integer or null, required): Default: `null`.
  - `buildSettings.buildTimeoutMinutes` (integer or null, required): Default: `null`.
- `port` (integer, required): Default: `3000`.
- `healthCheckPath` (string, required): Default: `"/"`.
- `cpuLimit` (number, required): Default: `1`.
- `memoryLimitMb` (integer, required): Default: `512`.
- `url` (string (uri) or null, required)
- `downSince` (string (date-time) or null, required): Since when the live production version has not answered its health check, UTC with milliseconds; null while it answers, and when nothing is live. The server asks once a minute and sets this after three failures in a row, when it also sends `app.down`. A deployment's `live` status says which version serves, not that it answers: read this for that. Default: `null`.
- `deployOnPush` (boolean, required): GitHub apps: whether a push to the production branch deploys it at once. On by default. Off: a push builds nothing for production; deploy with a sync. Previews have their own switch, `previewBranches.enabled`. Default: `true`.
- `previewBranches` (object, required): Which branches other than the production branch get a preview deployment. Default: every branch.
  - `previewBranches.enabled` (boolean, required): Whether a push to a branch, or a pull request, makes a preview. Off: only a branch with a domain of its own is deployed. Default: `true`.
  - `previewBranches.patterns` (array of string, required): Which branches get a preview. Empty means every branch. `*` matches any characters, including `/`. A pattern that starts with `!` leaves branches out, for example `["*", "!dependabot/*"]`. Default: `[]`.
- `previewsFromForks` (boolean, required): Whether a pull request from a fork gets a preview. Off by default: a fork's code is built with the preview variables, which can hold secrets. Only a project admin turns it on. Default: `false`.
- `skewProtectionMinutes` (integer, required): Next.js apps only: how many minutes the previous version keeps running after a deploy so tabs opened on it keep working (0 turns it off, at most 1440). Default 60. Only the immediately previous version is kept. Default: `60`.
- `rollbackVersionsKept` (integer, required): How many earlier versions that went live are kept so a rollback can reach them, besides the one serving now (1 to 50). Default 10. Older ones lose their image, log and source. Default: `10`.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/apps/<app>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp apps get`, `camp apps sync`, `camp apps delete`, `camp deployments redeploy`, `camp logs`. MCP: `get_app`.

#### `PATCH /v1/projects/{project}/apps/{app}`

Change an app's name or settings. Fields left out are kept. Settings take effect on the next deploy (see appliesOnNextDeploy); the running version is not touched.

Operation id: `appsUpdate`.

Access: A session, or a token with the `deploy` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.

Body (JSON):

- `name` (string)
- `buildSettings` (object)
  - `buildSettings.builder` ("auto" | "dockerfile")
  - `buildSettings.rootDirectory` (string)
  - `buildSettings.installCommand` (string or null)
  - `buildSettings.buildCommand` (string or null)
  - `buildSettings.startCommand` (string or null)
  - `buildSettings.buildMemoryLimitMb` (integer or null)
  - `buildSettings.buildTimeoutMinutes` (integer or null)
- `port` (integer)
- `healthCheckPath` (string)
- `cpuLimit` (number)
- `memoryLimitMb` (integer)
- `skewProtectionMinutes` (integer)
- `rollbackVersionsKept` (integer)
- `previewsFromForks` (boolean): Turning it on needs the project admin role (a fork's build can read the preview variables).
- `previewBranches` (object): Which branches get a preview: send `enabled`, `patterns` or both; what is left out stays. Needs the owner or a project admin. Applies at once.
  - `previewBranches.enabled` (boolean): Whether a push to a branch, or a pull request, makes a preview. Off: only a branch with a domain of its own is deployed.
  - `previewBranches.patterns` (array of string)
- `deployOnPush` (boolean): GitHub apps only: whether a push to the production branch deploys it. Needs the owner or a project admin. Applies at once.
- `productionBranch` (string): GitHub apps only: the branch that deploys to production. Needs the owner or a project admin. Deploys nothing by itself: the next push to the branch, or a sync, does.

Answer (status 200):

- `id` (string, required)
- `organisationId` (string, required)
- `projectId` (string, required)
- `serverId` (string, required)
- `name` (string, required)
- `slug` (string, required)
- `source` (object, required)
  - `source.type` ("upload", required)
- `buildSettings` (object, required)
  - `buildSettings.builder` ("auto" | "dockerfile", required): Default: `"auto"`.
  - `buildSettings.rootDirectory` (string, required): Default: `"."`.
  - `buildSettings.installCommand` (string or null, required): Default: `null`.
  - `buildSettings.buildCommand` (string or null, required): Default: `null`.
  - `buildSettings.startCommand` (string or null, required): Default: `null`.
  - `buildSettings.buildMemoryLimitMb` (integer or null, required): Default: `null`.
  - `buildSettings.buildTimeoutMinutes` (integer or null, required): Default: `null`.
- `port` (integer, required): Default: `3000`.
- `healthCheckPath` (string, required): Default: `"/"`.
- `cpuLimit` (number, required): Default: `1`.
- `memoryLimitMb` (integer, required): Default: `512`.
- `url` (string (uri) or null, required)
- `downSince` (string (date-time) or null, required): Since when the live production version has not answered its health check, UTC with milliseconds; null while it answers, and when nothing is live. The server asks once a minute and sets this after three failures in a row, when it also sends `app.down`. A deployment's `live` status says which version serves, not that it answers: read this for that. Default: `null`.
- `deployOnPush` (boolean, required): GitHub apps: whether a push to the production branch deploys it at once. On by default. Off: a push builds nothing for production; deploy with a sync. Previews have their own switch, `previewBranches.enabled`. Default: `true`.
- `previewBranches` (object, required): Which branches other than the production branch get a preview deployment. Default: every branch.
  - `previewBranches.enabled` (boolean, required): Whether a push to a branch, or a pull request, makes a preview. Off: only a branch with a domain of its own is deployed. Default: `true`.
  - `previewBranches.patterns` (array of string, required): Which branches get a preview. Empty means every branch. `*` matches any characters, including `/`. A pattern that starts with `!` leaves branches out, for example `["*", "!dependabot/*"]`. Default: `[]`.
- `previewsFromForks` (boolean, required): Whether a pull request from a fork gets a preview. Off by default: a fork's code is built with the preview variables, which can hold secrets. Only a project admin turns it on. Default: `false`.
- `skewProtectionMinutes` (integer, required): Next.js apps only: how many minutes the previous version keeps running after a deploy so tabs opened on it keep working (0 turns it off, at most 1440). Default 60. Only the immediately previous version is kept. Default: `60`.
- `rollbackVersionsKept` (integer, required): How many earlier versions that went live are kept so a rollback can reach them, besides the one serving now (1 to 50). Default 10. Older ones lose their image, log and source. Default: `10`.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `appliesOnNextDeploy` (boolean, required)
- `note` (string or null, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X PATCH "$SERVER_URL/v1/projects/<project>/apps/<app>" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: `camp apps set`. MCP: `update_app`.

#### `DELETE /v1/projects/{project}/apps/{app}`

Delete an app, stopping it and removing its deployments.

Operation id: `appsDelete`.

Access: A session, or a token with the `delete` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.

Answer (status 200):

- `id` (string, required)
- `deleted` (true, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/projects/<project>/apps/<app>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp apps delete`. MCP: none.

#### `POST /v1/projects/{project}/apps/import`

Create an app from a GitHub repository the connected GitHub App can see, with its build settings and environment variables (production and preview, secrets encrypted, set before the first deploy is queued so the first build uses them), and deploy its production branch's latest commit. The repository is `owner/name` or its numeric id; one the app cannot see is 404 `not_found`.

Operation id: `appsImport`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.

Body (JSON):

- `repository` (string, required): The repository as `owner/name`, or GitHub's numeric repository id. It must be one this server's GitHub App can see.
- `name` (string): The app's name. Defaults to the repository's name.
- `branch` (string): The production branch. Defaults to `main` when the repository has a branch of that name, otherwise the repository's default branch.
- `rootDirectory` (string): The folder of the repository to build, relative to its root. Defaults to the repository root (`.`). `buildSettings.rootDirectory` wins when both are sent.
- `buildSettings` (object)
  - `buildSettings.rootDirectory` (string): The folder of the repository to build. Defaults to the repository root (`.`).
  - `buildSettings.installCommand` (string or null)
  - `buildSettings.buildCommand` (string or null)
  - `buildSettings.startCommand` (string or null)
- `port` (integer)
- `healthCheckPath` (string)
- `env` (array of object): Environment variables to set before the first deploy is queued.
  - `env[].key` (string, required)
  - `env[].value` (string): The value. Leave it out when `generate` is given.
  - `env[].generate` ("secret" | "appUrl"): Instead of `value`: `secret` makes a random 32-byte secret (base64url) and stores it as a secret; `appUrl` sets the app's production address (production only).
  - `env[].secret` (boolean): A secret is encrypted at rest and hidden from the log of the build. Default: `false`.
  - `env[].target` (array of "production" | "preview"): `production`, `preview`, or both (the default). Default: `["production","preview"]`.
- `services` (array of object): Databases and buckets to create for the app (named after it) and attach before the first deploy: pass back what the inspection's `services` suggests. The owner only, since creating storage is the owner's.
  - `services[].kind` ("postgres" | "redis" | "bucket", required)
  - `services[].variable` (string): Postgres and Redis: the variable it is attached as (default DATABASE_URL or REDIS_URL). A bucket: the prefix of its variables (default S3), at most 30 characters.
  - `services[].extensions` (array of "vector"): Postgres only: `vector` creates the database with pgvector.

Answer (status 201):

- `app` (object, required)
  - `app.id` (string, required)
  - `app.organisationId` (string, required)
  - `app.projectId` (string, required)
  - `app.serverId` (string, required)
  - `app.name` (string, required)
  - `app.slug` (string, required)
  - `app.source` (object, required)
    - `app.source.type` ("upload", required)
  - `app.buildSettings` (object, required)
    - `app.buildSettings.builder` ("auto" | "dockerfile", required): Default: `"auto"`.
    - `app.buildSettings.rootDirectory` (string, required): Default: `"."`.
    - `app.buildSettings.installCommand` (string or null, required): Default: `null`.
    - `app.buildSettings.buildCommand` (string or null, required): Default: `null`.
    - `app.buildSettings.startCommand` (string or null, required): Default: `null`.
    - `app.buildSettings.buildMemoryLimitMb` (integer or null, required): Default: `null`.
    - `app.buildSettings.buildTimeoutMinutes` (integer or null, required): Default: `null`.
  - `app.port` (integer, required): Default: `3000`.
  - `app.healthCheckPath` (string, required): Default: `"/"`.
  - `app.cpuLimit` (number, required): Default: `1`.
  - `app.memoryLimitMb` (integer, required): Default: `512`.
  - `app.url` (string (uri) or null, required)
  - `app.downSince` (string (date-time) or null, required): Since when the live production version has not answered its health check, UTC with milliseconds; null while it answers, and when nothing is live. The server asks once a minute and sets this after three failures in a row, when it also sends `app.down`. A deployment's `live` status says which version serves, not that it answers: read this for that. Default: `null`.
  - `app.deployOnPush` (boolean, required): GitHub apps: whether a push to the production branch deploys it at once. On by default. Off: a push builds nothing for production; deploy with a sync. Previews have their own switch, `previewBranches.enabled`. Default: `true`.
  - `app.previewBranches` (object, required): Which branches other than the production branch get a preview deployment. Default: every branch.
    - `app.previewBranches.enabled` (boolean, required): Whether a push to a branch, or a pull request, makes a preview. Off: only a branch with a domain of its own is deployed. Default: `true`.
    - `app.previewBranches.patterns` (array of string, required): Which branches get a preview. Empty means every branch. `*` matches any characters, including `/`. A pattern that starts with `!` leaves branches out, for example `["*", "!dependabot/*"]`. Default: `[]`.
  - `app.previewsFromForks` (boolean, required): Whether a pull request from a fork gets a preview. Off by default: a fork's code is built with the preview variables, which can hold secrets. Only a project admin turns it on. Default: `false`.
  - `app.skewProtectionMinutes` (integer, required): Next.js apps only: how many minutes the previous version keeps running after a deploy so tabs opened on it keep working (0 turns it off, at most 1440). Default 60. Only the immediately previous version is kept. Default: `60`.
  - `app.rollbackVersionsKept` (integer, required): How many earlier versions that went live are kept so a rollback can reach them, besides the one serving now (1 to 50). Default 10. Older ones lose their image, log and source. Default: `10`.
  - `app.createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `deployment` (object, required): The production deployment of the branch's latest commit, just queued.
  - `deployment.id` (string, required)
  - `deployment.organisationId` (string, required)
  - `deployment.appId` (string, required)
  - `deployment.environmentId` (string, required)
  - `deployment.environmentKind` (string, required): One of the known values (production, preview). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `deployment.ref` (string, required)
  - `deployment.commit` (object or null, required): Default: `null`.
    - `deployment.commit.sha` (string, required): The full commit sha.
    - `deployment.commit.message` (string, required): The first line of the commit message, cut at 200 characters.
    - `deployment.commit.author` (string or null, required): The author's GitHub login, else the name on the commit.
    - `deployment.commit.repository` (string, required): `owner/name` at the time of the deploy.
  - `deployment.image` (string or null, required)
  - `deployment.status` (string, required): One of the known values (queued, building, starting, checking, live, failed, superseded, cancelled). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `deployment.url` (string (uri) or null, required)
  - `deployment.rolledBackFrom` (string or null, required)
  - `deployment.steps` (array of object, required)
    - `deployment.steps[].name` (string, required): One of the known values (build, start_container, health_check, switch_traffic). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
    - `deployment.steps[].status` (string, required): One of the known values (pending, running, succeeded, failed, skipped). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
    - `deployment.steps[].startedAt` (string (date-time) or null, required)
    - `deployment.steps[].finishedAt` (string (date-time) or null, required)
  - `deployment.failure` (object or null, required)
    - `deployment.failure.step` (string, required): One of the known values (build, start_container, health_check, switch_traffic). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
    - `deployment.failure.kind` (string, required): One of the known values (cancelled, server_restarted, address_unavailable, proxy_unavailable, address_conflict, route_not_serving, certificate_not_issued, source_unavailable, source_too_large, disk_full, image_missing, out_of_memory, build_out_of_memory, build_timeout, no_build_method, package_manager_unavailable, lockfile_missing, lockfile_out_of_step, install_network, install_package_missing, build_script_missing, start_command_missing, compile_error, dockerfile_step_failed, port_in_use, missing_env_var, missing_module, start_command_not_found, exited_early, wrong_port, localhost_only, health_path_not_found, health_status_error, health_timeout, health_refused, unrecognised). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error. Default: `"unrecognised"`.
    - `deployment.failure.reason` (string, required)
    - `deployment.failure.lastLines` (array of string, required): The last lines of the failing step's log. Log content: empty (and `logsHidden` true) unless the caller may read logs: a member of the project, or a token with `logs:read`.
    - `deployment.failure.nextAction` (string, required)
    - `deployment.failure.command` (string or null, required): Default: `null`.
    - `deployment.failure.servingDeploymentId` (string or null, required): Default: `null`.
    - `deployment.failure.logsHidden` (boolean, required): Default: `false`.
  - `deployment.envHash` (string or null, required): Default: `null`.
  - `deployment.createdBy` (object, required)
    - `deployment.createdBy.type` ("user", required)
    - `deployment.createdBy.userId` (string or null, required)
    - `deployment.createdBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.
  - `deployment.createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `deployment.startedAt` (string (date-time) or null, required)
  - `deployment.finishedAt` (string (date-time) or null, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `github_error` (502), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/apps/import" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"repository":"<repository>"}'
````

CLI: `camp apps import`. MCP: `import_github_app`.

#### `POST /v1/projects/{project}/apps/{app}/sync`

Deploy the latest commit of the production branch of an app whose source is a GitHub repository. Answers 409 `conflict` (reason `already_live`) when that commit is already live, unless `force` is true. Returns at once with status queued.

Operation id: `appsSync`.

Access: A session, or a token with the `deploy` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.

Body (JSON):

- `force` (boolean): Deploy even when the latest commit of the production branch is already live.

Answer (status 202):

- `id` (string, required)
- `organisationId` (string, required)
- `appId` (string, required)
- `environmentId` (string, required)
- `environmentKind` (string, required): One of the known values (production, preview). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `ref` (string, required)
- `commit` (object or null, required): Default: `null`.
  - `commit.sha` (string, required): The full commit sha.
  - `commit.message` (string, required): The first line of the commit message, cut at 200 characters.
  - `commit.author` (string or null, required): The author's GitHub login, else the name on the commit.
  - `commit.repository` (string, required): `owner/name` at the time of the deploy.
- `image` (string or null, required)
- `status` (string, required): One of the known values (queued, building, starting, checking, live, failed, superseded, cancelled). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `url` (string (uri) or null, required)
- `rolledBackFrom` (string or null, required)
- `steps` (array of object, required)
  - `steps[].name` (string, required): One of the known values (build, start_container, health_check, switch_traffic). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `steps[].status` (string, required): One of the known values (pending, running, succeeded, failed, skipped). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `steps[].startedAt` (string (date-time) or null, required)
  - `steps[].finishedAt` (string (date-time) or null, required)
- `failure` (object or null, required)
  - `failure.step` (string, required): One of the known values (build, start_container, health_check, switch_traffic). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `failure.kind` (string, required): One of the known values (cancelled, server_restarted, address_unavailable, proxy_unavailable, address_conflict, route_not_serving, certificate_not_issued, source_unavailable, source_too_large, disk_full, image_missing, out_of_memory, build_out_of_memory, build_timeout, no_build_method, package_manager_unavailable, lockfile_missing, lockfile_out_of_step, install_network, install_package_missing, build_script_missing, start_command_missing, compile_error, dockerfile_step_failed, port_in_use, missing_env_var, missing_module, start_command_not_found, exited_early, wrong_port, localhost_only, health_path_not_found, health_status_error, health_timeout, health_refused, unrecognised). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error. Default: `"unrecognised"`.
  - `failure.reason` (string, required)
  - `failure.lastLines` (array of string, required): The last lines of the failing step's log. Log content: empty (and `logsHidden` true) unless the caller may read logs: a member of the project, or a token with `logs:read`.
  - `failure.nextAction` (string, required)
  - `failure.command` (string or null, required): Default: `null`.
  - `failure.servingDeploymentId` (string or null, required): Default: `null`.
  - `failure.logsHidden` (boolean, required): Default: `false`.
- `envHash` (string or null, required): Default: `null`.
- `createdBy` (object, required)
  - `createdBy.type` ("user", required)
  - `createdBy.userId` (string or null, required)
  - `createdBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `startedAt` (string (date-time) or null, required)
- `finishedAt` (string (date-time) or null, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `github_error` (502), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/apps/<app>/sync" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: `camp apps sync`. MCP: `sync_from_git`.

#### `GET /v1/projects/{project}/apps/{app}/logs`

Recent log lines from the running app. Answers 409 (conflict) when nothing is running.

Operation id: `appsLogs`.

Access: A session, or a token with the `logs:read` scope. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.

Query:

- `tail` (integer): How many of the most recent lines. Default: `200`.
- `since` (string (date-time)): Only lines from this moment on (UTC, ISO 8601), inclusive: the line at exactly that moment is sent again, so a client that resumes from its last line's timestamp drops the repeat.

Answer (status 200):

- `lines` (array of object, required)
  - `lines[].timestamp` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `lines[].stream` (string, required): One of the known values (stdout, stderr, system). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `lines[].line` (string, required)
  - `lines[].step` (string or null, required): The deployment step this line belongs to; null for a line that belongs to none (the running app's own output).

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/apps/<app>/logs" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp logs`. MCP: `get_app_logs`.

#### `GET /v1/projects/{project}/apps/{app}/logs/stream`

Follow the running app's log live (server-sent events). Answers 409 (conflict) when nothing is running.

Operation id: `appsLogsStream`.

Access: A session, or a token with the `logs:read` scope. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.

Query:

- `since` (string (date-time)): Only lines from this moment on (UTC, ISO 8601), inclusive: the line at exactly that moment is sent again, so a client that resumes from its last line's timestamp drops the repeat.

Answer: a stream of server-sent events (`event:` name, then the JSON as `data:`); the last event is `end`.

Event `log`:

- `timestamp` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `stream` (string, required): One of the known values (stdout, stderr, system). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `line` (string, required)
- `step` (string or null, required): The deployment step this line belongs to; null for a line that belongs to none (the running app's own output).

Event `end`:

- `reason` (string, required): One of the known values (finished). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/apps/<app>/logs/stream" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp logs`. MCP: none.

#### `POST /v1/projects/{project}/apps/{app}/rollback`

Make a previous deployment live again without rebuilding. Returns the deployment now live, with a `note` when the app's saved settings differ from the ones that version runs with.

Operation id: `appsRollback`.

Access: A session, or a token with the `rollback` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.

Body (JSON):

- `deploymentId` (string): Defaults to the deployment that was live before the current one.

Answer (status 200):

- `id` (string, required)
- `organisationId` (string, required)
- `appId` (string, required)
- `environmentId` (string, required)
- `environmentKind` (string, required): One of the known values (production, preview). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `ref` (string, required)
- `commit` (object or null, required): Default: `null`.
  - `commit.sha` (string, required): The full commit sha.
  - `commit.message` (string, required): The first line of the commit message, cut at 200 characters.
  - `commit.author` (string or null, required): The author's GitHub login, else the name on the commit.
  - `commit.repository` (string, required): `owner/name` at the time of the deploy.
- `image` (string or null, required)
- `status` (string, required): One of the known values (queued, building, starting, checking, live, failed, superseded, cancelled). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `url` (string (uri) or null, required)
- `rolledBackFrom` (string or null, required)
- `steps` (array of object, required)
  - `steps[].name` (string, required): One of the known values (build, start_container, health_check, switch_traffic). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `steps[].status` (string, required): One of the known values (pending, running, succeeded, failed, skipped). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `steps[].startedAt` (string (date-time) or null, required)
  - `steps[].finishedAt` (string (date-time) or null, required)
- `failure` (object or null, required)
  - `failure.step` (string, required): One of the known values (build, start_container, health_check, switch_traffic). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `failure.kind` (string, required): One of the known values (cancelled, server_restarted, address_unavailable, proxy_unavailable, address_conflict, route_not_serving, certificate_not_issued, source_unavailable, source_too_large, disk_full, image_missing, out_of_memory, build_out_of_memory, build_timeout, no_build_method, package_manager_unavailable, lockfile_missing, lockfile_out_of_step, install_network, install_package_missing, build_script_missing, start_command_missing, compile_error, dockerfile_step_failed, port_in_use, missing_env_var, missing_module, start_command_not_found, exited_early, wrong_port, localhost_only, health_path_not_found, health_status_error, health_timeout, health_refused, unrecognised). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error. Default: `"unrecognised"`.
  - `failure.reason` (string, required)
  - `failure.lastLines` (array of string, required): The last lines of the failing step's log. Log content: empty (and `logsHidden` true) unless the caller may read logs: a member of the project, or a token with `logs:read`.
  - `failure.nextAction` (string, required)
  - `failure.command` (string or null, required): Default: `null`.
  - `failure.servingDeploymentId` (string or null, required): Default: `null`.
  - `failure.logsHidden` (boolean, required): Default: `false`.
- `envHash` (string or null, required): Default: `null`.
- `createdBy` (object, required)
  - `createdBy.type` ("user", required)
  - `createdBy.userId` (string or null, required)
  - `createdBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `startedAt` (string (date-time) or null, required)
- `finishedAt` (string (date-time) or null, required)
- `note` (string or null, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `rollback_target_unusable` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/apps/<app>/rollback" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: `camp rollback`. MCP: `rollback`.

## Uploads

#### `POST /v1/projects/{project}/apps/{app}/uploads`

Upload a source archive (.tar.gz) as multipart form data, field `file`. Deploy it with deploymentsCreate.

Operation id: `uploadsCreate`.

Access: A session, or a token with the `deploy` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.

Body: `multipart/form-data` with one file in the field `file`.

Answer (status 201):

- `id` (string, required)
- `organisationId` (string, required)
- `appId` (string, required)
- `sizeBytes` (integer, required)
- `fileCount` (integer, required)
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `upload_too_large` (413), `upload_unsafe` (422), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/apps/<app>/uploads" \
  -H "Authorization: Bearer $TOKEN" \
  -F file=@source.tar.gz
````

CLI: `camp deploy`. MCP: none.

## Deployments

#### `POST /v1/projects/{project}/apps/{app}/deployments`

Deploy a source archive: a new upload (`uploadId`), or the source of an earlier deployment of this app that is still kept (`fromDeploymentId`, a redeploy that rebuilds it with the app's current settings). Send exactly one. Returns at once with status queued; follow it with deploymentsGet or the log stream. A redeploy whose source is gone answers 409 `conflict`, reason `source_removed`.

Operation id: `deploymentsCreate`.

Access: A session, or a token with the `deploy` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.

Body (JSON):

- `uploadId` (string): A source upload of this app (uploadsCreate).
- `preview` (object): Deploy to this branch's preview environment instead of production. Previews use the preview variables and have their own address; production is untouched.
  - `preview.branch` (string, required): The branch, as given: its preview environment is made on the first deploy and keeps its own address.
- `fromDeploymentId` (string): An earlier deployment of this app whose source is still kept: it is built again with the app's settings as they are now. Retention keeps the sources of the live deployment, the ones that can still be rolled back to and the most recent failures.

Answer (status 202):

- `id` (string, required)
- `organisationId` (string, required)
- `appId` (string, required)
- `environmentId` (string, required)
- `environmentKind` (string, required): One of the known values (production, preview). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `ref` (string, required)
- `commit` (object or null, required): Default: `null`.
  - `commit.sha` (string, required): The full commit sha.
  - `commit.message` (string, required): The first line of the commit message, cut at 200 characters.
  - `commit.author` (string or null, required): The author's GitHub login, else the name on the commit.
  - `commit.repository` (string, required): `owner/name` at the time of the deploy.
- `image` (string or null, required)
- `status` (string, required): One of the known values (queued, building, starting, checking, live, failed, superseded, cancelled). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `url` (string (uri) or null, required)
- `rolledBackFrom` (string or null, required)
- `steps` (array of object, required)
  - `steps[].name` (string, required): One of the known values (build, start_container, health_check, switch_traffic). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `steps[].status` (string, required): One of the known values (pending, running, succeeded, failed, skipped). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `steps[].startedAt` (string (date-time) or null, required)
  - `steps[].finishedAt` (string (date-time) or null, required)
- `failure` (object or null, required)
  - `failure.step` (string, required): One of the known values (build, start_container, health_check, switch_traffic). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `failure.kind` (string, required): One of the known values (cancelled, server_restarted, address_unavailable, proxy_unavailable, address_conflict, route_not_serving, certificate_not_issued, source_unavailable, source_too_large, disk_full, image_missing, out_of_memory, build_out_of_memory, build_timeout, no_build_method, package_manager_unavailable, lockfile_missing, lockfile_out_of_step, install_network, install_package_missing, build_script_missing, start_command_missing, compile_error, dockerfile_step_failed, port_in_use, missing_env_var, missing_module, start_command_not_found, exited_early, wrong_port, localhost_only, health_path_not_found, health_status_error, health_timeout, health_refused, unrecognised). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error. Default: `"unrecognised"`.
  - `failure.reason` (string, required)
  - `failure.lastLines` (array of string, required): The last lines of the failing step's log. Log content: empty (and `logsHidden` true) unless the caller may read logs: a member of the project, or a token with `logs:read`.
  - `failure.nextAction` (string, required)
  - `failure.command` (string or null, required): Default: `null`.
  - `failure.servingDeploymentId` (string or null, required): Default: `null`.
  - `failure.logsHidden` (boolean, required): Default: `false`.
- `envHash` (string or null, required): Default: `null`.
- `createdBy` (object, required)
  - `createdBy.type` ("user", required)
  - `createdBy.userId` (string or null, required)
  - `createdBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `startedAt` (string (date-time) or null, required)
- `finishedAt` (string (date-time) or null, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/apps/<app>/deployments" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: `camp deploy`, `camp deployments redeploy`. MCP: `redeploy`, `deploy_folder`.

#### `GET /v1/projects/{project}/apps/{app}/deployments`

List an app's deployments, newest first. Failures carry no log lines for a caller who may not read logs (see deploymentsGet).

Operation id: `deploymentsList`.

Access: A session or any valid token. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.

Query:

- `limit` (integer): How many items to return, 1 to 100. Default: `50`.
- `cursor` (string): Opaque. Pass the previous page's `nextCursor` to get the next page; leave it out for the first.
- `status` ("queued" | "building" | "starting" | "checking" | "live" | "failed" | "superseded" | "cancelled"): Only deployments in this status.
- `environment` ("production" | "preview"): Only deployments of this kind of environment: production, or any preview.

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].organisationId` (string, required)
  - `items[].appId` (string, required)
  - `items[].environmentId` (string, required)
  - `items[].environmentKind` (string, required): One of the known values (production, preview). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `items[].ref` (string, required)
  - `items[].commit` (object or null, required): Default: `null`.
    - `items[].commit.sha` (string, required): The full commit sha.
    - `items[].commit.message` (string, required): The first line of the commit message, cut at 200 characters.
    - `items[].commit.author` (string or null, required): The author's GitHub login, else the name on the commit.
    - `items[].commit.repository` (string, required): `owner/name` at the time of the deploy.
  - `items[].image` (string or null, required)
  - `items[].status` (string, required): One of the known values (queued, building, starting, checking, live, failed, superseded, cancelled). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `items[].url` (string (uri) or null, required)
  - `items[].rolledBackFrom` (string or null, required)
  - `items[].steps` (array of object, required)
    - `items[].steps[].name` (string, required): One of the known values (build, start_container, health_check, switch_traffic). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
    - `items[].steps[].status` (string, required): One of the known values (pending, running, succeeded, failed, skipped). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
    - `items[].steps[].startedAt` (string (date-time) or null, required)
    - `items[].steps[].finishedAt` (string (date-time) or null, required)
  - `items[].failure` (object or null, required)
    - `items[].failure.step` (string, required): One of the known values (build, start_container, health_check, switch_traffic). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
    - `items[].failure.kind` (string, required): One of the known values (cancelled, server_restarted, address_unavailable, proxy_unavailable, address_conflict, route_not_serving, certificate_not_issued, source_unavailable, source_too_large, disk_full, image_missing, out_of_memory, build_out_of_memory, build_timeout, no_build_method, package_manager_unavailable, lockfile_missing, lockfile_out_of_step, install_network, install_package_missing, build_script_missing, start_command_missing, compile_error, dockerfile_step_failed, port_in_use, missing_env_var, missing_module, start_command_not_found, exited_early, wrong_port, localhost_only, health_path_not_found, health_status_error, health_timeout, health_refused, unrecognised). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error. Default: `"unrecognised"`.
    - `items[].failure.reason` (string, required)
    - `items[].failure.lastLines` (array of string, required): The last lines of the failing step's log. Log content: empty (and `logsHidden` true) unless the caller may read logs: a member of the project, or a token with `logs:read`.
    - `items[].failure.nextAction` (string, required)
    - `items[].failure.command` (string or null, required): Default: `null`.
    - `items[].failure.servingDeploymentId` (string or null, required): Default: `null`.
    - `items[].failure.logsHidden` (boolean, required): Default: `false`.
  - `items[].envHash` (string or null, required): Default: `null`.
  - `items[].createdBy` (object, required)
    - `items[].createdBy.type` ("user", required)
    - `items[].createdBy.userId` (string or null, required)
    - `items[].createdBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.
  - `items[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].startedAt` (string (date-time) or null, required)
  - `items[].finishedAt` (string (date-time) or null, required)
- `nextCursor` (string or null, required): Pass it as `cursor` to get the next page; null means this was the last.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/apps/<app>/deployments" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp deployments list`. MCP: `list_deployments`, `redeploy`.

#### `GET /v1/deployments/{deployment}`

Get a deployment. A failed one carries `failure`: the failing step, the last log lines and the next action. The log lines (and any log text quoted in `failure.reason`) are left out, with `failure.logsHidden` true, for a caller who may not read logs.

Operation id: `deploymentsGet`.

Access: A session or any valid token. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `deployment` (string, required): Deployment id.

Answer (status 200):

- `id` (string, required)
- `organisationId` (string, required)
- `appId` (string, required)
- `environmentId` (string, required)
- `environmentKind` (string, required): One of the known values (production, preview). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `ref` (string, required)
- `commit` (object or null, required): Default: `null`.
  - `commit.sha` (string, required): The full commit sha.
  - `commit.message` (string, required): The first line of the commit message, cut at 200 characters.
  - `commit.author` (string or null, required): The author's GitHub login, else the name on the commit.
  - `commit.repository` (string, required): `owner/name` at the time of the deploy.
- `image` (string or null, required)
- `status` (string, required): One of the known values (queued, building, starting, checking, live, failed, superseded, cancelled). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `url` (string (uri) or null, required)
- `rolledBackFrom` (string or null, required)
- `steps` (array of object, required)
  - `steps[].name` (string, required): One of the known values (build, start_container, health_check, switch_traffic). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `steps[].status` (string, required): One of the known values (pending, running, succeeded, failed, skipped). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `steps[].startedAt` (string (date-time) or null, required)
  - `steps[].finishedAt` (string (date-time) or null, required)
- `failure` (object or null, required)
  - `failure.step` (string, required): One of the known values (build, start_container, health_check, switch_traffic). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `failure.kind` (string, required): One of the known values (cancelled, server_restarted, address_unavailable, proxy_unavailable, address_conflict, route_not_serving, certificate_not_issued, source_unavailable, source_too_large, disk_full, image_missing, out_of_memory, build_out_of_memory, build_timeout, no_build_method, package_manager_unavailable, lockfile_missing, lockfile_out_of_step, install_network, install_package_missing, build_script_missing, start_command_missing, compile_error, dockerfile_step_failed, port_in_use, missing_env_var, missing_module, start_command_not_found, exited_early, wrong_port, localhost_only, health_path_not_found, health_status_error, health_timeout, health_refused, unrecognised). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error. Default: `"unrecognised"`.
  - `failure.reason` (string, required)
  - `failure.lastLines` (array of string, required): The last lines of the failing step's log. Log content: empty (and `logsHidden` true) unless the caller may read logs: a member of the project, or a token with `logs:read`.
  - `failure.nextAction` (string, required)
  - `failure.command` (string or null, required): Default: `null`.
  - `failure.servingDeploymentId` (string or null, required): Default: `null`.
  - `failure.logsHidden` (boolean, required): Default: `false`.
- `envHash` (string or null, required): Default: `null`.
- `createdBy` (object, required)
  - `createdBy.type` ("user", required)
  - `createdBy.userId` (string or null, required)
  - `createdBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `startedAt` (string (date-time) or null, required)
- `finishedAt` (string (date-time) or null, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/deployments/<deployment>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp deployments get`, `camp deployments redeploy`, `camp logs`. MCP: `get_deployment`.

#### `POST /v1/deployments/{deployment}/cancel`

Cancel a deployment that is still queued, building or starting. Traffic stays on the current version.

Operation id: `deploymentsCancel`.

Access: A session, or a token with the `deploy` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `deployment` (string, required): Deployment id.

Answer (status 200):

- `id` (string, required)
- `organisationId` (string, required)
- `appId` (string, required)
- `environmentId` (string, required)
- `environmentKind` (string, required): One of the known values (production, preview). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `ref` (string, required)
- `commit` (object or null, required): Default: `null`.
  - `commit.sha` (string, required): The full commit sha.
  - `commit.message` (string, required): The first line of the commit message, cut at 200 characters.
  - `commit.author` (string or null, required): The author's GitHub login, else the name on the commit.
  - `commit.repository` (string, required): `owner/name` at the time of the deploy.
- `image` (string or null, required)
- `status` (string, required): One of the known values (queued, building, starting, checking, live, failed, superseded, cancelled). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `url` (string (uri) or null, required)
- `rolledBackFrom` (string or null, required)
- `steps` (array of object, required)
  - `steps[].name` (string, required): One of the known values (build, start_container, health_check, switch_traffic). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `steps[].status` (string, required): One of the known values (pending, running, succeeded, failed, skipped). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `steps[].startedAt` (string (date-time) or null, required)
  - `steps[].finishedAt` (string (date-time) or null, required)
- `failure` (object or null, required)
  - `failure.step` (string, required): One of the known values (build, start_container, health_check, switch_traffic). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `failure.kind` (string, required): One of the known values (cancelled, server_restarted, address_unavailable, proxy_unavailable, address_conflict, route_not_serving, certificate_not_issued, source_unavailable, source_too_large, disk_full, image_missing, out_of_memory, build_out_of_memory, build_timeout, no_build_method, package_manager_unavailable, lockfile_missing, lockfile_out_of_step, install_network, install_package_missing, build_script_missing, start_command_missing, compile_error, dockerfile_step_failed, port_in_use, missing_env_var, missing_module, start_command_not_found, exited_early, wrong_port, localhost_only, health_path_not_found, health_status_error, health_timeout, health_refused, unrecognised). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error. Default: `"unrecognised"`.
  - `failure.reason` (string, required)
  - `failure.lastLines` (array of string, required): The last lines of the failing step's log. Log content: empty (and `logsHidden` true) unless the caller may read logs: a member of the project, or a token with `logs:read`.
  - `failure.nextAction` (string, required)
  - `failure.command` (string or null, required): Default: `null`.
  - `failure.servingDeploymentId` (string or null, required): Default: `null`.
  - `failure.logsHidden` (boolean, required): Default: `false`.
- `envHash` (string or null, required): Default: `null`.
- `createdBy` (object, required)
  - `createdBy.type` ("user", required)
  - `createdBy.userId` (string or null, required)
  - `createdBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `startedAt` (string (date-time) or null, required)
- `finishedAt` (string (date-time) or null, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/deployments/<deployment>/cancel" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp deployments cancel`. MCP: `cancel_deployment`.

#### `GET /v1/deployments/{deployment}/logs`

Recent build and deploy log lines for a deployment.

Operation id: `deploymentsLogs`.

Access: A session, or a token with the `logs:read` scope. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `deployment` (string, required): Deployment id.

Query:

- `tail` (integer): How many of the most recent lines. Default: `200`.
- `since` (string (date-time)): Only lines from this moment on (UTC, ISO 8601), inclusive: the line at exactly that moment is sent again, so a client that resumes from its last line's timestamp drops the repeat.

Answer (status 200):

- `lines` (array of object, required)
  - `lines[].timestamp` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `lines[].stream` (string, required): One of the known values (stdout, stderr, system). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `lines[].line` (string, required)
  - `lines[].step` (string or null, required): The deployment step this line belongs to; null for a line that belongs to none (the running app's own output).

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/deployments/<deployment>/logs" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp logs`. MCP: `get_build_logs`.

#### `GET /v1/deployments/{deployment}/logs/stream`

Follow a deployment's log live (server-sent events).

Operation id: `deploymentsLogsStream`.

Access: A session, or a token with the `logs:read` scope. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `deployment` (string, required): Deployment id.

Query:

- `since` (string (date-time)): Only lines from this moment on (UTC, ISO 8601), inclusive: the line at exactly that moment is sent again, so a client that resumes from its last line's timestamp drops the repeat.

Answer: a stream of server-sent events (`event:` name, then the JSON as `data:`); the last event is `end`.

Event `log`:

- `timestamp` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `stream` (string, required): One of the known values (stdout, stderr, system). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `line` (string, required)
- `step` (string or null, required): The deployment step this line belongs to; null for a line that belongs to none (the running app's own output).

Event `step`:

- `name` (string, required): One of the known values (build, start_container, health_check, switch_traffic). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `status` (string, required): One of the known values (pending, running, succeeded, failed, skipped). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `startedAt` (string (date-time) or null, required)
- `finishedAt` (string (date-time) or null, required)

Event `status`:

- `status` (string, required): One of the known values (queued, building, starting, checking, live, failed, superseded, cancelled). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `finishedAt` (string (date-time) or null, required)

Event `end`:

- `reason` (string, required): One of the known values (finished, failed, cancelled). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/deployments/<deployment>/logs/stream" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp logs`. MCP: none.

## Environment variables

#### `GET /v1/projects/{project}/apps/{app}/env/{kind}`

List an app's variables for one environment kind, by name (a preview list can hold a general variable and a branch's variable of the same name; `branch` tells them apart). Needs at least the developer role. A plain value is shown to anyone who may list. A secret's `value` is null unless the caller is an owner, a project admin, or holds `secrets:read`.

Operation id: `envList`.

Access: A session, or a token with the `deploy` scope. Role: `developer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.
- `kind` ("production" | "preview", required): `production`, or `preview` (applies to every preview of the app).

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].appId` (string, required)
  - `items[].kind` ("production" | "preview", required)
  - `items[].key` (string, required)
  - `items[].branch` (string or null, required): The git branch this variable is for. Null for a general variable. Only a preview variable has one: a preview of that branch gets this value in place of the general preview value of the same name.
  - `items[].value` (string or null, required): The value. Null for a secret the caller may not read: the variable exists, its value is hidden.
  - `items[].secret` (boolean, required): A secret is encrypted at rest and its value is returned only to an owner, a project admin, or a token with the scope `secrets:read`.
  - `items[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].updatedBy` (object, required): Who changed it last.
    - `items[].updatedBy.type` ("user", required)
    - `items[].updatedBy.userId` (string or null, required)
    - `items[].updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/apps/<app>/env/<kind>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp env list`. MCP: `list_env_vars`.

#### `POST /v1/projects/{project}/apps/{app}/env/{kind}`

Set one variable: create it, or replace the one with that name (and `branch`: a preview variable may be for one git branch, which wins over the general preview variable of the same name for that branch's preview). Developers may create and replace variables, secrets too: replacing a secret never shows its old value, and it stays secret unless `secret: false` is sent. Takes effect on the next deploy (see appliesOnNextDeploy).

Operation id: `envSet`.

Access: A session, or a token with the `deploy` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.
- `kind` ("production" | "preview", required): `production`, or `preview` (applies to every preview of the app).

Body (JSON):

- `key` (string, required)
- `value` (string, required)
- `branch` (string): Preview only: the git branch this variable is for. Leave out for a general variable. A preview of this branch gets this value; other previews get the general one.
- `secret` (boolean): Leave out to keep what the variable is now (a new one is plain).

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].appId` (string, required)
  - `items[].kind` ("production" | "preview", required)
  - `items[].key` (string, required)
  - `items[].branch` (string or null, required): The git branch this variable is for. Null for a general variable. Only a preview variable has one: a preview of that branch gets this value in place of the general preview value of the same name.
  - `items[].value` (string or null, required): The value. Null for a secret the caller may not read: the variable exists, its value is hidden.
  - `items[].secret` (boolean, required): A secret is encrypted at rest and its value is returned only to an owner, a project admin, or a token with the scope `secrets:read`.
  - `items[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].updatedBy` (object, required): Who changed it last.
    - `items[].updatedBy.type` ("user", required)
    - `items[].updatedBy.userId` (string or null, required)
    - `items[].updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.
- `appliesOnNextDeploy` (true, required)
- `note` (string, required): The sentence to show: the change takes effect on the next deploy.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/apps/<app>/env/<kind>" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"key":"<key>","value":"<value>"}'
````

CLI: `camp env set`. MCP: `set_env_vars`.

#### `PATCH /v1/projects/{project}/apps/{app}/env/{kind}`

Set several variables in one call, all or none (for importing a `.env` file). Variables not listed are kept. Same rules as envSet. Takes effect on the next deploy.

Operation id: `envSetMany`.

Access: A session, or a token with the `deploy` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.
- `kind` ("production" | "preview", required): `production`, or `preview` (applies to every preview of the app).

Body (JSON):

- `variables` (array of object, required)
  - `variables[].key` (string, required)
  - `variables[].value` (string, required)
  - `variables[].branch` (string): Preview only: the git branch this variable is for. Leave out for a general variable. A preview of this branch gets this value; other previews get the general one.
  - `variables[].secret` (boolean): Leave out to keep what the variable is now (a new one is plain).

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].appId` (string, required)
  - `items[].kind` ("production" | "preview", required)
  - `items[].key` (string, required)
  - `items[].branch` (string or null, required): The git branch this variable is for. Null for a general variable. Only a preview variable has one: a preview of that branch gets this value in place of the general preview value of the same name.
  - `items[].value` (string or null, required): The value. Null for a secret the caller may not read: the variable exists, its value is hidden.
  - `items[].secret` (boolean, required): A secret is encrypted at rest and its value is returned only to an owner, a project admin, or a token with the scope `secrets:read`.
  - `items[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].updatedBy` (object, required): Who changed it last.
    - `items[].updatedBy.type` ("user", required)
    - `items[].updatedBy.userId` (string or null, required)
    - `items[].updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.
- `appliesOnNextDeploy` (true, required)
- `note` (string, required): The sentence to show: the change takes effect on the next deploy.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X PATCH "$SERVER_URL/v1/projects/<project>/apps/<app>/env/<kind>" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"variables":[]}'
````

CLI: `camp env import`. MCP: `set_env_vars`.

#### `DELETE /v1/projects/{project}/apps/{app}/env/{kind}/{key}`

Delete one variable, the general one or (with `branch`) the one for that git branch. Deleting a secret needs a project admin, the owner, or a token with `secrets:read`. Takes effect on the next deploy.

Operation id: `envDelete`.

Access: A session, or a token with the `deploy` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.
- `kind` ("production" | "preview", required): `production`, or `preview` (applies to every preview of the app).
- `key` (string, required): The variable's name.

Query:

- `branch` (string): Delete the variable for this git branch. Leave out for the general variable of that name.

Answer (status 200):

- `id` (string, required)
- `key` (string, required)
- `branch` (string or null, required)
- `kind` ("production" | "preview", required)
- `deleted` (true, required)
- `appliesOnNextDeploy` (true, required)
- `note` (string, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/projects/<project>/apps/<app>/env/<kind>/<key>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp env rm`. MCP: `delete_env_var`.

#### `GET /v1/env/shared`

List the account's shared variables, by name. The owner sees all of them; anyone else sees those linked to a project they may see (and only those projects). A plain value is shown; a secret's `value` is always null.

Operation id: `envSharedList`.

Access: A session or any valid token. Role: no project role is needed (or the handler decides what you may see).

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].key` (string, required)
  - `items[].value` (string or null, required): The value of a plain variable. Always null for a secret: a shared secret's value is never returned.
  - `items[].secret` (boolean, required): A secret is encrypted at rest and never shown again, to anyone.
  - `items[].environments` (array of "production" | "preview", required): Where it applies: `production`, `preview` (every preview), or both.
  - `items[].projects` (array of object, required): The projects it is linked to. A caller who is not the owner sees only the ones they may see.
    - `items[].projects[].id` (string, required)
    - `items[].projects[].slug` (string, required)
    - `items[].projects[].name` (string, required)
  - `items[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].updatedBy` (object, required): Who changed it last.
    - `items[].updatedBy.type` ("user", required)
    - `items[].updatedBy.userId` (string or null, required)
    - `items[].updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/env/shared" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp env list`. MCP: `list_shared_env_vars`.

#### `POST /v1/env/shared`

Set one shared variable: create it, or replace the one with that name, with the environments it applies to and the projects it is linked to (which replace the current links). Owner only; a token needs the `deploy` scope and no project list. Takes effect on the next deploy of each linked app.

Operation id: `envSharedSet`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `key` (string, required)
- `value` (string): Leave out to keep the value of an existing variable (to change only where it applies). Required for a new one.
- `secret` (boolean): Leave out to keep what the variable is now (a new one is plain).
- `environments` (array of "production" | "preview", required)
- `projects` (array of string, required): The projects to link it to, by slug or id. Replaces the current links; an empty list unlinks it from every project.

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].key` (string, required)
  - `items[].value` (string or null, required): The value of a plain variable. Always null for a secret: a shared secret's value is never returned.
  - `items[].secret` (boolean, required): A secret is encrypted at rest and never shown again, to anyone.
  - `items[].environments` (array of "production" | "preview", required): Where it applies: `production`, `preview` (every preview), or both.
  - `items[].projects` (array of object, required): The projects it is linked to. A caller who is not the owner sees only the ones they may see.
    - `items[].projects[].id` (string, required)
    - `items[].projects[].slug` (string, required)
    - `items[].projects[].name` (string, required)
  - `items[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].updatedBy` (object, required): Who changed it last.
    - `items[].updatedBy.type` ("user", required)
    - `items[].updatedBy.userId` (string or null, required)
    - `items[].updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.
- `appliesOnNextDeploy` (true, required)
- `note` (string, required): The sentence to show: the change takes effect on the next deploy of each app.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/env/shared" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"key":"<key>","environments":[],"projects":[]}'
````

CLI: `camp env set`. MCP: `set_shared_env_vars`.

#### `PATCH /v1/env/shared`

Set several shared variables in one call, all or none (for importing a `.env` file). Variables not listed are kept. Same rules as envSharedSet.

Operation id: `envSharedSetMany`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `variables` (array of object, required)
  - `variables[].key` (string, required)
  - `variables[].value` (string): Leave out to keep the value of an existing variable (to change only where it applies). Required for a new one.
  - `variables[].secret` (boolean): Leave out to keep what the variable is now (a new one is plain).
  - `variables[].environments` (array of "production" | "preview", required)
  - `variables[].projects` (array of string, required): The projects to link it to, by slug or id. Replaces the current links; an empty list unlinks it from every project.

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].key` (string, required)
  - `items[].value` (string or null, required): The value of a plain variable. Always null for a secret: a shared secret's value is never returned.
  - `items[].secret` (boolean, required): A secret is encrypted at rest and never shown again, to anyone.
  - `items[].environments` (array of "production" | "preview", required): Where it applies: `production`, `preview` (every preview), or both.
  - `items[].projects` (array of object, required): The projects it is linked to. A caller who is not the owner sees only the ones they may see.
    - `items[].projects[].id` (string, required)
    - `items[].projects[].slug` (string, required)
    - `items[].projects[].name` (string, required)
  - `items[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].updatedBy` (object, required): Who changed it last.
    - `items[].updatedBy.type` ("user", required)
    - `items[].updatedBy.userId` (string or null, required)
    - `items[].updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.
- `appliesOnNextDeploy` (true, required)
- `note` (string, required): The sentence to show: the change takes effect on the next deploy of each app.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X PATCH "$SERVER_URL/v1/env/shared" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"variables":[]}'
````

CLI: `camp env import`. MCP: `set_shared_env_vars`.

#### `DELETE /v1/env/shared/{key}`

Delete a shared variable and its links. Owner only. Apps keep it until their next deploy.

Operation id: `envSharedDelete`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `key` (string, required): The variable's name.

Answer (status 200):

- `id` (string, required)
- `key` (string, required)
- `deleted` (true, required)
- `appliesOnNextDeploy` (true, required)
- `note` (string, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/env/shared/<key>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp env rm`. MCP: `delete_shared_env_var`.

## GitHub

#### `POST /v1/github/manifest/start`

Start registering this server's own GitHub App (owner only, a signed-in person). Returns the GitHub address to POST to, the manifest and a single-use `state` for the signed-in owner; the dashboard sends them as a form. Needs a public https address and no existing connection. `next` (a path on this server) is where the browser returns after GitHub's install screen.

Operation id: `githubManifestStart`.

Access: A signed-in person only; tokens are refused. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `organisation` (string): A GitHub organisation to register the app under. Leave out for the owner's personal account.
- `next` (string): Where the browser goes after GitHub's install screen: a path on this server, for example `/new`. Defaults to `/`.

Answer (status 200):

- `postUrl` (string, required): The GitHub address the browser POSTs the form to, `state` included.
- `formField` ("manifest", required): The form field that carries the manifest.
- `manifest` (object, required): The GitHub App manifest, to send as the value of `formField`: JSON text.
- `state` (string, required): Single use, valid for ten minutes, bound to the signed-in owner. GitHub brings it back to the callback.
- `expiresAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `validation_failed` (400), `conflict` (409), `github_needs_https` (422), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/github/manifest/start" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: none. MCP: none.

#### `POST /v1/github/install/start`

Install the connected GitHub App on another account or organisation: issues a single-use `state` (half an hour, bound to the caller) and returns GitHub's install address carrying it. Open the address in a browser signed in to this server as the same person; only an install finished there is recorded. The app must be public on GitHub for an organisation to install it. Needs the owner or a project admin, and for a token the `deploy` scope.

Operation id: `githubInstallStart`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `next` (string): Where the browser goes after GitHub's install screen: a path on this server. Defaults to `/`.

Answer (status 200):

- `installUrl` (string, required): GitHub's page for installing the app on an account or organisation, with this server's single-use `state`. Open it in a browser signed in to this server as the same person.
- `expiresAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `note` (string, required): What to know before using it: the app must be public on GitHub for an organisation to install it.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/github/install/start" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: `camp github install`. MCP: `start_github_install`.

#### `GET /v1/github/connection`

Whether GitHub is connected, the app's address and its installations (the accounts it is installed on, each with its avatar and its settings page on GitHub). Never a key or secret.

Operation id: `githubStatus`.

Access: A session or any valid token. Role: no project role is needed (or the handler decides what you may see).

Answer (status 200):

- `connected` (boolean, required)
- `needsHttps` (boolean, required): True when this server's public address is not https, which GitHub needs: connecting is refused until it is.
- `connection` (object or null, required): Null when GitHub is not connected.
  - `connection.id` (string, required)
  - `connection.appId` (string, required): GitHub's id of the app.
  - `connection.slug` (string, required)
  - `connection.name` (string, required)
  - `connection.htmlUrl` (string, required): The app's page on GitHub.
  - `connection.settingsUrl` (string, required): Where the app is changed or deleted on GitHub.
  - `connection.installUrl` (string, required): Where the app is installed on an account or more repositories.
  - `connection.webhookUrl` (string, required): Where GitHub sends events.
  - `connection.createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `installations` (array of object, required)
  - `installations[].id` (string, required)
  - `installations[].installationId` (integer, required): GitHub's id of the installation.
  - `installations[].account` (object, required): Where the app is installed.
    - `installations[].account.login` (string, required)
    - `installations[].account.type` (string, required): `User` or `Organization`.
    - `installations[].account.avatarUrl` (string, required): The account's picture on GitHub.
  - `installations[].settingsUrl` (string, required): The installation's page on GitHub: add or remove repositories, or uninstall.
  - `installations[].repositorySelection` ("all" | "selected", required): `all`: every repository of the account, including later ones. `selected`: the ones chosen on GitHub.
  - `installations[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/github/connection" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp github status`, `camp github repos`. MCP: `github_status`.

#### `GET /v1/github/repositories`

The repositories the connection can see, across every installation, newest push first. `q` searches the name (any case), `installation` keeps one account's. Paged: pass `nextCursor` back as `cursor`. Needs the owner or a project admin.

Operation id: `githubRepositories`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Query:

- `q` (string): Keep the repositories whose name contains this text, in any case.
- `installation` (integer): Only the repositories of this installation (an account): `installationId` of an item, or of an entry of `githubStatus`.
- `limit` (integer): How many items to return, 1 to 100. Default: `50`.
- `cursor` (string): Opaque. Pass the previous page's `nextCursor` to get the next page; leave it out for the first.

Answer (status 200):

- `items` (array of object, required): Newest push first.
  - `items[].id` (integer, required)
  - `items[].fullName` (string, required): `owner/name`.
  - `items[].private` (boolean, required)
  - `items[].defaultBranch` (string, required)
  - `items[].htmlUrl` (string, required)
  - `items[].installationId` (integer, required): The installation that reaches it.
  - `items[].name` (string, required): The repository's name without the owner.
  - `items[].owner` (object, required)
    - `items[].owner.login` (string, required)
    - `items[].owner.type` (string, required): `User` or `Organization`.
    - `items[].owner.avatarUrl` (string, required)
  - `items[].pushedAt` (string (date-time) or null, required): The last push to any branch, as GitHub reports it (UTC with milliseconds). Null for a repository never pushed to.
- `nextCursor` (string or null, required): Pass it as `cursor` to get the next page; null means this was the last.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `github_error` (502), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/github/repositories" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp github repos`. MCP: `list_github_repositories`.

#### `GET /v1/github/branches`

The branches of a repository the connection can see: the default branch first, then the others by name. Paged. Needs the owner or a project admin.

Operation id: `githubBranches`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Query:

- `repository` (string, required): The repository as `owner/name`. It must be one this server's GitHub App can see.
- `installation` (integer): The installation that reaches it (`installationId` of an item of the repository list). Left out, it is looked up, which is slower.
- `limit` (integer): How many items to return, 1 to 100. Default: `50`.
- `cursor` (string): Opaque. Pass the previous page's `nextCursor` to get the next page; leave it out for the first.

Answer (status 200):

- `items` (array of object, required): The default branch first, then the others by name. A page after the first can hold one fewer than `limit` (the default branch is skipped where it falls).
  - `items[].name` (string, required)
  - `items[].default` (boolean, required): True for the repository's default branch, which is listed first.
- `nextCursor` (string or null, required): Pass it as `cursor` to get the next page; null means this was the last.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `github_error` (502), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/github/branches?repository=%3Crepository%3E" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: none. MCP: `list_github_branches`.

#### `GET /v1/github/inspect`

Read a repository (a branch or commit, and a root directory in it) without cloning it, and say what it is: the framework, the folders worth offering as root directory in a monorepo, whether a Dockerfile will be used, the package manager, and the install, build and start commands and port worth putting in the settings (null where the build's own default is right). Needs the owner or a project admin.

Operation id: `githubInspect`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Query:

- `repository` (string, required): The repository as `owner/name`. It must be one this server's GitHub App can see.
- `installation` (integer): The installation that reaches it (`installationId` of an item of the repository list). Left out, it is looked up, which is slower.
- `ref` (string): A branch name or commit. Defaults to the repository's default branch.
- `rootDirectory` (string): The folder to look at, relative to the repository root. Defaults to the top (`.`).

Answer (status 200):

- `repository` (string, required): `owner/name`.
- `ref` (string, required): The branch or commit that was read.
- `rootDirectory` (string, required): The folder that was inspected (`.` is the repository root).
- `framework` ("nextjs" | "vite" | "react" | "remix" | "astro" | "sveltekit" | "nuxt" | "node", required)
- `frameworkName` (string, required): For display, for example `Next.js` or `Python (Django)`.
- `rootDirectories` (array of object, required): Folders that look like apps (a monorepo), each with its own detection; empty when the repository has one app at the top. At most 20.
  - `rootDirectories[].path` (string, required): Relative to the repository root, with / between folders.
  - `rootDirectories[].framework` ("nextjs" | "vite" | "react" | "remix" | "astro" | "sveltekit" | "nuxt" | "node", required)
  - `rootDirectories[].frameworkName` (string, required)
- `hasDockerfile` (boolean, required): A Dockerfile in `rootDirectory`: the build uses it and ignores the commands.
- `packageManager` ("npm" | "pnpm" | "yarn" | "bun" or null, required): From the lockfile; null when there is none or this is not a Node.js app.
- `installCommand` (string or null, required): What to put in the install command, or null when the build's own default is right.
- `buildCommand` (string or null, required)
- `startCommand` (string or null, required)
- `port` (integer or null, required): The port the app listens on when that can be told (a Dockerfile's EXPOSE, a script's --port); null: leave the default.
- `services` (array of object, required): Databases and buckets the app needs, from its compose file, env example and dependencies. Pass the ones to create back to the import as `services`.
  - `services[].kind` ("postgres" | "redis" | "bucket", required)
  - `services[].variable` (string, required): Postgres and Redis: the variable to attach it as, the one the app already uses. A bucket: the prefix of its variables (`S3` gives S3_ENDPOINT, S3_BUCKET ...).
  - `services[].extensions` (array of "vector", required): Postgres extensions the app needs, for example `vector` when it uses pgvector.
  - `services[].because` (array of string, required): What in the repository says so, as sentences to show.
- `variables` (array of object, required): Variables the app expects, from its env example and its framework, each with where its value comes from. Services' own variables and PORT are left out.
  - `variables[].key` (string, required)
  - `variables[].source` ("generate" | "appUrl" | "default" | "provide", required): `generate`: a random secret made at import. `appUrl`: the app's own address. `default`: `value` as given. `provide`: the person's to give; `value` is the example's, if it is one worth offering.
  - `variables[].value` (string or null, required)
  - `variables[].secret` (boolean, required): Store it as a secret.
  - `variables[].because` (string, required)
- `notes` (array of string, required): Sentences to show next to the settings: why a command is left empty, a missing lockfile, what was not read, what the app needs that Basecamp does not run.
- `truncated` (boolean, required): True when the repository is so large that GitHub cut its file list short: root directories may be missing.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `github_error` (502), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/github/inspect?repository=%3Crepository%3E" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp apps import`. MCP: `inspect_github_repository`.

#### `DELETE /v1/github/connection`

Remove the connection and its installations from this server (owner only, a signed-in person). The app itself stays on GitHub until it is deleted there; the answer says where.

Operation id: `githubDisconnect`.

Access: A signed-in person only; tokens are refused. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Answer (status 200):

- `id` (string, required)
- `deleted` (true, required)
- `settingsUrl` (string, required): The app's settings on GitHub.
- `note` (string, required): The sentence to show: the app itself still exists on GitHub until it is deleted there.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `not_found` (404), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/github/connection" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: none. MCP: none.

## Domains

#### `GET /v1/projects/{project}/apps/{app}/domains`

List an app's custom domains, each with its status and the DNS record to create.

Operation id: `domainsList`.

Access: A session or any valid token. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].appId` (string, required)
  - `items[].hostname` (string, required)
  - `items[].status` (string, required): `pending` until the name has been checked to point at this server (the server checks on its own, or verify it by hand); then `verified`, and it serves the app's live version.
  - `items[].record` (object, required): The DNS record to create at your DNS provider: an A record to the server's IPv4 address.
    - `items[].record.type` ("A" | "CNAME", required)
    - `items[].record.name` (string, required): The name the record is created for.
    - `items[].record.value` (string, required): What the record points to.
  - `items[].alternative` (object or null, required): Where the name is a subdomain and the server has a domain: a CNAME to the app's automatic address, which also works and follows the server if its address changes. Null otherwise.
    - `items[].alternative.type` ("A" | "CNAME", required)
    - `items[].alternative.name` (string, required): The name the record is created for.
    - `items[].alternative.value` (string, required): What the record points to.
  - `items[].url` (string, required): Where the app answers once verified: https when the server is in domain mode (a certificate is requested on its own), plain http when it is not.
  - `items[].branch` (string or null, required): The git branch whose preview this domain serves (Vercel's Git branch setting): it routes to that branch's live deployment, follows each new deploy of the branch, and has no route while the branch has nothing live. Null: it serves production.
  - `items[].redirect` (object or null, required): Null when the domain serves the app; otherwise where every request to it is sent, by the proxy, without reaching the app.
    - `items[].redirect.to` (string, required): The domain visitors are sent to: another domain of this app that serves it.
    - `items[].redirect.status` (301 | 302 | 307 | 308, required): The HTTP status of the redirect: 301 or 308 are permanent, 302 or 307 temporary; 307 and 308 keep the request's method.
  - `items[].check` (object or null, required): The last DNS check of this name, by the server or by hand. Null before the first.
    - `items[].check.at` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
    - `items[].check.passed` (boolean, required): Whether the name pointed at this server.
    - `items[].check.found` (array of string, required): What DNS answered, for example `A 203.0.113.5`; empty when there was no answer.
    - `items[].check.message` (string, required): In words: what was found and, when it was wrong, the record to fix.
  - `items[].misconfiguredSince` (string (date-time) or null, required): When it went wrong, UTC with milliseconds. Set when the domain is verified but its DNS no longer points at this server ("Invalid configuration"): it keeps serving from its route, and the owner is notified once. Null when it is right, and while it is pending.
  - `items[].dns` (object or null, required): Set when the name's zone is managed in Basecamp (a DNS connection holds it): the zone, the provider and how many records Basecamp made for the domain. Null otherwise.
    - `items[].dns.zone` (string, required): The managed zone the name is in: the longest one that matches.
    - `items[].dns.provider` (string, required): One of the known values (digitalocean, porkbun, cloudflare). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
    - `items[].dns.connection` (string, required): The name of the DNS connection.
    - `items[].dns.records` (integer, required): How many records Basecamp made for this domain. Removing the domain offers to remove these, and never any other.
  - `items[].verifiedAt` (string (date-time) or null, required)
  - `items[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/apps/<app>/domains" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp domains list`. MCP: `list_domains`.

#### `GET /v1/domains`

List the custom domains of every project you can reach (or of one, with `project`), each with its project, app, environment, DNS status, certificate state and when it was added. To add, verify or remove one, use the app's domain routes.

Operation id: `domainsListAll`.

Access: A session or any valid token. Role: no project role is needed (or the handler decides what you may see).

Query:

- `project` (string): Only this project's domains (slug or id).

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].hostname` (string, required)
  - `items[].project` (object, required)
    - `items[].project.id` (string, required)
    - `items[].project.slug` (string, required)
    - `items[].project.name` (string, required)
  - `items[].app` (object, required)
    - `items[].app.id` (string, required)
    - `items[].app.slug` (string, required)
    - `items[].app.name` (string, required)
  - `items[].environment` ("production" | "preview", required): `production`, or `preview` for a domain set to a git branch (see `branch`).
  - `items[].branch` (string or null, required): The branch whose preview the domain serves; null for production.
  - `items[].status` (string, required): The DNS state: `pending` until the name points at this server, then `verified`.
  - `items[].redirect` (object or null, required): Null when the domain serves the app; otherwise where it sends visitors.
    - `items[].redirect.to` (string, required): The domain visitors are sent to: another domain of this app that serves it.
    - `items[].redirect.status` (301 | 302 | 307 | 308, required): The HTTP status of the redirect: 301 or 308 are permanent, 302 or 307 temporary; 307 and 308 keep the request's method.
  - `items[].certificate` ("none" | "pending" | "managed", required): `pending` until the domain is verified; `managed` once it is, when the server gets certificates on its own (a domain, or an IP address with TLS); `none` when the server serves plain http.
  - `items[].url` (string, required)
  - `items[].check` (object or null, required): The last DNS check of this name, by the server or by hand. Null before the first.
    - `items[].check.at` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
    - `items[].check.passed` (boolean, required): Whether the name pointed at this server.
    - `items[].check.found` (array of string, required): What DNS answered, for example `A 203.0.113.5`; empty when there was no answer.
    - `items[].check.message` (string, required): In words: what was found and, when it was wrong, the record to fix.
  - `items[].misconfiguredSince` (string (date-time) or null, required): When it went wrong, UTC with milliseconds. Set when the domain is verified but its DNS no longer points at this server ("Invalid configuration"): it keeps serving from its route, and the owner is notified once. Null when it is right, and while it is pending.
  - `items[].dns` (object or null, required): Set when the name's zone is managed in Basecamp (a DNS connection holds it): the zone, the provider and how many records Basecamp made for the domain. Null otherwise.
    - `items[].dns.zone` (string, required): The managed zone the name is in: the longest one that matches.
    - `items[].dns.provider` (string, required): One of the known values (digitalocean, porkbun, cloudflare). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
    - `items[].dns.connection` (string, required): The name of the DNS connection.
    - `items[].dns.records` (integer, required): How many records Basecamp made for this domain. Removing the domain offers to remove these, and never any other.
  - `items[].verifiedAt` (string (date-time) or null, required)
  - `items[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/domains" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp domains list`. MCP: `list_all_domains`.

#### `POST /v1/projects/{project}/apps/{app}/domains`

Add a custom domain to an app's production environment. It starts `pending`: the answer holds the DNS record to create. A name belongs to one app. When the name's zone is managed in Basecamp the DNS record is created at the provider too (`dnsRecord`; the answer's `dnsRecords` says what happened, and a provider failure is a warning, not a failure of the add). With `redirectTo` it redirects to another domain of the app instead of serving it; with `pair` the apex and its www are added together, one redirecting to the other. Needs a project admin and the `domains` scope.

Operation id: `domainsAdd`.

Access: A session, or a token with the `domains` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.

Body (JSON):

- `hostname` (string, required): The name to serve the app on, for example shop.example.com, or a wildcard such as *.example.com (every name one label below example.com: it needs a wildcard DNS record, each name gets a certificate on its first visit, and a domain added on its own wins over it). Lowercase ASCII; no IP address. A wildcard can redirect but cannot be redirected to, and has no www pair.
- `redirectTo` (string): Redirect this name to another domain of the app instead of serving the app. That domain must already be added and serve the app (not itself redirect).
- `redirectStatus` (301 | 302 | 307 | 308): The redirect's HTTP status (default 308). Only with redirectTo, or a pair that redirects.
- `branch` (string or null): Serve this git branch's preview instead of production (null or omitted: production). Both halves of a pair get it. A redirect must be in the same environment as its target. For an app from GitHub, a branch the repository does not have (and with no preview yet) is added anyway: the answer's `warning` says so.
- `dnsRecord` (boolean): Create the DNS record at the provider when the name's zone is managed in Basecamp (a DNS connection holds it): A to this server for a name or an apex, `*` for a wildcard, both names for a www pair. Default true there, and nothing otherwise. A record the zone already has with the right value is kept; one with another value (or a CNAME at the name) is reported and left unless `replaceDnsRecord` is set. Only the account owner changes DNS.
- `replaceDnsRecord` (boolean): Replace what the name already has at the provider (another A or AAAA, a CNAME) with the record this domain needs. Default false: those are reported in `dnsRecords.conflicts` and left.
- `pair` ("apex-to-www" | "www-to-apex" | "both"): For an apex (example.com) or its www: add the other half too, in the same call. `apex-to-www` makes the apex redirect to www (Vercel's default), `www-to-apex` the reverse, `both` serves the app on both. Not with redirectTo.

Answer (status 201):

- `id` (string, required)
- `appId` (string, required)
- `hostname` (string, required)
- `status` (string, required): `pending` until the name has been checked to point at this server (the server checks on its own, or verify it by hand); then `verified`, and it serves the app's live version.
- `record` (object, required): The DNS record to create at your DNS provider: an A record to the server's IPv4 address.
  - `record.type` ("A" | "CNAME", required)
  - `record.name` (string, required): The name the record is created for.
  - `record.value` (string, required): What the record points to.
- `alternative` (object or null, required): Where the name is a subdomain and the server has a domain: a CNAME to the app's automatic address, which also works and follows the server if its address changes. Null otherwise.
  - `alternative.type` ("A" | "CNAME", required)
  - `alternative.name` (string, required): The name the record is created for.
  - `alternative.value` (string, required): What the record points to.
- `url` (string, required): Where the app answers once verified: https when the server is in domain mode (a certificate is requested on its own), plain http when it is not.
- `branch` (string or null, required): The git branch whose preview this domain serves (Vercel's Git branch setting): it routes to that branch's live deployment, follows each new deploy of the branch, and has no route while the branch has nothing live. Null: it serves production.
- `redirect` (object or null, required): Null when the domain serves the app; otherwise where every request to it is sent, by the proxy, without reaching the app.
  - `redirect.to` (string, required): The domain visitors are sent to: another domain of this app that serves it.
  - `redirect.status` (301 | 302 | 307 | 308, required): The HTTP status of the redirect: 301 or 308 are permanent, 302 or 307 temporary; 307 and 308 keep the request's method.
- `check` (object or null, required): The last DNS check of this name, by the server or by hand. Null before the first.
  - `check.at` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `check.passed` (boolean, required): Whether the name pointed at this server.
  - `check.found` (array of string, required): What DNS answered, for example `A 203.0.113.5`; empty when there was no answer.
  - `check.message` (string, required): In words: what was found and, when it was wrong, the record to fix.
- `misconfiguredSince` (string (date-time) or null, required): When it went wrong, UTC with milliseconds. Set when the domain is verified but its DNS no longer points at this server ("Invalid configuration"): it keeps serving from its route, and the owner is notified once. Null when it is right, and while it is pending.
- `dns` (object or null, required): Set when the name's zone is managed in Basecamp (a DNS connection holds it): the zone, the provider and how many records Basecamp made for the domain. Null otherwise.
  - `dns.zone` (string, required): The managed zone the name is in: the longest one that matches.
  - `dns.provider` (string, required): One of the known values (digitalocean, porkbun, cloudflare). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `dns.connection` (string, required): The name of the DNS connection.
  - `dns.records` (integer, required): How many records Basecamp made for this domain. Removing the domain offers to remove these, and never any other.
- `verifiedAt` (string (date-time) or null, required)
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `companion` (object or null, required): With `pair`: the other half of the www pair, added in the same call. Null otherwise.
  - `companion.id` (string, required)
  - `companion.appId` (string, required)
  - `companion.hostname` (string, required)
  - `companion.status` (string, required): `pending` until the name has been checked to point at this server (the server checks on its own, or verify it by hand); then `verified`, and it serves the app's live version.
  - `companion.record` (object, required): The DNS record to create at your DNS provider: an A record to the server's IPv4 address.
    - `companion.record.type` ("A" | "CNAME", required)
    - `companion.record.name` (string, required): The name the record is created for.
    - `companion.record.value` (string, required): What the record points to.
  - `companion.alternative` (object or null, required): Where the name is a subdomain and the server has a domain: a CNAME to the app's automatic address, which also works and follows the server if its address changes. Null otherwise.
    - `companion.alternative.type` ("A" | "CNAME", required)
    - `companion.alternative.name` (string, required): The name the record is created for.
    - `companion.alternative.value` (string, required): What the record points to.
  - `companion.url` (string, required): Where the app answers once verified: https when the server is in domain mode (a certificate is requested on its own), plain http when it is not.
  - `companion.branch` (string or null, required): The git branch whose preview this domain serves (Vercel's Git branch setting): it routes to that branch's live deployment, follows each new deploy of the branch, and has no route while the branch has nothing live. Null: it serves production.
  - `companion.redirect` (object or null, required): Null when the domain serves the app; otherwise where every request to it is sent, by the proxy, without reaching the app.
    - `companion.redirect.to` (string, required): The domain visitors are sent to: another domain of this app that serves it.
    - `companion.redirect.status` (301 | 302 | 307 | 308, required): The HTTP status of the redirect: 301 or 308 are permanent, 302 or 307 temporary; 307 and 308 keep the request's method.
  - `companion.check` (object or null, required): The last DNS check of this name, by the server or by hand. Null before the first.
    - `companion.check.at` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
    - `companion.check.passed` (boolean, required): Whether the name pointed at this server.
    - `companion.check.found` (array of string, required): What DNS answered, for example `A 203.0.113.5`; empty when there was no answer.
    - `companion.check.message` (string, required): In words: what was found and, when it was wrong, the record to fix.
  - `companion.misconfiguredSince` (string (date-time) or null, required): When it went wrong, UTC with milliseconds. Set when the domain is verified but its DNS no longer points at this server ("Invalid configuration"): it keeps serving from its route, and the owner is notified once. Null when it is right, and while it is pending.
  - `companion.dns` (object or null, required): Set when the name's zone is managed in Basecamp (a DNS connection holds it): the zone, the provider and how many records Basecamp made for the domain. Null otherwise.
    - `companion.dns.zone` (string, required): The managed zone the name is in: the longest one that matches.
    - `companion.dns.provider` (string, required): One of the known values (digitalocean, porkbun, cloudflare). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
    - `companion.dns.connection` (string, required): The name of the DNS connection.
    - `companion.dns.records` (integer, required): How many records Basecamp made for this domain. Removing the domain offers to remove these, and never any other.
  - `companion.verifiedAt` (string (date-time) or null, required)
  - `companion.createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `warning` (string or null, required): A note when the domain is set to a branch that is not in the app's GitHub repository and has no preview yet (the branch may be created later, so the domain is kept). Null when there is nothing to say, and when GitHub could not be asked.
- `dnsRecords` (object or null, required): What happened at the DNS provider when the name's zone is managed here and records were asked for; null when it is not, or `dnsRecord` was false.
  - `dnsRecords.zone` (string, required)
  - `dnsRecords.provider` (string, required): One of the known values (digitalocean, porkbun, cloudflare). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `dnsRecords.created` (array of object, required): Records made at the provider and remembered for these domains.
    - `dnsRecords.created[].name` (string, required): The whole name the record is at, for example www.example.com.
    - `dnsRecords.created[].type` (string, required)
    - `dnsRecords.created[].value` (string, required)
  - `dnsRecords.kept` (array of object, required): Records the zone already had with the right value: left alone and not remembered, so removing the domain does not remove them.
    - `dnsRecords.kept[].name` (string, required): The whole name the record is at, for example www.example.com.
    - `dnsRecords.kept[].type` (string, required)
    - `dnsRecords.kept[].value` (string, required)
  - `dnsRecords.replaced` (array of object, required): Records that were there with another value and were replaced because `replaceDnsRecord` was set.
    - `dnsRecords.replaced[].name` (string, required): The whole name the record is at, for example www.example.com.
    - `dnsRecords.replaced[].type` (string, required)
    - `dnsRecords.replaced[].value` (string, required)
    - `dnsRecords.replaced[].was` (array of string, required): What was at the name, for example `A 198.51.100.4`; deleted for it.
  - `dnsRecords.conflicts` (array of object, required): Records not made because the name already has others; each is the record that was wanted. Set `replaceDnsRecord` to replace what is there.
    - `dnsRecords.conflicts[].name` (string, required): The whole name the record is at, for example www.example.com.
    - `dnsRecords.conflicts[].type` (string, required)
    - `dnsRecords.conflicts[].value` (string, required)
    - `dnsRecords.conflicts[].found` (array of string, required): What is at the name, for example `CNAME example.github.io`.
  - `dnsRecords.warning` (string or null, required): Why records were not made, or not all of them: the provider refused, or only the account owner may change DNS. The domain is added all the same.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/apps/<app>/domains" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"hostname":"<hostname>"}'
````

CLI: `camp domains add`. MCP: `add_domain`.

#### `POST /v1/projects/{project}/apps/{app}/domains/{domain}/verify`

Check from the server that the name points at it. On a pass the domain becomes `verified`, serves the app's live version and gets a certificate; on a miss it stays `pending` and the answer says what DNS returned and what was expected. Safe to repeat.

Operation id: `domainsVerify`.

Access: A session, or a token with the `domains` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.
- `domain` (string, required): The domain name, for example shop.example.com (its id also works).

Answer (status 200):

- `domain` (object, required)
  - `domain.id` (string, required)
  - `domain.appId` (string, required)
  - `domain.hostname` (string, required)
  - `domain.status` (string, required): `pending` until the name has been checked to point at this server (the server checks on its own, or verify it by hand); then `verified`, and it serves the app's live version.
  - `domain.record` (object, required): The DNS record to create at your DNS provider: an A record to the server's IPv4 address.
    - `domain.record.type` ("A" | "CNAME", required)
    - `domain.record.name` (string, required): The name the record is created for.
    - `domain.record.value` (string, required): What the record points to.
  - `domain.alternative` (object or null, required): Where the name is a subdomain and the server has a domain: a CNAME to the app's automatic address, which also works and follows the server if its address changes. Null otherwise.
    - `domain.alternative.type` ("A" | "CNAME", required)
    - `domain.alternative.name` (string, required): The name the record is created for.
    - `domain.alternative.value` (string, required): What the record points to.
  - `domain.url` (string, required): Where the app answers once verified: https when the server is in domain mode (a certificate is requested on its own), plain http when it is not.
  - `domain.branch` (string or null, required): The git branch whose preview this domain serves (Vercel's Git branch setting): it routes to that branch's live deployment, follows each new deploy of the branch, and has no route while the branch has nothing live. Null: it serves production.
  - `domain.redirect` (object or null, required): Null when the domain serves the app; otherwise where every request to it is sent, by the proxy, without reaching the app.
    - `domain.redirect.to` (string, required): The domain visitors are sent to: another domain of this app that serves it.
    - `domain.redirect.status` (301 | 302 | 307 | 308, required): The HTTP status of the redirect: 301 or 308 are permanent, 302 or 307 temporary; 307 and 308 keep the request's method.
  - `domain.check` (object or null, required): The last DNS check of this name, by the server or by hand. Null before the first.
    - `domain.check.at` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
    - `domain.check.passed` (boolean, required): Whether the name pointed at this server.
    - `domain.check.found` (array of string, required): What DNS answered, for example `A 203.0.113.5`; empty when there was no answer.
    - `domain.check.message` (string, required): In words: what was found and, when it was wrong, the record to fix.
  - `domain.misconfiguredSince` (string (date-time) or null, required): When it went wrong, UTC with milliseconds. Set when the domain is verified but its DNS no longer points at this server ("Invalid configuration"): it keeps serving from its route, and the owner is notified once. Null when it is right, and while it is pending.
  - `domain.dns` (object or null, required): Set when the name's zone is managed in Basecamp (a DNS connection holds it): the zone, the provider and how many records Basecamp made for the domain. Null otherwise.
    - `domain.dns.zone` (string, required): The managed zone the name is in: the longest one that matches.
    - `domain.dns.provider` (string, required): One of the known values (digitalocean, porkbun, cloudflare). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
    - `domain.dns.connection` (string, required): The name of the DNS connection.
    - `domain.dns.records` (integer, required): How many records Basecamp made for this domain. Removing the domain offers to remove these, and never any other.
  - `domain.verifiedAt` (string (date-time) or null, required)
  - `domain.createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `check` (object, required)
  - `check.passed` (boolean, required)
  - `check.expected` (string, required): What the check wanted to find, in words.
  - `check.found` (array of string, required): What DNS answered, for example `A 203.0.113.5`; empty when there was no answer.
  - `check.message` (string, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/apps/<app>/domains/<domain>/verify" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp domains verify`. MCP: `verify_domain`.

#### `PATCH /v1/projects/{project}/apps/{app}/domains/{domain}`

Change what a domain does: serve the app, or redirect to another domain of the same app (301, 302, 307 or 308, 308 by default; the path and query are kept). The target must serve the app and not redirect itself, and a domain others redirect to cannot become a redirect. Needs a project admin and the `domains` scope.

Operation id: `domainsUpdate`.

Access: A session, or a token with the `domains` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.
- `domain` (string, required): The domain name, for example shop.example.com (its id also works).

Body (JSON):

- `redirectTo` (string or null): Redirect to this other domain of the app, or null to serve the app again. Omit to keep the current one.
- `redirectStatus` (301 | 302 | 307 | 308): The redirect's HTTP status. Omit to keep it (a new redirect gets 308).
- `branch` (string or null): Serve this git branch's preview, or null for production. Omit to keep the current one. For an app from GitHub, a branch the repository does not have (and with no preview yet) is accepted: the answer's `warning` says so.

Answer (status 200):

- `id` (string, required)
- `appId` (string, required)
- `hostname` (string, required)
- `status` (string, required): `pending` until the name has been checked to point at this server (the server checks on its own, or verify it by hand); then `verified`, and it serves the app's live version.
- `record` (object, required): The DNS record to create at your DNS provider: an A record to the server's IPv4 address.
  - `record.type` ("A" | "CNAME", required)
  - `record.name` (string, required): The name the record is created for.
  - `record.value` (string, required): What the record points to.
- `alternative` (object or null, required): Where the name is a subdomain and the server has a domain: a CNAME to the app's automatic address, which also works and follows the server if its address changes. Null otherwise.
  - `alternative.type` ("A" | "CNAME", required)
  - `alternative.name` (string, required): The name the record is created for.
  - `alternative.value` (string, required): What the record points to.
- `url` (string, required): Where the app answers once verified: https when the server is in domain mode (a certificate is requested on its own), plain http when it is not.
- `branch` (string or null, required): The git branch whose preview this domain serves (Vercel's Git branch setting): it routes to that branch's live deployment, follows each new deploy of the branch, and has no route while the branch has nothing live. Null: it serves production.
- `redirect` (object or null, required): Null when the domain serves the app; otherwise where every request to it is sent, by the proxy, without reaching the app.
  - `redirect.to` (string, required): The domain visitors are sent to: another domain of this app that serves it.
  - `redirect.status` (301 | 302 | 307 | 308, required): The HTTP status of the redirect: 301 or 308 are permanent, 302 or 307 temporary; 307 and 308 keep the request's method.
- `check` (object or null, required): The last DNS check of this name, by the server or by hand. Null before the first.
  - `check.at` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `check.passed` (boolean, required): Whether the name pointed at this server.
  - `check.found` (array of string, required): What DNS answered, for example `A 203.0.113.5`; empty when there was no answer.
  - `check.message` (string, required): In words: what was found and, when it was wrong, the record to fix.
- `misconfiguredSince` (string (date-time) or null, required): When it went wrong, UTC with milliseconds. Set when the domain is verified but its DNS no longer points at this server ("Invalid configuration"): it keeps serving from its route, and the owner is notified once. Null when it is right, and while it is pending.
- `dns` (object or null, required): Set when the name's zone is managed in Basecamp (a DNS connection holds it): the zone, the provider and how many records Basecamp made for the domain. Null otherwise.
  - `dns.zone` (string, required): The managed zone the name is in: the longest one that matches.
  - `dns.provider` (string, required): One of the known values (digitalocean, porkbun, cloudflare). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `dns.connection` (string, required): The name of the DNS connection.
  - `dns.records` (integer, required): How many records Basecamp made for this domain. Removing the domain offers to remove these, and never any other.
- `verifiedAt` (string (date-time) or null, required)
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `warning` (string or null, required): A note when the domain is set to a branch that is not in the app's GitHub repository and has no preview yet (the branch may be created later, so the domain is kept). Null when there is nothing to say, and when GitHub could not be asked.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X PATCH "$SERVER_URL/v1/projects/<project>/apps/<app>/domains/<domain>" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: `camp domains update`. MCP: `update_domain`.

#### `DELETE /v1/projects/{project}/apps/{app}/domains/{domain}`

Remove a custom domain: it stops answering at once. The app's automatic address is not affected. A domain that other domains redirect to is refused, naming them. The DNS records Basecamp made for it at the provider are deleted too (`dnsRecords=false` keeps them); one changed at the provider since is left, with a note.

Operation id: `domainsRemove`.

Access: A session, or a token with the `domains` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.
- `domain` (string, required): The domain name, for example shop.example.com (its id also works).

Query:

- `dnsRecords` (boolean): Also delete the DNS records Basecamp made for the domain (default true). Records it did not make are never deleted.

Answer (status 200):

- `id` (string, required)
- `deleted` (true, required)
- `dns` (object or null, required): What happened to the records Basecamp made for the domain; null when it made none, or `dnsRecords` was false.
  - `dns.removed` (array of object, required): Records deleted at the provider.
    - `dns.removed[].name` (string, required): The whole name the record is at, for example www.example.com.
    - `dns.removed[].type` (string, required)
    - `dns.removed[].value` (string, required)
  - `dns.left` (array of object, required): Records Basecamp made and left: changed at the provider since, or the provider could not be reached.
    - `dns.left[].name` (string, required): The whole name the record is at, for example www.example.com.
    - `dns.left[].type` (string, required)
    - `dns.left[].value` (string, required)
    - `dns.left[].why` (string, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/projects/<project>/apps/<app>/domains/<domain>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp domains rm`. MCP: `remove_domain`.

#### `GET /v1/projects/{project}/apps/{app}/domains/dns-check`

Before or after adding a domain: whether a connected DNS provider holds the name's zone, and what is at the name now. Each name comes back `missing` (Basecamp can make the record), `right`, `conflict` (other records are there: ask before replacing them), `unmanaged` or `unreadable`. When the name is in none of the zones Basecamp knows, the providers are asked again, so a zone added there since is found. Changes nothing. Only the account owner reads DNS connections.

Operation id: `domainsDnsCheck`.

Access: A session, or a token with the `domains` scope. Role: owner only.

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.

Query:

- `hostname` (string, required): The domain name, for example shop.example.com or *.example.com.
- `pair` (boolean): Also check its apex or www half (example.com and www.example.com), as adding with `pair` would.

Answer (status 200):

- `items` (array of object, required): One per name asked about: the name, then its apex or www half when `pair` is set.
  - `items[].hostname` (string, required)
  - `items[].state` (string, required): `missing`: the zone is managed here and has no record at the name, or only Porkbun's parking record (`found`, which is replaced without asking), so Basecamp can make it. `right`: the record is already there. `conflict`: the name has other records (`found`), which are only replaced when asked. `unmanaged`: no connected zone can change the name (`note` says why when a provider holds the zone but does not answer for it). `unreadable`: the provider could not be asked (`note`).
  - `items[].zone` (string or null, required): The connected zone that holds the name, or null.
  - `items[].provider` (string or null, required)
  - `items[].connection` (string or null, required): The name of the DNS connection that holds the zone.
  - `items[].record` (object, required): The record the name needs: an A record to this server's IPv4 address.
    - `items[].record.name` (string, required): The whole name the record is at, for example www.example.com.
    - `items[].record.type` (string, required)
    - `items[].record.value` (string, required)
  - `items[].found` (array of string, required): Other A, AAAA, CNAME or ALIAS records at the name now, for example `A 76.76.21.21` or a parked domain's `ALIAS uixie.porkbun.com`. Replacing deletes these.
  - `items[].note` (string or null, required): Why the name is unmanaged or unreadable; for a parked name, that Porkbun's parking record is replaced without asking. Null otherwise.
- `checkedAt` (string (date-time), required): When the zones were last read from the providers, UTC with milliseconds. The list is read again when a name is in none of them.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/apps/<app>/domains/dns-check?hostname=%3Chostname%3E" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp domains dns-check`. MCP: `check_domain_dns`.

#### `POST /v1/projects/{project}/apps/{app}/domains/{domain}/dns-record`

Make an added domain's A record at the connected DNS provider that holds its zone: for a domain added before its zone was connected, or one whose name had other records. Other A, AAAA, CNAME or ALIAS records at the name are left alone and reported unless `replace` is set; then they are deleted. The domain is checked right after. Only the account owner changes DNS.

Operation id: `domainsDnsRecord`.

Access: A session, or a token with the `domains` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.
- `domain` (string, required): The domain name, for example shop.example.com (its id also works).

Body (JSON):

- `replace` (boolean): Delete the other A, AAAA, CNAME or ALIAS records at the name (they are listed in the answer) and make the A record. A CNAME or ALIAS is deleted before the A record is made, since nothing may sit beside it, and is put back if the A record is refused. Without it, a name that has others is left alone and reported in `conflicts`.

Answer (status 200):

- `domain` (object, required): The domain, checked once right after a record was made or found right.
  - `domain.id` (string, required)
  - `domain.appId` (string, required)
  - `domain.hostname` (string, required)
  - `domain.status` (string, required): `pending` until the name has been checked to point at this server (the server checks on its own, or verify it by hand); then `verified`, and it serves the app's live version.
  - `domain.record` (object, required): The DNS record to create at your DNS provider: an A record to the server's IPv4 address.
    - `domain.record.type` ("A" | "CNAME", required)
    - `domain.record.name` (string, required): The name the record is created for.
    - `domain.record.value` (string, required): What the record points to.
  - `domain.alternative` (object or null, required): Where the name is a subdomain and the server has a domain: a CNAME to the app's automatic address, which also works and follows the server if its address changes. Null otherwise.
    - `domain.alternative.type` ("A" | "CNAME", required)
    - `domain.alternative.name` (string, required): The name the record is created for.
    - `domain.alternative.value` (string, required): What the record points to.
  - `domain.url` (string, required): Where the app answers once verified: https when the server is in domain mode (a certificate is requested on its own), plain http when it is not.
  - `domain.branch` (string or null, required): The git branch whose preview this domain serves (Vercel's Git branch setting): it routes to that branch's live deployment, follows each new deploy of the branch, and has no route while the branch has nothing live. Null: it serves production.
  - `domain.redirect` (object or null, required): Null when the domain serves the app; otherwise where every request to it is sent, by the proxy, without reaching the app.
    - `domain.redirect.to` (string, required): The domain visitors are sent to: another domain of this app that serves it.
    - `domain.redirect.status` (301 | 302 | 307 | 308, required): The HTTP status of the redirect: 301 or 308 are permanent, 302 or 307 temporary; 307 and 308 keep the request's method.
  - `domain.check` (object or null, required): The last DNS check of this name, by the server or by hand. Null before the first.
    - `domain.check.at` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
    - `domain.check.passed` (boolean, required): Whether the name pointed at this server.
    - `domain.check.found` (array of string, required): What DNS answered, for example `A 203.0.113.5`; empty when there was no answer.
    - `domain.check.message` (string, required): In words: what was found and, when it was wrong, the record to fix.
  - `domain.misconfiguredSince` (string (date-time) or null, required): When it went wrong, UTC with milliseconds. Set when the domain is verified but its DNS no longer points at this server ("Invalid configuration"): it keeps serving from its route, and the owner is notified once. Null when it is right, and while it is pending.
  - `domain.dns` (object or null, required): Set when the name's zone is managed in Basecamp (a DNS connection holds it): the zone, the provider and how many records Basecamp made for the domain. Null otherwise.
    - `domain.dns.zone` (string, required): The managed zone the name is in: the longest one that matches.
    - `domain.dns.provider` (string, required): One of the known values (digitalocean, porkbun, cloudflare). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
    - `domain.dns.connection` (string, required): The name of the DNS connection.
    - `domain.dns.records` (integer, required): How many records Basecamp made for this domain. Removing the domain offers to remove these, and never any other.
  - `domain.verifiedAt` (string (date-time) or null, required)
  - `domain.createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `dnsRecords` (object, required)
  - `dnsRecords.zone` (string, required)
  - `dnsRecords.provider` (string, required): One of the known values (digitalocean, porkbun, cloudflare). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `dnsRecords.created` (array of object, required): Records made at the provider and remembered for these domains.
    - `dnsRecords.created[].name` (string, required): The whole name the record is at, for example www.example.com.
    - `dnsRecords.created[].type` (string, required)
    - `dnsRecords.created[].value` (string, required)
  - `dnsRecords.kept` (array of object, required): Records the zone already had with the right value: left alone and not remembered, so removing the domain does not remove them.
    - `dnsRecords.kept[].name` (string, required): The whole name the record is at, for example www.example.com.
    - `dnsRecords.kept[].type` (string, required)
    - `dnsRecords.kept[].value` (string, required)
  - `dnsRecords.replaced` (array of object, required): Records that were there with another value and were replaced because `replaceDnsRecord` was set.
    - `dnsRecords.replaced[].name` (string, required): The whole name the record is at, for example www.example.com.
    - `dnsRecords.replaced[].type` (string, required)
    - `dnsRecords.replaced[].value` (string, required)
    - `dnsRecords.replaced[].was` (array of string, required): What was at the name, for example `A 198.51.100.4`; deleted for it.
  - `dnsRecords.conflicts` (array of object, required): Records not made because the name already has others; each is the record that was wanted. Set `replaceDnsRecord` to replace what is there.
    - `dnsRecords.conflicts[].name` (string, required): The whole name the record is at, for example www.example.com.
    - `dnsRecords.conflicts[].type` (string, required)
    - `dnsRecords.conflicts[].value` (string, required)
    - `dnsRecords.conflicts[].found` (array of string, required): What is at the name, for example `CNAME example.github.io`.
  - `dnsRecords.warning` (string or null, required): Why records were not made, or not all of them: the provider refused, or only the account owner may change DNS. The domain is added all the same.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/apps/<app>/domains/<domain>/dns-record" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: `camp domains dns-record`. MCP: `set_domain_dns_record`.

## Environments

#### `GET /v1/projects/{project}/apps/{app}/environments`

List an app's environments: production, then one preview per branch that was deployed, each with its branch, its address while it is live, its live deployment and when it last changed.

Operation id: `environmentsList`.

Access: A session or any valid token. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].organisationId` (string, required)
  - `items[].appId` (string, required)
  - `items[].kind` ("production" | "preview", required)
  - `items[].branch` (string or null, required)
  - `items[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].url` (string or null, required): Where it answers now; null while it has no live deployment.
  - `items[].liveDeploymentId` (string or null, required)
  - `items[].updatedAt` (string (date-time), required): When its newest deployment was created, else when the environment was. UTC with milliseconds, for example 2026-12-03T10:00:00.123Z.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/apps/<app>/environments" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp previews list`, `camp previews rm`. MCP: `list_environments`.

#### `DELETE /v1/projects/{project}/apps/{app}/environments/{environment}`

Remove a preview environment: its containers, route, images, logs and sources, its deployments and the environment itself. Production is untouched and cannot be removed here (delete the app). The preview's address stops answering at once. A developer may do it; a token needs the `deploy` scope.

Operation id: `environmentsRemove`.

Access: A session, or a token with the `deploy` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.
- `environment` (string, required): The environment's id (environmentsList). A branch name can hold slashes, so it is not a path segment.

Answer (status 200):

- `id` (string, required)
- `deleted` (true, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/projects/<project>/apps/<app>/environments/<environment>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp previews rm`. MCP: `remove_preview`.

## Audit

#### `GET /v1/audit`

List audit events, newest first. The owner sees every event, with the caller's address; a project admin sees the events of their projects, without addresses; anyone else is refused (`role_too_low`). Events about no project (setup, tokens, GitHub) are the owner's alone. A token needs the elevated scope `audit:read`, and sees no more than the person it belongs to and its project list allow.

Operation id: `auditList`.

Access: A session, or a token with the `audit:read` scope. Role: no project role is needed (or the handler decides what you may see).

Query:

- `limit` (integer): How many items to return, 1 to 100. Default: `50`.
- `cursor` (string): Opaque. Pass the previous page's `nextCursor` to get the next page; leave it out for the first.
- `project` (string): Only events of this project (id or slug).
- `actorType` ("user" | "token" | "server"): Who acted: a signed-in person, a token, or the server-only admin command.
- `actorUser` (string): Only events by this person, including through their tokens.
- `actorToken` (string): Only events by this token.
- `action` (string): One action, for example `deployment.create`, or a prefix ending in a dot, for example `deployment.`.
- `targetType` (string): Only events about this kind of thing, for example `app`.
- `targetId` (string): Only events about this id.
- `since` (string (date-time)): Only events at or after this moment (UTC, ISO 8601).
- `until` (string (date-time)): Only events before this moment (UTC, ISO 8601).

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].organisationId` (string, required)
  - `items[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].actor` (object, required)
    - `items[].actor.type` ("user", required)
    - `items[].actor.userId` (string or null, required)
    - `items[].actor.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.
  - `items[].origin` (string, required): One of the known values (api, server). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `items[].action` (string, required)
  - `items[].project` (object or null, required): The project the event is about; null for organisation-wide events (setup, tokens, GitHub).
    - `items[].project.id` (string, required)
    - `items[].project.slug` (string or null, required): Null once the project was deleted: the event keeps its id.
  - `items[].target` (object or null, required)
    - `items[].target.type` (string, required)
    - `items[].target.id` (string, required)
    - `items[].target.label` (string or null, required): A name taken from the event's detail, when it has one.
  - `items[].detail` (object, required): What changed, as recorded. Secret-looking keys were dropped when it was written.
  - `items[].ip` (string or null, required): The caller's address. Only the owner sees it; null for anyone else.
- `nextCursor` (string or null, required): Pass it as `cursor` to get the next page; null means this was the last.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/audit" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp audit`. MCP: `list_audit_events`.

## Cron jobs

#### `GET /v1/projects/{project}/apps/{app}/cron`

List an app's cron jobs, each with its next run and its latest run. A viewer may read.

Operation id: `cronList`.

Access: A session or any valid token. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].appId` (string, required)
  - `items[].schedule` (string, required)
  - `items[].timeZone` (string, required)
  - `items[].path` (string, required)
  - `items[].enabled` (boolean, required)
  - `items[].source` (string, required): One of the known values (api, vercel.json). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `items[].timeoutSeconds` (integer, required)
  - `items[].nextRunAt` (string (date-time) or null, required): When it runs next, UTC with milliseconds. Null while the job is disabled.
  - `items[].lastRun` (object or null, required): The latest run of any kind, or null before the first.
    - `items[].lastRun.id` (string, required)
    - `items[].lastRun.jobId` (string, required)
    - `items[].lastRun.scheduledFor` (string (date-time), required): The time the schedule called for (UTC with milliseconds). For a run now, when it was asked for.
    - `items[].lastRun.startedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
    - `items[].lastRun.finishedAt` (string (date-time) or null, required): When it ended, UTC with milliseconds. Null while the run is in progress.
    - `items[].lastRun.durationMs` (integer or null, required)
    - `items[].lastRun.statusCode` (integer or null, required): What the app answered; null when it did not (a network error, a timeout, a run that was skipped or missed).
    - `items[].lastRun.outcome` (string, required): `succeeded` (a 2xx answer), `failed` (any other answer, or the app could not be reached), `timed_out`, `skipped` (not called: the previous run was still going, or the app has no live version) or `missed` (the server was not running when it was due; nothing is made up afterwards).
    - `items[].lastRun.error` (string or null, required): A short sentence saying why, for every outcome but `succeeded`. Never the app's answer.
    - `items[].lastRun.trigger` (string, required): One of the known values (schedule, manual). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `items[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].updatedBy` (object, required): Who changed it last.
    - `items[].updatedBy.type` ("user", required)
    - `items[].updatedBy.userId` (string or null, required)
    - `items[].updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.
- `limit` (integer, required): The most jobs an app may have.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/apps/<app>/cron" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp cron list`. MCP: `list_cron_jobs`.

#### `POST /v1/projects/{project}/apps/{app}/cron`

Create a cron job: on the schedule, the server calls the path on the app's live production version with GET and `Authorization: Bearer <CRON_SECRET>`. At most 20 per app. Needs the developer role. The app's first job makes its secret; it reaches the app with its next deploy.

Operation id: `cronCreate`.

Access: A session, or a token with the `deploy` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.

Body (JSON):

- `schedule` (string, required): Five fields, `minute hour day-of-month month day-of-week`, for example `*/15 * * * *`. Numbers, ranges, steps, lists, month and day names, and @hourly @daily @weekly @monthly @yearly.
- `timeZone` (string): An IANA time zone, for example Europe/London. The schedule is read on that zone's clock. Default: `"UTC"`.
- `path` (string, required): The path the app is called on, with GET: it starts with /. A query string is allowed. Not a full address.
- `enabled` (boolean): Default: `true`.
- `timeoutSeconds` (integer): How long a call may take, 1 to 300 seconds. Default: `60`.

Answer (status 201):

- `id` (string, required)
- `appId` (string, required)
- `schedule` (string, required)
- `timeZone` (string, required)
- `path` (string, required)
- `enabled` (boolean, required)
- `source` (string, required): One of the known values (api, vercel.json). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `timeoutSeconds` (integer, required)
- `nextRunAt` (string (date-time) or null, required): When it runs next, UTC with milliseconds. Null while the job is disabled.
- `lastRun` (object or null, required): The latest run of any kind, or null before the first.
  - `lastRun.id` (string, required)
  - `lastRun.jobId` (string, required)
  - `lastRun.scheduledFor` (string (date-time), required): The time the schedule called for (UTC with milliseconds). For a run now, when it was asked for.
  - `lastRun.startedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `lastRun.finishedAt` (string (date-time) or null, required): When it ended, UTC with milliseconds. Null while the run is in progress.
  - `lastRun.durationMs` (integer or null, required)
  - `lastRun.statusCode` (integer or null, required): What the app answered; null when it did not (a network error, a timeout, a run that was skipped or missed).
  - `lastRun.outcome` (string, required): `succeeded` (a 2xx answer), `failed` (any other answer, or the app could not be reached), `timed_out`, `skipped` (not called: the previous run was still going, or the app has no live version) or `missed` (the server was not running when it was due; nothing is made up afterwards).
  - `lastRun.error` (string or null, required): A short sentence saying why, for every outcome but `succeeded`. Never the app's answer.
  - `lastRun.trigger` (string, required): One of the known values (schedule, manual). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedBy` (object, required): Who changed it last.
  - `updatedBy.type` ("user", required)
  - `updatedBy.userId` (string or null, required)
  - `updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.
- `note` (string or null, required): Set when the app does not have its CRON_SECRET yet: the first job of an app makes the secret, and it reaches the app with its next deploy.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/apps/<app>/cron" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"schedule":"<schedule>","path":"<path>"}'
````

CLI: `camp cron add`. MCP: `create_cron_job`.

#### `PATCH /v1/projects/{project}/apps/{app}/cron/{job}`

Change a cron job's schedule, time zone, path, timeout, or turn it on or off. Needs the developer role. Changing the schedule or turning it on works out the next run from now.

Operation id: `cronUpdate`.

Access: A session, or a token with the `deploy` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.
- `job` (string, required): The cron job's id, `crn_...`.

Body (JSON):

- `schedule` (string): Five fields, `minute hour day-of-month month day-of-week`, for example `*/15 * * * *`. Numbers, ranges, steps, lists, month and day names, and @hourly @daily @weekly @monthly @yearly.
- `timeZone` (string): An IANA time zone, for example Europe/London. The schedule is read on that zone's clock.
- `path` (string): The path the app is called on, with GET: it starts with /. A query string is allowed. Not a full address.
- `enabled` (boolean)
- `timeoutSeconds` (integer): How long a call may take, 1 to 300 seconds.

Answer (status 200):

- `id` (string, required)
- `appId` (string, required)
- `schedule` (string, required)
- `timeZone` (string, required)
- `path` (string, required)
- `enabled` (boolean, required)
- `source` (string, required): One of the known values (api, vercel.json). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `timeoutSeconds` (integer, required)
- `nextRunAt` (string (date-time) or null, required): When it runs next, UTC with milliseconds. Null while the job is disabled.
- `lastRun` (object or null, required): The latest run of any kind, or null before the first.
  - `lastRun.id` (string, required)
  - `lastRun.jobId` (string, required)
  - `lastRun.scheduledFor` (string (date-time), required): The time the schedule called for (UTC with milliseconds). For a run now, when it was asked for.
  - `lastRun.startedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `lastRun.finishedAt` (string (date-time) or null, required): When it ended, UTC with milliseconds. Null while the run is in progress.
  - `lastRun.durationMs` (integer or null, required)
  - `lastRun.statusCode` (integer or null, required): What the app answered; null when it did not (a network error, a timeout, a run that was skipped or missed).
  - `lastRun.outcome` (string, required): `succeeded` (a 2xx answer), `failed` (any other answer, or the app could not be reached), `timed_out`, `skipped` (not called: the previous run was still going, or the app has no live version) or `missed` (the server was not running when it was due; nothing is made up afterwards).
  - `lastRun.error` (string or null, required): A short sentence saying why, for every outcome but `succeeded`. Never the app's answer.
  - `lastRun.trigger` (string, required): One of the known values (schedule, manual). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedBy` (object, required): Who changed it last.
  - `updatedBy.type` ("user", required)
  - `updatedBy.userId` (string or null, required)
  - `updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.
- `note` (string or null, required): Set when the app does not have its CRON_SECRET yet: the first job of an app makes the secret, and it reaches the app with its next deploy.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X PATCH "$SERVER_URL/v1/projects/<project>/apps/<app>/cron/<job>" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: `camp cron update`. MCP: `update_cron_job`.

#### `DELETE /v1/projects/{project}/apps/{app}/cron/{job}`

Delete a cron job and its run history. A call already in progress is not stopped. Needs the developer role.

Operation id: `cronDelete`.

Access: A session, or a token with the `deploy` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.
- `job` (string, required): The cron job's id, `crn_...`.

Answer (status 200):

- `id` (string, required)
- `deleted` (true, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/projects/<project>/apps/<app>/cron/<job>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp cron rm`. MCP: `delete_cron_job`.

#### `POST /v1/projects/{project}/apps/{app}/cron/{job}/run`

Call the job now, once, whether or not it is enabled. Answers 202 with the run, which is `running` until the app answers: read it with cronRuns. If the previous run is still going, or the app has no live version, the run is recorded as `skipped` and says why. Needs the developer role.

Operation id: `cronRun`.

Access: A session, or a token with the `deploy` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.
- `job` (string, required): The cron job's id, `crn_...`.

Answer (status 202):

- `id` (string, required)
- `jobId` (string, required)
- `scheduledFor` (string (date-time), required): The time the schedule called for (UTC with milliseconds). For a run now, when it was asked for.
- `startedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `finishedAt` (string (date-time) or null, required): When it ended, UTC with milliseconds. Null while the run is in progress.
- `durationMs` (integer or null, required)
- `statusCode` (integer or null, required): What the app answered; null when it did not (a network error, a timeout, a run that was skipped or missed).
- `outcome` (string, required): `succeeded` (a 2xx answer), `failed` (any other answer, or the app could not be reached), `timed_out`, `skipped` (not called: the previous run was still going, or the app has no live version) or `missed` (the server was not running when it was due; nothing is made up afterwards).
- `error` (string or null, required): A short sentence saying why, for every outcome but `succeeded`. Never the app's answer.
- `trigger` (string, required): One of the known values (schedule, manual). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/apps/<app>/cron/<job>/run" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp cron run`. MCP: `run_cron_job`.

#### `GET /v1/projects/{project}/apps/{app}/cron/{job}/runs`

A job's runs, newest first, kept for 30 days. A viewer may read.

Operation id: `cronRuns`.

Access: A session or any valid token. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.
- `job` (string, required): The cron job's id, `crn_...`.

Query:

- `limit` (integer): How many items to return, 1 to 100. Default: `50`.
- `cursor` (string): Opaque. Pass the previous page's `nextCursor` to get the next page; leave it out for the first.

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].jobId` (string, required)
  - `items[].scheduledFor` (string (date-time), required): The time the schedule called for (UTC with milliseconds). For a run now, when it was asked for.
  - `items[].startedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].finishedAt` (string (date-time) or null, required): When it ended, UTC with milliseconds. Null while the run is in progress.
  - `items[].durationMs` (integer or null, required)
  - `items[].statusCode` (integer or null, required): What the app answered; null when it did not (a network error, a timeout, a run that was skipped or missed).
  - `items[].outcome` (string, required): `succeeded` (a 2xx answer), `failed` (any other answer, or the app could not be reached), `timed_out`, `skipped` (not called: the previous run was still going, or the app has no live version) or `missed` (the server was not running when it was due; nothing is made up afterwards).
  - `items[].error` (string or null, required): A short sentence saying why, for every outcome but `succeeded`. Never the app's answer.
  - `items[].trigger` (string, required): One of the known values (schedule, manual). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `nextCursor` (string or null, required): Pass it as `cursor` to get the next page; null means this was the last.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/apps/<app>/cron/<job>/runs" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp cron runs`. MCP: `list_cron_runs`.

#### `GET /v1/projects/{project}/apps/{app}/cron/secret`

Show the app's cron secret (its `CRON_SECRET`). Needs a project admin, the owner, or a token with `secrets:read`. Not found until the app has had a cron job. Recorded in the audit log.

Operation id: `cronSecretGet`.

Access: A session, or a token with the `secrets:read` scope. Role: `admin` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.

Answer (status 200):

- `secret` (string, required): The value the app finds in CRON_SECRET and checks the `Authorization: Bearer` header against.
- `overriddenByVariable` (boolean, required): True when the app has its own variable named CRON_SECRET for production: that value reaches the app, and the platform sends it.
- `note` (string, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/apps/<app>/cron/secret" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp cron secret`. MCP: none.

#### `POST /v1/projects/{project}/apps/{app}/cron/secret/rotate`

Make a new cron secret. The running version keeps the old one, and the platform keeps sending that one, until the app is deployed again: the new value reaches `CRON_SECRET` with the next deploy. Needs a project admin, the owner, or a token with `secrets:read`.

Operation id: `cronSecretRotate`.

Access: A session, or a token with the `secrets:read` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.

Answer (status 200):

- `secret` (string, required): The value the app finds in CRON_SECRET and checks the `Authorization: Bearer` header against.
- `overriddenByVariable` (boolean, required): True when the app has its own variable named CRON_SECRET for production: that value reaches the app, and the platform sends it.
- `note` (string, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/apps/<app>/cron/secret/rotate" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp cron secret`. MCP: none.

## Feature flags

#### `GET /v1/projects/{project}/flags`

List a project's flags with their settings in each environment. Archived flags are left out unless asked for. A viewer may read; a token needs `flags:read`.

Operation id: `flagsList`.

Access: A session, or a token with the `flags:read` scope. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.

Query:

- `archived` (boolean): Also list archived flags.

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].organisationId` (string, required)
  - `items[].projectId` (string, required)
  - `items[].slug` (string, required): What the app asks for, for example `new-checkout`. Lowercase letters, digits, dashes and underscores. Unique in the project.
  - `items[].description` (string, required)
  - `items[].type` (string, required): One of the known values (boolean, string, number, json). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `items[].variants` (array of object, required)
    - `items[].variants[].name` (string, required): What rules and rollouts call this value, for example `on`.
    - `items[].variants[].value` (any, required): The value the app gets: a boolean, string or number as the flag's type says, or any JSON for a `json` flag.
  - `items[].environments` (array of object, required): The settings in `production` and in `preview`.
    - `items[].environments[].environment` ("production" | "preview", required)
    - `items[].environments[].enabled` (boolean, required): Off serves `offVariant` to everyone and ignores the rules and the rollout.
    - `items[].environments[].offVariant` (string, required): The variant served while the flag is off.
    - `items[].environments[].fallthrough` (string, required): The variant served when the flag is on and no rule matched and there is no rollout (or the context lacks the rollout's key).
    - `items[].environments[].rules` (array of object, required): Tried in order; the first that matches decides.
    - `items[].environments[].rollout` (object or null, required): After the rules: the share of callers that get each variant.
    - `items[].environments[].updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].archivedAt` (string (date-time) or null, required): When it was archived (UTC with milliseconds); null while it is not. An archived flag is no longer served to apps.
  - `items[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `limit` (integer, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/flags" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp flags ls`. MCP: `list_flags`.

#### `POST /v1/projects/{project}/flags`

Create a flag, off in both environments. A boolean flag gets the variants `off` (false) and `on` (true); the other types need their variants. Needs the developer role and a token with `flags:write`. At most 200 per project.

Operation id: `flagsCreate`.

Access: A session, or a token with the `flags:write` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.

Body (JSON):

- `slug` (string, required): What the app asks for, for example `new-checkout`. Lowercase letters, digits, dashes and underscores. Unique in the project.
- `description` (string): Default: `""`.
- `type` ("boolean" | "string" | "number" | "json", required)
- `variants` (array of object): Left out for a boolean flag: `off` (false) and `on` (true). Needed for the other types.
  - `variants[].name` (string, required): What rules and rollouts call this value, for example `on`.
  - `variants[].value` (any, required): The value the app gets: a boolean, string or number as the flag's type says, or any JSON for a `json` flag.
- `offVariant` (string): What each environment serves while off. Default: the first variant.
- `fallthrough` (string): What each environment serves when on, before any rule is added. Default: the second variant, or the only one.

Answer (status 201):

- `id` (string, required)
- `organisationId` (string, required)
- `projectId` (string, required)
- `slug` (string, required): What the app asks for, for example `new-checkout`. Lowercase letters, digits, dashes and underscores. Unique in the project.
- `description` (string, required)
- `type` (string, required): One of the known values (boolean, string, number, json). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `variants` (array of object, required)
  - `variants[].name` (string, required): What rules and rollouts call this value, for example `on`.
  - `variants[].value` (any, required): The value the app gets: a boolean, string or number as the flag's type says, or any JSON for a `json` flag.
- `environments` (array of object, required): The settings in `production` and in `preview`.
  - `environments[].environment` ("production" | "preview", required)
  - `environments[].enabled` (boolean, required): Off serves `offVariant` to everyone and ignores the rules and the rollout.
  - `environments[].offVariant` (string, required): The variant served while the flag is off.
  - `environments[].fallthrough` (string, required): The variant served when the flag is on and no rule matched and there is no rollout (or the context lacks the rollout's key).
  - `environments[].rules` (array of object, required): Tried in order; the first that matches decides.
    - `environments[].rules[].id` (string, required): Names the rule in answers (`ruleId`). Made by the server when left out.
    - `environments[].rules[].attribute` (string, required): The context attribute to look at, for example `plan`.
    - `environments[].rules[].operator` ("is" | "is_not" | "one_of" | "contains" | "starts_with" | "greater_than" | "less_than" | "semver_equal", required): `is`, `is_not` (one value), `one_of`, `contains`, `starts_with` (any of the values), `greater_than`, `less_than` (a number), `semver_equal`, `semver_greater`, `semver_less` (a version such as 1.4.0). Values are compared as text, so `true` and "true" are equal. An attribute the context lacks matches nothing, except under `is_not`.
    - `environments[].rules[].values` (array of string or number or boolean, required)
    - `environments[].rules[].variant` (string, required): The variant served when the rule matches.
  - `environments[].rollout` (object or null, required): After the rules: the share of callers that get each variant.
    - `environments[].rollout.by` (string, required): The context attribute that decides which share a caller is in; the same value always lands in the same share. Default `userId`. Default: `"userId"`.
    - `environments[].rollout.split` (array of object, required): A percentage for each variant; they add up to 100.
  - `environments[].updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `archivedAt` (string (date-time) or null, required): When it was archived (UTC with milliseconds); null while it is not. An archived flag is no longer served to apps.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/flags" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"slug":"<slug>","type":"boolean"}'
````

CLI: `camp flags create`. MCP: `create_flag`.

#### `GET /v1/projects/{project}/flags/{flag}`

One flag by slug or id, with its variants and its settings in each environment. A viewer may read; a token needs `flags:read`.

Operation id: `flagsGet`.

Access: A session, or a token with the `flags:read` scope. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.
- `flag` (string, required): The flag's slug or id (`flg_...`).

Answer (status 200):

- `id` (string, required)
- `organisationId` (string, required)
- `projectId` (string, required)
- `slug` (string, required): What the app asks for, for example `new-checkout`. Lowercase letters, digits, dashes and underscores. Unique in the project.
- `description` (string, required)
- `type` (string, required): One of the known values (boolean, string, number, json). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `variants` (array of object, required)
  - `variants[].name` (string, required): What rules and rollouts call this value, for example `on`.
  - `variants[].value` (any, required): The value the app gets: a boolean, string or number as the flag's type says, or any JSON for a `json` flag.
- `environments` (array of object, required): The settings in `production` and in `preview`.
  - `environments[].environment` ("production" | "preview", required)
  - `environments[].enabled` (boolean, required): Off serves `offVariant` to everyone and ignores the rules and the rollout.
  - `environments[].offVariant` (string, required): The variant served while the flag is off.
  - `environments[].fallthrough` (string, required): The variant served when the flag is on and no rule matched and there is no rollout (or the context lacks the rollout's key).
  - `environments[].rules` (array of object, required): Tried in order; the first that matches decides.
    - `environments[].rules[].id` (string, required): Names the rule in answers (`ruleId`). Made by the server when left out.
    - `environments[].rules[].attribute` (string, required): The context attribute to look at, for example `plan`.
    - `environments[].rules[].operator` ("is" | "is_not" | "one_of" | "contains" | "starts_with" | "greater_than" | "less_than" | "semver_equal", required): `is`, `is_not` (one value), `one_of`, `contains`, `starts_with` (any of the values), `greater_than`, `less_than` (a number), `semver_equal`, `semver_greater`, `semver_less` (a version such as 1.4.0). Values are compared as text, so `true` and "true" are equal. An attribute the context lacks matches nothing, except under `is_not`.
    - `environments[].rules[].values` (array of string or number or boolean, required)
    - `environments[].rules[].variant` (string, required): The variant served when the rule matches.
  - `environments[].rollout` (object or null, required): After the rules: the share of callers that get each variant.
    - `environments[].rollout.by` (string, required): The context attribute that decides which share a caller is in; the same value always lands in the same share. Default `userId`. Default: `"userId"`.
    - `environments[].rollout.split` (array of object, required): A percentage for each variant; they add up to 100.
  - `environments[].updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `archivedAt` (string (date-time) or null, required): When it was archived (UTC with milliseconds); null while it is not. An archived flag is no longer served to apps.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/flags/<flag>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp flags get`, `camp flags set`. MCP: `get_flag`.

#### `PATCH /v1/projects/{project}/flags/{flag}`

Change a flag's description or replace its variants. The type and the slug do not change. A variant still used by an off value, a fallthrough, a rule or a rollout cannot be dropped. Needs the developer role and `flags:write`.

Operation id: `flagsUpdate`.

Access: A session, or a token with the `flags:write` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `flag` (string, required): The flag's slug or id (`flg_...`).

Body (JSON):

- `description` (string)
- `variants` (array of object): The whole list, replacing the old. A variant that a rule, rollout, off value or fallthrough uses cannot be left out.
  - `variants[].name` (string, required): What rules and rollouts call this value, for example `on`.
  - `variants[].value` (any, required): The value the app gets: a boolean, string or number as the flag's type says, or any JSON for a `json` flag.

Answer (status 200):

- `id` (string, required)
- `organisationId` (string, required)
- `projectId` (string, required)
- `slug` (string, required): What the app asks for, for example `new-checkout`. Lowercase letters, digits, dashes and underscores. Unique in the project.
- `description` (string, required)
- `type` (string, required): One of the known values (boolean, string, number, json). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `variants` (array of object, required)
  - `variants[].name` (string, required): What rules and rollouts call this value, for example `on`.
  - `variants[].value` (any, required): The value the app gets: a boolean, string or number as the flag's type says, or any JSON for a `json` flag.
- `environments` (array of object, required): The settings in `production` and in `preview`.
  - `environments[].environment` ("production" | "preview", required)
  - `environments[].enabled` (boolean, required): Off serves `offVariant` to everyone and ignores the rules and the rollout.
  - `environments[].offVariant` (string, required): The variant served while the flag is off.
  - `environments[].fallthrough` (string, required): The variant served when the flag is on and no rule matched and there is no rollout (or the context lacks the rollout's key).
  - `environments[].rules` (array of object, required): Tried in order; the first that matches decides.
    - `environments[].rules[].id` (string, required): Names the rule in answers (`ruleId`). Made by the server when left out.
    - `environments[].rules[].attribute` (string, required): The context attribute to look at, for example `plan`.
    - `environments[].rules[].operator` ("is" | "is_not" | "one_of" | "contains" | "starts_with" | "greater_than" | "less_than" | "semver_equal", required): `is`, `is_not` (one value), `one_of`, `contains`, `starts_with` (any of the values), `greater_than`, `less_than` (a number), `semver_equal`, `semver_greater`, `semver_less` (a version such as 1.4.0). Values are compared as text, so `true` and "true" are equal. An attribute the context lacks matches nothing, except under `is_not`.
    - `environments[].rules[].values` (array of string or number or boolean, required)
    - `environments[].rules[].variant` (string, required): The variant served when the rule matches.
  - `environments[].rollout` (object or null, required): After the rules: the share of callers that get each variant.
    - `environments[].rollout.by` (string, required): The context attribute that decides which share a caller is in; the same value always lands in the same share. Default `userId`. Default: `"userId"`.
    - `environments[].rollout.split` (array of object, required): A percentage for each variant; they add up to 100.
  - `environments[].updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `archivedAt` (string (date-time) or null, required): When it was archived (UTC with milliseconds); null while it is not. An archived flag is no longer served to apps.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X PATCH "$SERVER_URL/v1/projects/<project>/flags/<flag>" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: none. MCP: `update_flag`.

#### `POST /v1/projects/{project}/flags/{flag}/archive`

Archive a flag: apps stop receiving it at once (their code falls back to its default) and it can no longer be changed. Its slug stays taken. Needs the developer role and `flags:write`.

Operation id: `flagsArchive`.

Access: A session, or a token with the `flags:write` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `flag` (string, required): The flag's slug or id (`flg_...`).

Answer (status 200):

- `id` (string, required)
- `organisationId` (string, required)
- `projectId` (string, required)
- `slug` (string, required): What the app asks for, for example `new-checkout`. Lowercase letters, digits, dashes and underscores. Unique in the project.
- `description` (string, required)
- `type` (string, required): One of the known values (boolean, string, number, json). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `variants` (array of object, required)
  - `variants[].name` (string, required): What rules and rollouts call this value, for example `on`.
  - `variants[].value` (any, required): The value the app gets: a boolean, string or number as the flag's type says, or any JSON for a `json` flag.
- `environments` (array of object, required): The settings in `production` and in `preview`.
  - `environments[].environment` ("production" | "preview", required)
  - `environments[].enabled` (boolean, required): Off serves `offVariant` to everyone and ignores the rules and the rollout.
  - `environments[].offVariant` (string, required): The variant served while the flag is off.
  - `environments[].fallthrough` (string, required): The variant served when the flag is on and no rule matched and there is no rollout (or the context lacks the rollout's key).
  - `environments[].rules` (array of object, required): Tried in order; the first that matches decides.
    - `environments[].rules[].id` (string, required): Names the rule in answers (`ruleId`). Made by the server when left out.
    - `environments[].rules[].attribute` (string, required): The context attribute to look at, for example `plan`.
    - `environments[].rules[].operator` ("is" | "is_not" | "one_of" | "contains" | "starts_with" | "greater_than" | "less_than" | "semver_equal", required): `is`, `is_not` (one value), `one_of`, `contains`, `starts_with` (any of the values), `greater_than`, `less_than` (a number), `semver_equal`, `semver_greater`, `semver_less` (a version such as 1.4.0). Values are compared as text, so `true` and "true" are equal. An attribute the context lacks matches nothing, except under `is_not`.
    - `environments[].rules[].values` (array of string or number or boolean, required)
    - `environments[].rules[].variant` (string, required): The variant served when the rule matches.
  - `environments[].rollout` (object or null, required): After the rules: the share of callers that get each variant.
    - `environments[].rollout.by` (string, required): The context attribute that decides which share a caller is in; the same value always lands in the same share. Default `userId`. Default: `"userId"`.
    - `environments[].rollout.split` (array of object, required): A percentage for each variant; they add up to 100.
  - `environments[].updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `archivedAt` (string (date-time) or null, required): When it was archived (UTC with milliseconds); null while it is not. An archived flag is no longer served to apps.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/flags/<flag>/archive" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp flags archive`. MCP: `archive_flag`.

#### `POST /v1/projects/{project}/flags/{flag}/unarchive`

Bring an archived flag back with the settings it had. Needs the developer role and `flags:write`.

Operation id: `flagsUnarchive`.

Access: A session, or a token with the `flags:write` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `flag` (string, required): The flag's slug or id (`flg_...`).

Answer (status 200):

- `id` (string, required)
- `organisationId` (string, required)
- `projectId` (string, required)
- `slug` (string, required): What the app asks for, for example `new-checkout`. Lowercase letters, digits, dashes and underscores. Unique in the project.
- `description` (string, required)
- `type` (string, required): One of the known values (boolean, string, number, json). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `variants` (array of object, required)
  - `variants[].name` (string, required): What rules and rollouts call this value, for example `on`.
  - `variants[].value` (any, required): The value the app gets: a boolean, string or number as the flag's type says, or any JSON for a `json` flag.
- `environments` (array of object, required): The settings in `production` and in `preview`.
  - `environments[].environment` ("production" | "preview", required)
  - `environments[].enabled` (boolean, required): Off serves `offVariant` to everyone and ignores the rules and the rollout.
  - `environments[].offVariant` (string, required): The variant served while the flag is off.
  - `environments[].fallthrough` (string, required): The variant served when the flag is on and no rule matched and there is no rollout (or the context lacks the rollout's key).
  - `environments[].rules` (array of object, required): Tried in order; the first that matches decides.
    - `environments[].rules[].id` (string, required): Names the rule in answers (`ruleId`). Made by the server when left out.
    - `environments[].rules[].attribute` (string, required): The context attribute to look at, for example `plan`.
    - `environments[].rules[].operator` ("is" | "is_not" | "one_of" | "contains" | "starts_with" | "greater_than" | "less_than" | "semver_equal", required): `is`, `is_not` (one value), `one_of`, `contains`, `starts_with` (any of the values), `greater_than`, `less_than` (a number), `semver_equal`, `semver_greater`, `semver_less` (a version such as 1.4.0). Values are compared as text, so `true` and "true" are equal. An attribute the context lacks matches nothing, except under `is_not`.
    - `environments[].rules[].values` (array of string or number or boolean, required)
    - `environments[].rules[].variant` (string, required): The variant served when the rule matches.
  - `environments[].rollout` (object or null, required): After the rules: the share of callers that get each variant.
    - `environments[].rollout.by` (string, required): The context attribute that decides which share a caller is in; the same value always lands in the same share. Default `userId`. Default: `"userId"`.
    - `environments[].rollout.split` (array of object, required): A percentage for each variant; they add up to 100.
  - `environments[].updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `archivedAt` (string (date-time) or null, required): When it was archived (UTC with milliseconds); null while it is not. An archived flag is no longer served to apps.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/flags/<flag>/unarchive" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp flags archive`. MCP: `unarchive_flag`.

#### `PATCH /v1/projects/{project}/flags/{flag}/environments/{environment}`

Change a flag in one environment: turn it on or off, set the off value and the fallthrough, replace the ordered rules or the percentage rollout. Fields left out are kept. Apps see the change within seconds, with no redeploy. Needs the developer role and `flags:write`.

Operation id: `flagsEnvironmentUpdate`.

Access: A session, or a token with the `flags:write` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `flag` (string, required): The flag's slug or id (`flg_...`).
- `environment` ("production" | "preview", required): `production` or `preview`.

Body (JSON):

- `enabled` (boolean): Off serves `offVariant` to everyone and ignores the rules and the rollout.
- `offVariant` (string): The variant served while the flag is off.
- `fallthrough` (string): The variant served when the flag is on and no rule matched and there is no rollout (or the context lacks the rollout's key).
- `rules` (array of object): The whole ordered list, replacing the old.
  - `rules[].id` (string): Names the rule in answers (`ruleId`). Made by the server when left out.
  - `rules[].attribute` (string, required): The context attribute to look at, for example `plan`.
  - `rules[].operator` ("is" | "is_not" | "one_of" | "contains" | "starts_with" | "greater_than" | "less_than" | "semver_equal", required): `is`, `is_not` (one value), `one_of`, `contains`, `starts_with` (any of the values), `greater_than`, `less_than` (a number), `semver_equal`, `semver_greater`, `semver_less` (a version such as 1.4.0). Values are compared as text, so `true` and "true" are equal. An attribute the context lacks matches nothing, except under `is_not`.
  - `rules[].values` (array of string or number or boolean, required)
  - `rules[].variant` (string, required): The variant served when the rule matches.
- `rollout` (object or null): Null removes the rollout.
  - `rollout.by` (string): The context attribute that decides which share a caller is in; the same value always lands in the same share. Default `userId`. Default: `"userId"`.
  - `rollout.split` (array of object, required): A percentage for each variant; they add up to 100.
    - `rollout.split[].variant` (string, required)
    - `rollout.split[].percent` (number, required)

Answer (status 200):

- `id` (string, required)
- `organisationId` (string, required)
- `projectId` (string, required)
- `slug` (string, required): What the app asks for, for example `new-checkout`. Lowercase letters, digits, dashes and underscores. Unique in the project.
- `description` (string, required)
- `type` (string, required): One of the known values (boolean, string, number, json). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `variants` (array of object, required)
  - `variants[].name` (string, required): What rules and rollouts call this value, for example `on`.
  - `variants[].value` (any, required): The value the app gets: a boolean, string or number as the flag's type says, or any JSON for a `json` flag.
- `environments` (array of object, required): The settings in `production` and in `preview`.
  - `environments[].environment` ("production" | "preview", required)
  - `environments[].enabled` (boolean, required): Off serves `offVariant` to everyone and ignores the rules and the rollout.
  - `environments[].offVariant` (string, required): The variant served while the flag is off.
  - `environments[].fallthrough` (string, required): The variant served when the flag is on and no rule matched and there is no rollout (or the context lacks the rollout's key).
  - `environments[].rules` (array of object, required): Tried in order; the first that matches decides.
    - `environments[].rules[].id` (string, required): Names the rule in answers (`ruleId`). Made by the server when left out.
    - `environments[].rules[].attribute` (string, required): The context attribute to look at, for example `plan`.
    - `environments[].rules[].operator` ("is" | "is_not" | "one_of" | "contains" | "starts_with" | "greater_than" | "less_than" | "semver_equal", required): `is`, `is_not` (one value), `one_of`, `contains`, `starts_with` (any of the values), `greater_than`, `less_than` (a number), `semver_equal`, `semver_greater`, `semver_less` (a version such as 1.4.0). Values are compared as text, so `true` and "true" are equal. An attribute the context lacks matches nothing, except under `is_not`.
    - `environments[].rules[].values` (array of string or number or boolean, required)
    - `environments[].rules[].variant` (string, required): The variant served when the rule matches.
  - `environments[].rollout` (object or null, required): After the rules: the share of callers that get each variant.
    - `environments[].rollout.by` (string, required): The context attribute that decides which share a caller is in; the same value always lands in the same share. Default `userId`. Default: `"userId"`.
    - `environments[].rollout.split` (array of object, required): A percentage for each variant; they add up to 100.
  - `environments[].updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `archivedAt` (string (date-time) or null, required): When it was archived (UTC with milliseconds); null while it is not. An archived flag is no longer served to apps.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X PATCH "$SERVER_URL/v1/projects/<project>/flags/<flag>/environments/<environment>" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: `camp flags set`, `camp flags rollout`. MCP: `configure_flag`.

#### `POST /v1/flags/evaluate`

Say what each flag (or the ones named) serves for a context in an environment, and why: the same answer an app's SDK gets from the definitions. Changes nothing. A viewer may call it; a token needs `flags:read`.

Operation id: `flagsEvaluate`.

Access: A session, or a token with the `flags:read` scope. Role: `viewer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `project` (string, required): Project id or slug.
- `environment` ("production" | "preview", required)
- `context` (object): Flat attributes of whoever is asking, for example `{ "userId": "u_1", "plan": "pro" }`. Default: `{}`.
- `flags` (array of string): Only these flags. Default: every flag that is not archived.

Answer (status 200):

- `environment` ("production" | "preview", required)
- `results` (array of object, required)
  - `results[].slug` (string, required)
  - `results[].value` (any, required): The value for this context; null when `reason` is `error`.
  - `results[].variant` (string or null, required)
  - `results[].reason` (string, required): `off` (the flag is off), `rule` (a rule matched: see `ruleId`), `rollout`, `fallthrough`, or `error` (the definition names a variant it does not have: see `error`).
  - `results[].ruleId` (string)
  - `results[].error` (string)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/flags/evaluate" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"project":"<project>","environment":"production"}'
````

CLI: `camp flags eval`. MCP: `evaluate_flags`.

#### `GET /v1/flags/definitions`

Every flag of the app's project in one environment, as the app evaluates it. Authenticated by the app's flags token (`Authorization: Bearer <CAMP_FLAGS_TOKEN>`), which is for one app and one environment and reads nothing else. The answer has an `ETag`; send it back as `If-None-Match` and an unchanged set answers 304 with no body. Archived flags are left out.

Operation id: `flagsDefinitions`.

Access: No sign-in needed.

Query:

- `environment` ("production" | "preview", required): Must be the environment the token is for.

Answer (status 200):

- `environment` ("production" | "preview", required)
- `version` (string, required): Changes whenever any definition does. The same value is the response's `ETag`; send it back as `If-None-Match` to get a 304 when nothing changed.
- `flags` (array of object, required)
  - `flags[].slug` (string, required): What the app asks for, for example `new-checkout`. Lowercase letters, digits, dashes and underscores. Unique in the project.
  - `flags[].type` ("boolean" | "string" | "number" | "json", required)
  - `flags[].variants` (array of object, required)
    - `flags[].variants[].name` (string, required): What rules and rollouts call this value, for example `on`.
    - `flags[].variants[].value` (any, required): The value the app gets: a boolean, string or number as the flag's type says, or any JSON for a `json` flag.
  - `flags[].enabled` (boolean, required): Off serves `offVariant` to everyone and ignores the rules and the rollout.
  - `flags[].offVariant` (string, required): The variant served while the flag is off.
  - `flags[].fallthrough` (string, required): The variant served when the flag is on and no rule matched and there is no rollout (or the context lacks the rollout's key).
  - `flags[].rules` (array of object, required): Tried in order; the first that matches decides.
    - `flags[].rules[].id` (string, required): Names the rule in answers (`ruleId`). Made by the server when left out.
    - `flags[].rules[].attribute` (string, required): The context attribute to look at, for example `plan`.
    - `flags[].rules[].operator` ("is" | "is_not" | "one_of" | "contains" | "starts_with" | "greater_than" | "less_than" | "semver_equal", required): `is`, `is_not` (one value), `one_of`, `contains`, `starts_with` (any of the values), `greater_than`, `less_than` (a number), `semver_equal`, `semver_greater`, `semver_less` (a version such as 1.4.0). Values are compared as text, so `true` and "true" are equal. An attribute the context lacks matches nothing, except under `is_not`.
    - `flags[].rules[].values` (array of string or number or boolean, required)
    - `flags[].rules[].variant` (string, required): The variant served when the rule matches.
  - `flags[].rollout` (object or null, required): After the rules: the share of callers that get each variant.
    - `flags[].rollout.by` (string, required): The context attribute that decides which share a caller is in; the same value always lands in the same share. Default `userId`. Default: `"userId"`.
    - `flags[].rollout.split` (array of object, required): A percentage for each variant; they add up to 100.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `token_invalid` (401), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/flags/definitions?environment=production"
````

CLI: none. MCP: none.

#### `GET /v1/projects/{project}/apps/{app}/flags/token`

Show the app's flags token for an environment (made on first use). It reaches the app as `CAMP_FLAGS_TOKEN` with its next deploy. Needs a project admin, the owner, or a token with `secrets:read`. Recorded in the audit log.

Operation id: `flagsTokenGet`.

Access: A session, or a token with the `secrets:read` scope. Role: `admin` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.

Query:

- `environment` ("production" | "preview"): `production` (the default) or `preview`. Default: `"production"`.

Answer (status 200):

- `environment` ("production" | "preview", required)
- `token` (string, required): The app's read-only flags token for this environment: it reads the definitions and nothing else. It reaches the app as `CAMP_FLAGS_TOKEN` with its next deploy.
- `rotatedAt` (string (date-time) or null, required)
- `note` (string, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/apps/<app>/flags/token" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: none. MCP: none.

#### `POST /v1/projects/{project}/apps/{app}/flags/token/rotate`

Make a new flags token for an environment. The old one stops working at once, so the running app keeps its last definitions until it is deployed again with the new token. Needs a project admin, the owner, or a token with `secrets:read`.

Operation id: `flagsTokenRotate`.

Access: A session, or a token with the `secrets:read` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.

Query:

- `environment` ("production" | "preview"): `production` (the default) or `preview`. Default: `"production"`.

Answer (status 200):

- `environment` ("production" | "preview", required)
- `token` (string, required): The app's read-only flags token for this environment: it reads the definitions and nothing else. It reaches the app as `CAMP_FLAGS_TOKEN` with its next deploy.
- `rotatedAt` (string (date-time) or null, required)
- `note` (string, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/apps/<app>/flags/token/rotate" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: none. MCP: none.

## Databases (project level)

#### `GET /v1/projects/{project}/services`

List a project's data services (Postgres), each with its status and the apps it is attached to. Never shows credentials. A viewer may read.

Operation id: `servicesList`.

Access: A session or any valid token. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].kind` (string, required): One of the known values (postgres, redis). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `items[].name` (string, required)
  - `items[].slug` (string, required): Unique in the account. It is also the host name apps use to reach the service on its private network.
  - `items[].version` (string, required): The major version, for example `18` (Postgres) or `9` (Redis, which runs Valkey 9).
  - `items[].status` (string, required): One of the known values (creating, running, stopped, failed, deleting). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `items[].statusReason` (string or null, required): Why it is `failed`; null otherwise.
  - `items[].memoryMb` (integer, required): The container's memory limit.
  - `items[].extensions` (array of string, required): The Postgres extensions it was created with, for example `vector`; empty for a plain database and for Redis. Fixed for the database's life.
  - `items[].publicAccess` (boolean, required): Whether the database's port is published on the server (off by default).
  - `items[].projects` (array of object, required): The projects it is connected to: those with an app attached to it.
    - `items[].projects[].id` (string, required)
    - `items[].projects[].slug` (string, required)
    - `items[].projects[].name` (string, required)
  - `items[].attachments` (array of object, required)
    - `items[].attachments[].appId` (string, required)
    - `items[].attachments[].app` (string, required): The app's slug.
    - `items[].attachments[].projectId` (string, required): The project the app is in.
    - `items[].attachments[].project` (string, required): That project's slug.
    - `items[].attachments[].variable` (string, required): The environment variable the connection string is injected as.
    - `items[].attachments[].environments` (array of "production" | "preview", required): Which environments of the app get the variables: `production`, `preview`, or both (the default).
    - `items[].attachments[].sensitive` (boolean, required)
  - `items[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].updatedBy` (object, required): Who changed it last.
    - `items[].updatedBy.type` ("user", required)
    - `items[].updatedBy.userId` (string or null, required)
    - `items[].updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/services" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: none. MCP: `list_databases`, `list_buckets`.

#### `POST /v1/projects/{project}/services`

Create a data service in a project: its own container and volume on a private network, with a generated password, not reachable from the internet. Answers 202 with the service `creating`; read it until it is `running`. Needs a project admin.

Operation id: `servicesCreate`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.

Body (JSON):

- `kind` ("postgres" | "redis", required)
- `name` (string, required)
- `version` (string): The major version: 16, 17 or 18 for Postgres (default 18); 9 for Redis (default 9).
- `memoryMb` (integer): The container's memory limit in MiB, 128 to 16384. Default 256 (128 for Redis).
- `extensions` (array of "vector"): Postgres only: extensions to create the database with. `vector` runs the pgvector image and makes the `vector` extension in the database. Cannot be added to or removed from the database later.

Answer (status 202):

- `id` (string, required)
- `kind` (string, required): One of the known values (postgres, redis). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `name` (string, required)
- `slug` (string, required): Unique in the account. It is also the host name apps use to reach the service on its private network.
- `version` (string, required): The major version, for example `18` (Postgres) or `9` (Redis, which runs Valkey 9).
- `status` (string, required): One of the known values (creating, running, stopped, failed, deleting). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `statusReason` (string or null, required): Why it is `failed`; null otherwise.
- `memoryMb` (integer, required): The container's memory limit.
- `extensions` (array of string, required): The Postgres extensions it was created with, for example `vector`; empty for a plain database and for Redis. Fixed for the database's life.
- `publicAccess` (boolean, required): Whether the database's port is published on the server (off by default).
- `projects` (array of object, required): The projects it is connected to: those with an app attached to it.
  - `projects[].id` (string, required)
  - `projects[].slug` (string, required)
  - `projects[].name` (string, required)
- `attachments` (array of object, required)
  - `attachments[].appId` (string, required)
  - `attachments[].app` (string, required): The app's slug.
  - `attachments[].projectId` (string, required): The project the app is in.
  - `attachments[].project` (string, required): That project's slug.
  - `attachments[].variable` (string, required): The environment variable the connection string is injected as.
  - `attachments[].environments` (array of "production" | "preview", required): Which environments of the app get the variables: `production`, `preview`, or both (the default).
  - `attachments[].sensitive` (boolean, required)
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedBy` (object, required): Who changed it last.
  - `updatedBy.type` ("user", required)
  - `updatedBy.userId` (string or null, required)
  - `updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/services" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"kind":"postgres","name":"<name>"}'
````

CLI: none. MCP: `create_database`.

#### `GET /v1/projects/{project}/services/{service}`

One service with its connection details. The connection (password included) is returned only to the owner, a project admin, or a token with `secrets:read`; for anyone else it is null.

Operation id: `servicesGet`.

Access: A session or any valid token. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.
- `service` (string, required): The service's slug or id (`svc_...`).

Answer (status 200):

- `id` (string, required)
- `kind` (string, required): One of the known values (postgres, redis). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `name` (string, required)
- `slug` (string, required): Unique in the account. It is also the host name apps use to reach the service on its private network.
- `version` (string, required): The major version, for example `18` (Postgres) or `9` (Redis, which runs Valkey 9).
- `status` (string, required): One of the known values (creating, running, stopped, failed, deleting). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `statusReason` (string or null, required): Why it is `failed`; null otherwise.
- `memoryMb` (integer, required): The container's memory limit.
- `extensions` (array of string, required): The Postgres extensions it was created with, for example `vector`; empty for a plain database and for Redis. Fixed for the database's life.
- `publicAccess` (boolean, required): Whether the database's port is published on the server (off by default).
- `projects` (array of object, required): The projects it is connected to: those with an app attached to it.
  - `projects[].id` (string, required)
  - `projects[].slug` (string, required)
  - `projects[].name` (string, required)
- `attachments` (array of object, required)
  - `attachments[].appId` (string, required)
  - `attachments[].app` (string, required): The app's slug.
  - `attachments[].projectId` (string, required): The project the app is in.
  - `attachments[].project` (string, required): That project's slug.
  - `attachments[].variable` (string, required): The environment variable the connection string is injected as.
  - `attachments[].environments` (array of "production" | "preview", required): Which environments of the app get the variables: `production`, `preview`, or both (the default).
  - `attachments[].sensitive` (boolean, required)
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedBy` (object, required): Who changed it last.
  - `updatedBy.type` ("user", required)
  - `updatedBy.userId` (string or null, required)
  - `updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.
- `connection` (object or null, required): Null unless the caller may read secrets (the owner, a project admin, or a token with `secrets:read`).
  - `connection.host` (string, required): The host apps use on the private network: the service's slug.
  - `connection.port` (integer, required)
  - `connection.database` (string, required): Empty for Redis.
  - `connection.user` (string, required): `default` for Redis, whose one password belongs to its default user.
  - `connection.password` (string, required)
  - `connection.url` (string, required): The connection string an attached app gets: `postgresql://user:password@host:5432/database`, or `redis://default:password@host:6379` for Redis. Works from inside the private network only.
  - `connection.publicUrl` (string or null, required): The connection string from outside, with `sslmode=require`; null while public access is off, and always null for Redis, which is never public.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/services/<service>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: none. MCP: `get_database`.

#### `PATCH /v1/projects/{project}/services/{service}`

Change a service's memory limit. The container is recreated on its volume, so the service restarts and connections drop for a few seconds. Answers 202 with the service `creating`. Needs a project admin.

Operation id: `servicesUpdate`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `service` (string, required): The service's slug or id (`svc_...`).

Body (JSON):

- `memoryMb` (integer, required): The container's memory limit in MiB, 128 to 16384. Default 256 (128 for Redis).

Answer (status 202):

- `id` (string, required)
- `kind` (string, required): One of the known values (postgres, redis). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `name` (string, required)
- `slug` (string, required): Unique in the account. It is also the host name apps use to reach the service on its private network.
- `version` (string, required): The major version, for example `18` (Postgres) or `9` (Redis, which runs Valkey 9).
- `status` (string, required): One of the known values (creating, running, stopped, failed, deleting). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `statusReason` (string or null, required): Why it is `failed`; null otherwise.
- `memoryMb` (integer, required): The container's memory limit.
- `extensions` (array of string, required): The Postgres extensions it was created with, for example `vector`; empty for a plain database and for Redis. Fixed for the database's life.
- `publicAccess` (boolean, required): Whether the database's port is published on the server (off by default).
- `projects` (array of object, required): The projects it is connected to: those with an app attached to it.
  - `projects[].id` (string, required)
  - `projects[].slug` (string, required)
  - `projects[].name` (string, required)
- `attachments` (array of object, required)
  - `attachments[].appId` (string, required)
  - `attachments[].app` (string, required): The app's slug.
  - `attachments[].projectId` (string, required): The project the app is in.
  - `attachments[].project` (string, required): That project's slug.
  - `attachments[].variable` (string, required): The environment variable the connection string is injected as.
  - `attachments[].environments` (array of "production" | "preview", required): Which environments of the app get the variables: `production`, `preview`, or both (the default).
  - `attachments[].sensitive` (boolean, required)
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedBy` (object, required): Who changed it last.
  - `updatedBy.type` ("user", required)
  - `updatedBy.userId` (string or null, required)
  - `updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X PATCH "$SERVER_URL/v1/projects/<project>/services/<service>" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"memoryMb":128}'
````

CLI: none. MCP: `update_database`.

#### `DELETE /v1/projects/{project}/services/{service}`

Delete a service: it is detached from every app, and its container, volume (all the data) and network are removed. Cannot be undone; a dry run names what is lost. Needs a project admin and the `delete` scope.

Operation id: `servicesDelete`.

Access: A session, or a token with the `delete` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `service` (string, required): The service's slug or id (`svc_...`).

Answer (status 200):

- `id` (string, required)
- `deleted` (true, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/projects/<project>/services/<service>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: none. MCP: `delete_database`.

#### `POST /v1/projects/{project}/services/{service}/attachments`

Attach a service to an app in the same project: the connection string is injected as a secret variable (`DATABASE_URL` by default) into the app's production and preview deployments, from the next deploy. A preview shares the production database. Needs the developer role; anyone but the owner connects only one already connected to a project they belong to (a new one's first connection is the owner's).

Operation id: `servicesAttach`.

Access: A session, or a token with the `deploy` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `service` (string, required): The service's slug or id (`svc_...`).

Body (JSON):

- `app` (string, required): The app's slug or id, in the project the route names.
- `variable` (string): The variable to inject. Default `DATABASE_URL` for Postgres, `REDIS_URL` for Redis.
- `environments` (array of "production" | "preview"): Which environments of the app get the variables: `production`, `preview`, or both (the default).
- `sensitive` (boolean): Whether the injected values are secrets (the default). A secret is never shown again in the dashboard or the API.

Answer (status 201):

- `service` (object, required)
  - `service.id` (string, required)
  - `service.kind` (string, required): One of the known values (postgres, redis). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `service.name` (string, required)
  - `service.slug` (string, required): Unique in the account. It is also the host name apps use to reach the service on its private network.
  - `service.version` (string, required): The major version, for example `18` (Postgres) or `9` (Redis, which runs Valkey 9).
  - `service.status` (string, required): One of the known values (creating, running, stopped, failed, deleting). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `service.statusReason` (string or null, required): Why it is `failed`; null otherwise.
  - `service.memoryMb` (integer, required): The container's memory limit.
  - `service.extensions` (array of string, required): The Postgres extensions it was created with, for example `vector`; empty for a plain database and for Redis. Fixed for the database's life.
  - `service.publicAccess` (boolean, required): Whether the database's port is published on the server (off by default).
  - `service.projects` (array of object, required): The projects it is connected to: those with an app attached to it.
    - `service.projects[].id` (string, required)
    - `service.projects[].slug` (string, required)
    - `service.projects[].name` (string, required)
  - `service.attachments` (array of object, required)
    - `service.attachments[].appId` (string, required)
    - `service.attachments[].app` (string, required): The app's slug.
    - `service.attachments[].projectId` (string, required): The project the app is in.
    - `service.attachments[].project` (string, required): That project's slug.
    - `service.attachments[].variable` (string, required): The environment variable the connection string is injected as.
    - `service.attachments[].environments` (array of "production" | "preview", required): Which environments of the app get the variables: `production`, `preview`, or both (the default).
    - `service.attachments[].sensitive` (boolean, required)
  - `service.createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `service.updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `service.updatedBy` (object, required): Who changed it last.
    - `service.updatedBy.type` ("user", required)
    - `service.updatedBy.userId` (string or null, required)
    - `service.updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.
- `attachment` (object, required)
  - `attachment.appId` (string, required)
  - `attachment.app` (string, required): The app's slug.
  - `attachment.projectId` (string, required): The project the app is in.
  - `attachment.project` (string, required): That project's slug.
  - `attachment.variable` (string, required): The environment variable the connection string is injected as.
  - `attachment.environments` (array of "production" | "preview", required): Which environments of the app get the variables: `production`, `preview`, or both (the default).
  - `attachment.sensitive` (boolean, required)
- `appliesOnNextDeploy` (true, required)
- `note` (string, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/services/<service>/attachments" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"app":"<app>"}'
````

CLI: none. MCP: `attach_database`.

#### `DELETE /v1/projects/{project}/services/{service}/attachments/{app}`

Detach a service from an app. The variable goes from the next deploy; the data stays in the service. Needs the developer role.

Operation id: `servicesDetach`.

Access: A session, or a token with the `deploy` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `service` (string, required): The service's slug or id (`svc_...`).
- `app` (string, required): The attached app's slug or id.

Answer (status 200):

- `id` (string, required)
- `appId` (string, required)
- `detached` (true, required)
- `appliesOnNextDeploy` (true, required)
- `note` (string, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/projects/<project>/services/<service>/attachments/<app>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: none. MCP: `detach_database`.

#### `POST /v1/projects/{project}/services/{service}/restart`

Restart a service: its container is recreated on the same volume. Connections drop for a few seconds. Answers 202 with the service `creating`. Needs a project admin.

Operation id: `servicesRestart`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `service` (string, required): The service's slug or id (`svc_...`).

Answer (status 202):

- `id` (string, required)
- `kind` (string, required): One of the known values (postgres, redis). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `name` (string, required)
- `slug` (string, required): Unique in the account. It is also the host name apps use to reach the service on its private network.
- `version` (string, required): The major version, for example `18` (Postgres) or `9` (Redis, which runs Valkey 9).
- `status` (string, required): One of the known values (creating, running, stopped, failed, deleting). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `statusReason` (string or null, required): Why it is `failed`; null otherwise.
- `memoryMb` (integer, required): The container's memory limit.
- `extensions` (array of string, required): The Postgres extensions it was created with, for example `vector`; empty for a plain database and for Redis. Fixed for the database's life.
- `publicAccess` (boolean, required): Whether the database's port is published on the server (off by default).
- `projects` (array of object, required): The projects it is connected to: those with an app attached to it.
  - `projects[].id` (string, required)
  - `projects[].slug` (string, required)
  - `projects[].name` (string, required)
- `attachments` (array of object, required)
  - `attachments[].appId` (string, required)
  - `attachments[].app` (string, required): The app's slug.
  - `attachments[].projectId` (string, required): The project the app is in.
  - `attachments[].project` (string, required): That project's slug.
  - `attachments[].variable` (string, required): The environment variable the connection string is injected as.
  - `attachments[].environments` (array of "production" | "preview", required): Which environments of the app get the variables: `production`, `preview`, or both (the default).
  - `attachments[].sensitive` (boolean, required)
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedBy` (object, required): Who changed it last.
  - `updatedBy.type` ("user", required)
  - `updatedBy.userId` (string or null, required)
  - `updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/services/<service>/restart" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: none. MCP: `restart_database`.

#### `POST /v1/projects/{project}/services/{service}/public-access`

Turn public access on or off. On: the database's port is published on the server at a random high port and only TLS connections from outside are accepted (the connection string says `sslmode=require`; the certificate is self-signed). Off by default; turning it off unpublishes the port. The container is recreated, so it restarts. Owner only, with the `secrets:read` scope for a token.

Operation id: `servicesPublicAccess`.

Access: A session, or a token with the `secrets:read` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `service` (string, required): The service's slug or id (`svc_...`).

Body (JSON):

- `enabled` (boolean, required)

Answer (status 202):

- `service` (object, required)
  - `service.id` (string, required)
  - `service.kind` (string, required): One of the known values (postgres, redis). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `service.name` (string, required)
  - `service.slug` (string, required): Unique in the account. It is also the host name apps use to reach the service on its private network.
  - `service.version` (string, required): The major version, for example `18` (Postgres) or `9` (Redis, which runs Valkey 9).
  - `service.status` (string, required): One of the known values (creating, running, stopped, failed, deleting). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `service.statusReason` (string or null, required): Why it is `failed`; null otherwise.
  - `service.memoryMb` (integer, required): The container's memory limit.
  - `service.extensions` (array of string, required): The Postgres extensions it was created with, for example `vector`; empty for a plain database and for Redis. Fixed for the database's life.
  - `service.publicAccess` (boolean, required): Whether the database's port is published on the server (off by default).
  - `service.projects` (array of object, required): The projects it is connected to: those with an app attached to it.
    - `service.projects[].id` (string, required)
    - `service.projects[].slug` (string, required)
    - `service.projects[].name` (string, required)
  - `service.attachments` (array of object, required)
    - `service.attachments[].appId` (string, required)
    - `service.attachments[].app` (string, required): The app's slug.
    - `service.attachments[].projectId` (string, required): The project the app is in.
    - `service.attachments[].project` (string, required): That project's slug.
    - `service.attachments[].variable` (string, required): The environment variable the connection string is injected as.
    - `service.attachments[].environments` (array of "production" | "preview", required): Which environments of the app get the variables: `production`, `preview`, or both (the default).
    - `service.attachments[].sensitive` (boolean, required)
  - `service.createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `service.updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `service.updatedBy` (object, required): Who changed it last.
    - `service.updatedBy.type` ("user", required)
    - `service.updatedBy.userId` (string or null, required)
    - `service.updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.
- `warning` (string or null, required): Set when public access is on.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/services/<service>/public-access" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"enabled":true}'
````

CLI: none. MCP: none.

#### `POST /v1/projects/{project}/services/{service}/restore`

Restore one Postgres service from one of its own backups: the dump replaces what it holds, in one transaction. Attached apps keep running. Needs a project admin or the owner, and a token needs the `delete` scope (a restore overwrites data, F3). A dry run says what is replaced.

Operation id: `servicesRestore`.

Access: A session, or a token with the `delete` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `service` (string, required): The service's slug or id (`svc_...`).

Body (JSON):

- `backup` (string, required): The backup to restore, one of this database's own.

Answer (status 200):

- `id` (string, required)
- `backup` (string, required)
- `restored` (true, required)
- `durationMs` (integer, required)
- `note` (string, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/services/<service>/restore" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"backup":"<backup>"}'
````

CLI: none. MCP: `restore_database`.

## Buckets (project level)

#### `GET /v1/projects/{project}/buckets`

List a project's buckets (S3-compatible object storage), each with its status and the apps it is attached to. Never shows credentials. A viewer may read.

Operation id: `bucketsList`.

Access: A session or any valid token. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].name` (string, required): Unique in the account.
  - `items[].public` (boolean, required): Whether every object is readable by anyone at its public address (off by default).
  - `items[].maxSizeMb` (integer or null, required): The most the bucket may hold, in MiB; null for no limit.
  - `items[].status` (string, required): One of the known values (creating, running, failed, deleting). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `items[].statusReason` (string or null, required): Why it is `failed`; null otherwise.
  - `items[].projects` (array of object, required): The projects it is connected to: those with an app attached to it.
    - `items[].projects[].id` (string, required)
    - `items[].projects[].slug` (string, required)
    - `items[].projects[].name` (string, required)
  - `items[].attachments` (array of object, required)
    - `items[].attachments[].appId` (string, required)
    - `items[].attachments[].app` (string, required): The app's slug.
    - `items[].attachments[].projectId` (string, required): The project the app is in.
    - `items[].attachments[].project` (string, required): That project's slug.
    - `items[].attachments[].prefix` (string, required): What the injected variables start with: `S3` gives `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, ...
    - `items[].attachments[].accessKeyId` (string, required): The S3 access key made for this app. Its secret is shown only to those who may read secrets.
    - `items[].attachments[].environments` (array of "production" | "preview", required): Which environments of the app get the variables: `production`, `preview`, or both (the default).
    - `items[].attachments[].sensitive` (boolean, required)
  - `items[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].updatedBy` (object, required): Who changed it last.
    - `items[].updatedBy.type` ("user", required)
    - `items[].updatedBy.userId` (string or null, required)
    - `items[].updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/buckets" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: none. MCP: `list_databases`, `list_buckets`.

#### `POST /v1/projects/{project}/buckets`

Create a bucket in a project: private by default, reachable with access keys or signed URLs. The first bucket on the server also starts the storage container, so it takes longer. Answers 202 with the bucket `creating`; read it until it is `running`. Needs a project admin.

Operation id: `bucketsCreate`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.

Body (JSON):

- `name` (string, required): Lowercase letters, digits and dashes. Unique in the account.
- `public` (boolean): Default false. A public bucket's objects can be read by anyone.
- `maxSizeMb` (integer): A size limit in MiB. Default: none.

Answer (status 202):

- `id` (string, required)
- `name` (string, required): Unique in the account.
- `public` (boolean, required): Whether every object is readable by anyone at its public address (off by default).
- `maxSizeMb` (integer or null, required): The most the bucket may hold, in MiB; null for no limit.
- `status` (string, required): One of the known values (creating, running, failed, deleting). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `statusReason` (string or null, required): Why it is `failed`; null otherwise.
- `projects` (array of object, required): The projects it is connected to: those with an app attached to it.
  - `projects[].id` (string, required)
  - `projects[].slug` (string, required)
  - `projects[].name` (string, required)
- `attachments` (array of object, required)
  - `attachments[].appId` (string, required)
  - `attachments[].app` (string, required): The app's slug.
  - `attachments[].projectId` (string, required): The project the app is in.
  - `attachments[].project` (string, required): That project's slug.
  - `attachments[].prefix` (string, required): What the injected variables start with: `S3` gives `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, ...
  - `attachments[].accessKeyId` (string, required): The S3 access key made for this app. Its secret is shown only to those who may read secrets.
  - `attachments[].environments` (array of "production" | "preview", required): Which environments of the app get the variables: `production`, `preview`, or both (the default).
  - `attachments[].sensitive` (boolean, required)
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedBy` (object, required): Who changed it last.
  - `updatedBy.type` ("user", required)
  - `updatedBy.userId` (string or null, required)
  - `updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/buckets" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"<name>"}'
````

CLI: none. MCP: `create_bucket`.

#### `GET /v1/projects/{project}/buckets/{bucket}`

One bucket with its endpoint, region, platform bucket name, public address and what it holds. The attachments' access keys (secrets included) are returned only to the owner, a project admin, or a token with `secrets:read`; for anyone else `credentials` is null.

Operation id: `bucketsGet`.

Access: A session or any valid token. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.
- `bucket` (string, required): The bucket's name or id (`bkt_...`).

Answer (status 200):

- `id` (string, required)
- `name` (string, required): Unique in the account.
- `public` (boolean, required): Whether every object is readable by anyone at its public address (off by default).
- `maxSizeMb` (integer or null, required): The most the bucket may hold, in MiB; null for no limit.
- `status` (string, required): One of the known values (creating, running, failed, deleting). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `statusReason` (string or null, required): Why it is `failed`; null otherwise.
- `projects` (array of object, required): The projects it is connected to: those with an app attached to it.
  - `projects[].id` (string, required)
  - `projects[].slug` (string, required)
  - `projects[].name` (string, required)
- `attachments` (array of object, required)
  - `attachments[].appId` (string, required)
  - `attachments[].app` (string, required): The app's slug.
  - `attachments[].projectId` (string, required): The project the app is in.
  - `attachments[].project` (string, required): That project's slug.
  - `attachments[].prefix` (string, required): What the injected variables start with: `S3` gives `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, ...
  - `attachments[].accessKeyId` (string, required): The S3 access key made for this app. Its secret is shown only to those who may read secrets.
  - `attachments[].environments` (array of "production" | "preview", required): Which environments of the app get the variables: `production`, `preview`, or both (the default).
  - `attachments[].sensitive` (boolean, required)
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedBy` (object, required): Who changed it last.
  - `updatedBy.type` ("user", required)
  - `updatedBy.userId` (string or null, required)
  - `updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.
- `access` (object, required)
  - `access.endpoint` (string or null, required): Null when the server has no address a name can be made from. The S3 endpoint, path style (`<endpoint>/<bucket>/<key>`), reachable from browsers. What an attached app is given.
  - `access.region` (string, required): Always `garage`: any S3 library needs some region string.
  - `access.bucket` (string, required): The bucket's name on the endpoint: the platform's own, not the name you chose.
  - `access.publicUrl` (string or null, required): Where objects are readable by anyone (`<publicUrl>/<key>`); null while the bucket is private.
  - `access.usage` (object or null, required): What it holds now; null when that cannot be read.
    - `access.usage.objects` (integer, required)
    - `access.usage.bytes` (integer, required)
- `credentials` (array of object or null, required): The access keys of the attachments, secrets included. Null unless the caller may read secrets (the owner, a project admin, or a token with `secrets:read`).

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/buckets/<bucket>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: none. MCP: `get_bucket`.

#### `PATCH /v1/projects/{project}/buckets/{bucket}`

Make a bucket public or private, or change its size limit. Public means every object is readable by anyone at `<publicUrl>/<key>`; private again closes it at once. Needs a project admin.

Operation id: `bucketsUpdate`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `bucket` (string, required): The bucket's name or id (`bkt_...`).

Body (JSON):

- `public` (boolean)
- `maxSizeMb` (integer or null): The new limit in MiB, or null for none.

Answer (status 200):

- `id` (string, required)
- `name` (string, required): Unique in the account.
- `public` (boolean, required): Whether every object is readable by anyone at its public address (off by default).
- `maxSizeMb` (integer or null, required): The most the bucket may hold, in MiB; null for no limit.
- `status` (string, required): One of the known values (creating, running, failed, deleting). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `statusReason` (string or null, required): Why it is `failed`; null otherwise.
- `projects` (array of object, required): The projects it is connected to: those with an app attached to it.
  - `projects[].id` (string, required)
  - `projects[].slug` (string, required)
  - `projects[].name` (string, required)
- `attachments` (array of object, required)
  - `attachments[].appId` (string, required)
  - `attachments[].app` (string, required): The app's slug.
  - `attachments[].projectId` (string, required): The project the app is in.
  - `attachments[].project` (string, required): That project's slug.
  - `attachments[].prefix` (string, required): What the injected variables start with: `S3` gives `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, ...
  - `attachments[].accessKeyId` (string, required): The S3 access key made for this app. Its secret is shown only to those who may read secrets.
  - `attachments[].environments` (array of "production" | "preview", required): Which environments of the app get the variables: `production`, `preview`, or both (the default).
  - `attachments[].sensitive` (boolean, required)
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedBy` (object, required): Who changed it last.
  - `updatedBy.type` ("user", required)
  - `updatedBy.userId` (string or null, required)
  - `updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X PATCH "$SERVER_URL/v1/projects/<project>/buckets/<bucket>" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: none. MCP: `update_bucket`.

#### `DELETE /v1/projects/{project}/buckets/{bucket}`

Delete a bucket and every object in it. Cannot be undone; a dry run names how many objects and how much data would be lost. Refused while apps are attached unless `force` is true (they lose their storage variables from their next deploy). Needs a project admin and the `delete` scope.

Operation id: `bucketsDelete`.

Access: A session, or a token with the `delete` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `bucket` (string, required): The bucket's name or id (`bkt_...`).

Query:

- `force` (boolean): Delete even though apps are attached to it.

Answer (status 200):

- `id` (string, required)
- `deleted` (true, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/projects/<project>/buckets/<bucket>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: none. MCP: `delete_bucket`.

#### `POST /v1/projects/{project}/buckets/{bucket}/attachments`

Attach a bucket to an app in the same project: an access key with read and write on that bucket is made for the app, and `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` (and `S3_PUBLIC_URL` for a public bucket) are injected from the app's next deploy, into production and previews. The bucket's CORS rule then allows the app's addresses. Needs the developer role; anyone but the owner connects only one already connected to a project they belong to (a new one's first connection is the owner's).

Operation id: `bucketsAttach`.

Access: A session, or a token with the `deploy` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `bucket` (string, required): The bucket's name or id (`bkt_...`).

Body (JSON):

- `app` (string, required): The app's slug or id, in the project the route names.
- `prefix` (string): What the variables start with. Default `S3`. An app attached to two buckets needs a different prefix for each. Only the default also sets the `AWS_*` variables.
- `environments` (array of "production" | "preview"): Which environments of the app get the variables: `production`, `preview`, or both (the default).
- `sensitive` (boolean): Whether the endpoint, region and bucket name are secrets too (the default). The access key and secret always are.

Answer (status 201):

- `bucket` (object, required)
  - `bucket.id` (string, required)
  - `bucket.name` (string, required): Unique in the account.
  - `bucket.public` (boolean, required): Whether every object is readable by anyone at its public address (off by default).
  - `bucket.maxSizeMb` (integer or null, required): The most the bucket may hold, in MiB; null for no limit.
  - `bucket.status` (string, required): One of the known values (creating, running, failed, deleting). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `bucket.statusReason` (string or null, required): Why it is `failed`; null otherwise.
  - `bucket.projects` (array of object, required): The projects it is connected to: those with an app attached to it.
    - `bucket.projects[].id` (string, required)
    - `bucket.projects[].slug` (string, required)
    - `bucket.projects[].name` (string, required)
  - `bucket.attachments` (array of object, required)
    - `bucket.attachments[].appId` (string, required)
    - `bucket.attachments[].app` (string, required): The app's slug.
    - `bucket.attachments[].projectId` (string, required): The project the app is in.
    - `bucket.attachments[].project` (string, required): That project's slug.
    - `bucket.attachments[].prefix` (string, required): What the injected variables start with: `S3` gives `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, ...
    - `bucket.attachments[].accessKeyId` (string, required): The S3 access key made for this app. Its secret is shown only to those who may read secrets.
    - `bucket.attachments[].environments` (array of "production" | "preview", required): Which environments of the app get the variables: `production`, `preview`, or both (the default).
    - `bucket.attachments[].sensitive` (boolean, required)
  - `bucket.createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `bucket.updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `bucket.updatedBy` (object, required): Who changed it last.
    - `bucket.updatedBy.type` ("user", required)
    - `bucket.updatedBy.userId` (string or null, required)
    - `bucket.updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.
- `attachment` (object, required)
  - `attachment.appId` (string, required)
  - `attachment.app` (string, required): The app's slug.
  - `attachment.projectId` (string, required): The project the app is in.
  - `attachment.project` (string, required): That project's slug.
  - `attachment.prefix` (string, required): What the injected variables start with: `S3` gives `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, ...
  - `attachment.accessKeyId` (string, required): The S3 access key made for this app. Its secret is shown only to those who may read secrets.
  - `attachment.environments` (array of "production" | "preview", required): Which environments of the app get the variables: `production`, `preview`, or both (the default).
  - `attachment.sensitive` (boolean, required)
- `variables` (array of string, required): The names of the variables the app gets from its next deploy.
- `appliesOnNextDeploy` (true, required)
- `note` (string, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/buckets/<bucket>/attachments" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"app":"<app>"}'
````

CLI: none. MCP: `attach_bucket`.

#### `DELETE /v1/projects/{project}/buckets/{bucket}/attachments/{app}`

Detach a bucket from an app: its access key is deleted (it stops working at once) and the variables go from the app's next deploy. The objects stay. Needs the developer role.

Operation id: `bucketsDetach`.

Access: A session, or a token with the `deploy` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `bucket` (string, required): The bucket's name or id (`bkt_...`).
- `app` (string, required): The attached app's slug or id.

Answer (status 200):

- `id` (string, required)
- `appId` (string, required)
- `detached` (true, required)
- `appliesOnNextDeploy` (true, required)
- `note` (string, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/projects/<project>/buckets/<bucket>/attachments/<app>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: none. MCP: `detach_bucket`.

#### `GET /v1/projects/{project}/buckets/{bucket}/objects`

List what a bucket holds one folder at a time: the `folders` and the `items` directly under `prefix`, in key order, a page at a time (`cursor`). Needs the bucket running. A viewer may read.

Operation id: `bucketsObjectsList`.

Access: A session, or a token with the `deploy` scope. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.
- `bucket` (string, required): The bucket's name or id (`bkt_...`).

Query:

- `prefix` (string): The folder to list: empty for the top, else ending in `/`. Default: `""`.
- `cursor` (string): Opaque. Pass the previous page's `nextCursor`.
- `limit` (integer): How many entries to return, 1 to 1000. Default: `100`.

Answer (status 200):

- `prefix` (string, required): The folder listed: empty for the top, else ending in `/`.
- `folders` (array of string, required): The folders directly under the prefix, each as a whole prefix ending in `/`.
- `items` (array of object, required): The objects directly under the prefix.
  - `items[].key` (string, required): The whole key, folders included: `photos/2026/cat.png`.
  - `items[].size` (integer, required): Bytes.
  - `items[].lastModified` (string (date-time) or null, required)
- `nextCursor` (string or null, required): Pass it as `cursor` to get the next page of this folder; null means the end.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/buckets/<bucket>/objects" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: none. MCP: `list_objects`.

#### `GET /v1/projects/{project}/buckets/{bucket}/objects/download`

A signed address that downloads one object, valid for 15 minutes. It reads the file straight from the storage, not through the server. A viewer may read.

Operation id: `bucketsObjectsDownload`.

Access: A session, or a token with the `deploy` scope. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.
- `bucket` (string, required): The bucket's name or id (`bkt_...`).

Query:

- `key` (string, required): The object's key, for example `photos/cat.png`. A `/` makes a folder.

Answer (status 200):

- `key` (string, required)
- `method` ("GET" | "PUT", required)
- `url` (string, required): Send the request to this address: an upload is a `PUT` of the file as the body (its `Content-Type` becomes the object's type), a download a `GET`. No other header is needed.
- `expiresAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/buckets/<bucket>/objects/download?key=%3Ckey%3E" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: none. MCP: none.

#### `POST /v1/projects/{project}/buckets/{bucket}/objects/upload`

A signed address that uploads one object (a `PUT` of the file), valid for 15 minutes. The bucket's size limit still applies, and a key that exists is replaced. Needs the developer role.

Operation id: `bucketsObjectsUpload`.

Access: A session, or a token with the `deploy` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `bucket` (string, required): The bucket's name or id (`bkt_...`).

Body (JSON):

- `key` (string, required): The object's key, for example `photos/cat.png`. A `/` makes a folder.

Answer (status 200):

- `key` (string, required)
- `method` ("GET" | "PUT", required)
- `url` (string, required): Send the request to this address: an upload is a `PUT` of the file as the body (its `Content-Type` becomes the object's type), a download a `GET`. No other header is needed.
- `expiresAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/buckets/<bucket>/objects/upload" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"key":"<key>"}'
````

CLI: none. MCP: none.

#### `POST /v1/projects/{project}/buckets/{bucket}/objects/delete`

Delete one object. Cannot be undone; a dry run says how large it is. Needs a project admin and the `delete` scope.

Operation id: `bucketsObjectsDelete`.

Access: A session, or a token with the `delete` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `bucket` (string, required): The bucket's name or id (`bkt_...`).

Body (JSON):

- `key` (string, required): The object's key, for example `photos/cat.png`. A `/` makes a folder.

Answer (status 200):

- `key` (string, required)
- `deleted` (true, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/buckets/<bucket>/objects/delete" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"key":"<key>"}'
````

CLI: none. MCP: none.

## Databases and buckets (account level)

#### `GET /v1/storage`

List the account's storage: databases (Postgres, Valkey) and buckets, each with its status and the projects it is connected to (through an app attached to it). The owner sees all of it, anyone else the stores connected to their projects. `project` narrows it to one project's stores. Never shows credentials.

Operation id: `storageList`.

Access: A session or any valid token. Role: no project role is needed (or the handler decides what you may see).

Query:

- `project` (string): Only the stores connected to this project (slug or id).

Answer (status 200):

- `services` (array of object, required)
  - `services[].id` (string, required)
  - `services[].kind` (string, required): One of the known values (postgres, redis). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `services[].name` (string, required)
  - `services[].slug` (string, required): Unique in the account. It is also the host name apps use to reach the service on its private network.
  - `services[].version` (string, required): The major version, for example `18` (Postgres) or `9` (Redis, which runs Valkey 9).
  - `services[].status` (string, required): One of the known values (creating, running, stopped, failed, deleting). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `services[].statusReason` (string or null, required): Why it is `failed`; null otherwise.
  - `services[].memoryMb` (integer, required): The container's memory limit.
  - `services[].extensions` (array of string, required): The Postgres extensions it was created with, for example `vector`; empty for a plain database and for Redis. Fixed for the database's life.
  - `services[].publicAccess` (boolean, required): Whether the database's port is published on the server (off by default).
  - `services[].projects` (array of object, required): The projects it is connected to: those with an app attached to it.
    - `services[].projects[].id` (string, required)
    - `services[].projects[].slug` (string, required)
    - `services[].projects[].name` (string, required)
  - `services[].attachments` (array of object, required)
    - `services[].attachments[].appId` (string, required)
    - `services[].attachments[].app` (string, required): The app's slug.
    - `services[].attachments[].projectId` (string, required): The project the app is in.
    - `services[].attachments[].project` (string, required): That project's slug.
    - `services[].attachments[].variable` (string, required): The environment variable the connection string is injected as.
    - `services[].attachments[].environments` (array of "production" | "preview", required): Which environments of the app get the variables: `production`, `preview`, or both (the default).
    - `services[].attachments[].sensitive` (boolean, required)
  - `services[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `services[].updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `services[].updatedBy` (object, required): Who changed it last.
    - `services[].updatedBy.type` ("user", required)
    - `services[].updatedBy.userId` (string or null, required)
    - `services[].updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.
- `buckets` (array of object, required)
  - `buckets[].id` (string, required)
  - `buckets[].name` (string, required): Unique in the account.
  - `buckets[].public` (boolean, required): Whether every object is readable by anyone at its public address (off by default).
  - `buckets[].maxSizeMb` (integer or null, required): The most the bucket may hold, in MiB; null for no limit.
  - `buckets[].status` (string, required): One of the known values (creating, running, failed, deleting). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `buckets[].statusReason` (string or null, required): Why it is `failed`; null otherwise.
  - `buckets[].projects` (array of object, required): The projects it is connected to: those with an app attached to it.
    - `buckets[].projects[].id` (string, required)
    - `buckets[].projects[].slug` (string, required)
    - `buckets[].projects[].name` (string, required)
  - `buckets[].attachments` (array of object, required)
    - `buckets[].attachments[].appId` (string, required)
    - `buckets[].attachments[].app` (string, required): The app's slug.
    - `buckets[].attachments[].projectId` (string, required): The project the app is in.
    - `buckets[].attachments[].project` (string, required): That project's slug.
    - `buckets[].attachments[].prefix` (string, required): What the injected variables start with: `S3` gives `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, ...
    - `buckets[].attachments[].accessKeyId` (string, required): The S3 access key made for this app. Its secret is shown only to those who may read secrets.
    - `buckets[].attachments[].environments` (array of "production" | "preview", required): Which environments of the app get the variables: `production`, `preview`, or both (the default).
    - `buckets[].attachments[].sensitive` (boolean, required)
  - `buckets[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `buckets[].updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `buckets[].updatedBy` (object, required): Who changed it last.
    - `buckets[].updatedBy.type` ("user", required)
    - `buckets[].updatedBy.userId` (string or null, required)
    - `buckets[].updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/storage" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp buckets list`, `camp db list`. MCP: `list_databases`, `list_buckets`.

#### `POST /v1/storage/services`

Create a database in the account: its own container and volume on a private network, with a generated password, not reachable from the internet. Answers 202 with the database `creating`. Connect it to apps afterwards. Owner only.

Operation id: `storageServicesCreate`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `kind` ("postgres" | "redis", required)
- `name` (string, required)
- `version` (string): The major version: 16, 17 or 18 for Postgres (default 18); 9 for Redis (default 9).
- `memoryMb` (integer): The container's memory limit in MiB, 128 to 16384. Default 256 (128 for Redis).
- `extensions` (array of "vector"): Postgres only: extensions to create the database with. `vector` runs the pgvector image and makes the `vector` extension in the database. Cannot be added to or removed from the database later.

Answer (status 202):

- `id` (string, required)
- `kind` (string, required): One of the known values (postgres, redis). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `name` (string, required)
- `slug` (string, required): Unique in the account. It is also the host name apps use to reach the service on its private network.
- `version` (string, required): The major version, for example `18` (Postgres) or `9` (Redis, which runs Valkey 9).
- `status` (string, required): One of the known values (creating, running, stopped, failed, deleting). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `statusReason` (string or null, required): Why it is `failed`; null otherwise.
- `memoryMb` (integer, required): The container's memory limit.
- `extensions` (array of string, required): The Postgres extensions it was created with, for example `vector`; empty for a plain database and for Redis. Fixed for the database's life.
- `publicAccess` (boolean, required): Whether the database's port is published on the server (off by default).
- `projects` (array of object, required): The projects it is connected to: those with an app attached to it.
  - `projects[].id` (string, required)
  - `projects[].slug` (string, required)
  - `projects[].name` (string, required)
- `attachments` (array of object, required)
  - `attachments[].appId` (string, required)
  - `attachments[].app` (string, required): The app's slug.
  - `attachments[].projectId` (string, required): The project the app is in.
  - `attachments[].project` (string, required): That project's slug.
  - `attachments[].variable` (string, required): The environment variable the connection string is injected as.
  - `attachments[].environments` (array of "production" | "preview", required): Which environments of the app get the variables: `production`, `preview`, or both (the default).
  - `attachments[].sensitive` (boolean, required)
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedBy` (object, required): Who changed it last.
  - `updatedBy.type` ("user", required)
  - `updatedBy.userId` (string or null, required)
  - `updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/storage/services" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"kind":"postgres","name":"<name>"}'
````

CLI: `camp db create`. MCP: `create_database`.

#### `GET /v1/storage/services/{service}`

One database with its connection details and the apps it is connected to. The connection (password included) is returned to the owner, a project admin of a connected project, or a token with `secrets:read`; for anyone else it is null.

Operation id: `storageServicesGet`.

Access: A session or any valid token. Role: no project role is needed (or the handler decides what you may see).

Path parameters:

- `service` (string, required): The database's slug or id (`svc_...`).

Answer (status 200):

- `id` (string, required)
- `kind` (string, required): One of the known values (postgres, redis). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `name` (string, required)
- `slug` (string, required): Unique in the account. It is also the host name apps use to reach the service on its private network.
- `version` (string, required): The major version, for example `18` (Postgres) or `9` (Redis, which runs Valkey 9).
- `status` (string, required): One of the known values (creating, running, stopped, failed, deleting). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `statusReason` (string or null, required): Why it is `failed`; null otherwise.
- `memoryMb` (integer, required): The container's memory limit.
- `extensions` (array of string, required): The Postgres extensions it was created with, for example `vector`; empty for a plain database and for Redis. Fixed for the database's life.
- `publicAccess` (boolean, required): Whether the database's port is published on the server (off by default).
- `projects` (array of object, required): The projects it is connected to: those with an app attached to it.
  - `projects[].id` (string, required)
  - `projects[].slug` (string, required)
  - `projects[].name` (string, required)
- `attachments` (array of object, required)
  - `attachments[].appId` (string, required)
  - `attachments[].app` (string, required): The app's slug.
  - `attachments[].projectId` (string, required): The project the app is in.
  - `attachments[].project` (string, required): That project's slug.
  - `attachments[].variable` (string, required): The environment variable the connection string is injected as.
  - `attachments[].environments` (array of "production" | "preview", required): Which environments of the app get the variables: `production`, `preview`, or both (the default).
  - `attachments[].sensitive` (boolean, required)
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedBy` (object, required): Who changed it last.
  - `updatedBy.type` ("user", required)
  - `updatedBy.userId` (string or null, required)
  - `updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.
- `connection` (object or null, required): Null unless the caller may read secrets (the owner, a project admin, or a token with `secrets:read`).
  - `connection.host` (string, required): The host apps use on the private network: the service's slug.
  - `connection.port` (integer, required)
  - `connection.database` (string, required): Empty for Redis.
  - `connection.user` (string, required): `default` for Redis, whose one password belongs to its default user.
  - `connection.password` (string, required)
  - `connection.url` (string, required): The connection string an attached app gets: `postgresql://user:password@host:5432/database`, or `redis://default:password@host:6379` for Redis. Works from inside the private network only.
  - `connection.publicUrl` (string or null, required): The connection string from outside, with `sslmode=require`; null while public access is off, and always null for Redis, which is never public.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/storage/services/<service>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp db get`, `camp db psql`. MCP: `get_database`.

#### `PATCH /v1/storage/services/{service}`

Change a database's memory limit. The container is recreated on its volume, so it restarts and connections drop for a few seconds. Answers 202. Owner only.

Operation id: `storageServicesUpdate`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `service` (string, required): The database's slug or id (`svc_...`).

Body (JSON):

- `memoryMb` (integer, required): The container's memory limit in MiB, 128 to 16384. Default 256 (128 for Redis).

Answer (status 202):

- `id` (string, required)
- `kind` (string, required): One of the known values (postgres, redis). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `name` (string, required)
- `slug` (string, required): Unique in the account. It is also the host name apps use to reach the service on its private network.
- `version` (string, required): The major version, for example `18` (Postgres) or `9` (Redis, which runs Valkey 9).
- `status` (string, required): One of the known values (creating, running, stopped, failed, deleting). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `statusReason` (string or null, required): Why it is `failed`; null otherwise.
- `memoryMb` (integer, required): The container's memory limit.
- `extensions` (array of string, required): The Postgres extensions it was created with, for example `vector`; empty for a plain database and for Redis. Fixed for the database's life.
- `publicAccess` (boolean, required): Whether the database's port is published on the server (off by default).
- `projects` (array of object, required): The projects it is connected to: those with an app attached to it.
  - `projects[].id` (string, required)
  - `projects[].slug` (string, required)
  - `projects[].name` (string, required)
- `attachments` (array of object, required)
  - `attachments[].appId` (string, required)
  - `attachments[].app` (string, required): The app's slug.
  - `attachments[].projectId` (string, required): The project the app is in.
  - `attachments[].project` (string, required): That project's slug.
  - `attachments[].variable` (string, required): The environment variable the connection string is injected as.
  - `attachments[].environments` (array of "production" | "preview", required): Which environments of the app get the variables: `production`, `preview`, or both (the default).
  - `attachments[].sensitive` (boolean, required)
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedBy` (object, required): Who changed it last.
  - `updatedBy.type` ("user", required)
  - `updatedBy.userId` (string or null, required)
  - `updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X PATCH "$SERVER_URL/v1/storage/services/<service>" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"memoryMb":128}'
````

CLI: `camp db update`. MCP: `update_database`.

#### `DELETE /v1/storage/services/{service}`

Delete a database: it is disconnected from every app, and its container, volume (all the data) and network are removed. Cannot be undone; a dry run names what is lost. Owner only, with the `delete` scope for a token.

Operation id: `storageServicesDelete`.

Access: A session, or a token with the `delete` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `service` (string, required): The database's slug or id (`svc_...`).

Answer (status 200):

- `id` (string, required)
- `deleted` (true, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/storage/services/<service>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp db rm`. MCP: `delete_database`.

#### `POST /v1/storage/services/{service}/attachments`

Connect a database to an app in any project: the connection string is injected as a secret variable (`DATABASE_URL`, or `REDIS_URL`, by default) from the app's next deploy, into production and previews. Needs the developer role on the app's project; anyone but the owner connects only one already connected to a project they belong to (a new one's first connection is the owner's).

Operation id: `storageServicesAttach`.

Access: A session, or a token with the `deploy` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `service` (string, required): The database's slug or id (`svc_...`).

Body (JSON):

- `app` (string, required): The app's slug or id, in the project the route names.
- `variable` (string): The variable to inject. Default `DATABASE_URL` for Postgres, `REDIS_URL` for Redis.
- `environments` (array of "production" | "preview"): Which environments of the app get the variables: `production`, `preview`, or both (the default).
- `sensitive` (boolean): Whether the injected values are secrets (the default). A secret is never shown again in the dashboard or the API.
- `project` (string): The project of the app (slug or id). Not needed when `app` is an id.

Answer (status 201):

- `service` (object, required)
  - `service.id` (string, required)
  - `service.kind` (string, required): One of the known values (postgres, redis). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `service.name` (string, required)
  - `service.slug` (string, required): Unique in the account. It is also the host name apps use to reach the service on its private network.
  - `service.version` (string, required): The major version, for example `18` (Postgres) or `9` (Redis, which runs Valkey 9).
  - `service.status` (string, required): One of the known values (creating, running, stopped, failed, deleting). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `service.statusReason` (string or null, required): Why it is `failed`; null otherwise.
  - `service.memoryMb` (integer, required): The container's memory limit.
  - `service.extensions` (array of string, required): The Postgres extensions it was created with, for example `vector`; empty for a plain database and for Redis. Fixed for the database's life.
  - `service.publicAccess` (boolean, required): Whether the database's port is published on the server (off by default).
  - `service.projects` (array of object, required): The projects it is connected to: those with an app attached to it.
    - `service.projects[].id` (string, required)
    - `service.projects[].slug` (string, required)
    - `service.projects[].name` (string, required)
  - `service.attachments` (array of object, required)
    - `service.attachments[].appId` (string, required)
    - `service.attachments[].app` (string, required): The app's slug.
    - `service.attachments[].projectId` (string, required): The project the app is in.
    - `service.attachments[].project` (string, required): That project's slug.
    - `service.attachments[].variable` (string, required): The environment variable the connection string is injected as.
    - `service.attachments[].environments` (array of "production" | "preview", required): Which environments of the app get the variables: `production`, `preview`, or both (the default).
    - `service.attachments[].sensitive` (boolean, required)
  - `service.createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `service.updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `service.updatedBy` (object, required): Who changed it last.
    - `service.updatedBy.type` ("user", required)
    - `service.updatedBy.userId` (string or null, required)
    - `service.updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.
- `attachment` (object, required)
  - `attachment.appId` (string, required)
  - `attachment.app` (string, required): The app's slug.
  - `attachment.projectId` (string, required): The project the app is in.
  - `attachment.project` (string, required): That project's slug.
  - `attachment.variable` (string, required): The environment variable the connection string is injected as.
  - `attachment.environments` (array of "production" | "preview", required): Which environments of the app get the variables: `production`, `preview`, or both (the default).
  - `attachment.sensitive` (boolean, required)
- `appliesOnNextDeploy` (true, required)
- `note` (string, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/storage/services/<service>/attachments" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"app":"<app>"}'
````

CLI: `camp db attach`. MCP: `attach_database`.

#### `DELETE /v1/storage/services/{service}/attachments/{app}`

Disconnect a database from an app. The variable goes from the app's next deploy; the data stays in the database. Needs the developer role on the app's project.

Operation id: `storageServicesDetach`.

Access: A session, or a token with the `deploy` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `service` (string, required): The database's slug or id (`svc_...`).
- `app` (string, required): The app: its id (`app_...`), or its slug with `project` as a query parameter.

Query:

- `project` (string): The app's project (slug or id), when `app` is a slug.

Answer (status 200):

- `id` (string, required)
- `appId` (string, required)
- `detached` (true, required)
- `appliesOnNextDeploy` (true, required)
- `note` (string, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/storage/services/<service>/attachments/<app>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp db detach`. MCP: `detach_database`.

#### `POST /v1/storage/services/{service}/restart`

Restart a database: its container is recreated on the same volume. Connections drop for a few seconds. Answers 202. Owner only.

Operation id: `storageServicesRestart`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `service` (string, required): The database's slug or id (`svc_...`).

Answer (status 202):

- `id` (string, required)
- `kind` (string, required): One of the known values (postgres, redis). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `name` (string, required)
- `slug` (string, required): Unique in the account. It is also the host name apps use to reach the service on its private network.
- `version` (string, required): The major version, for example `18` (Postgres) or `9` (Redis, which runs Valkey 9).
- `status` (string, required): One of the known values (creating, running, stopped, failed, deleting). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `statusReason` (string or null, required): Why it is `failed`; null otherwise.
- `memoryMb` (integer, required): The container's memory limit.
- `extensions` (array of string, required): The Postgres extensions it was created with, for example `vector`; empty for a plain database and for Redis. Fixed for the database's life.
- `publicAccess` (boolean, required): Whether the database's port is published on the server (off by default).
- `projects` (array of object, required): The projects it is connected to: those with an app attached to it.
  - `projects[].id` (string, required)
  - `projects[].slug` (string, required)
  - `projects[].name` (string, required)
- `attachments` (array of object, required)
  - `attachments[].appId` (string, required)
  - `attachments[].app` (string, required): The app's slug.
  - `attachments[].projectId` (string, required): The project the app is in.
  - `attachments[].project` (string, required): That project's slug.
  - `attachments[].variable` (string, required): The environment variable the connection string is injected as.
  - `attachments[].environments` (array of "production" | "preview", required): Which environments of the app get the variables: `production`, `preview`, or both (the default).
  - `attachments[].sensitive` (boolean, required)
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedBy` (object, required): Who changed it last.
  - `updatedBy.type` ("user", required)
  - `updatedBy.userId` (string or null, required)
  - `updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/storage/services/<service>/restart" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp db restart`. MCP: `restart_database`.

#### `POST /v1/storage/services/{service}/public-access`

Turn a database's public access on or off (its port is published on the server, TLS required). The container is recreated, so it restarts. Owner only, with the `secrets:read` scope for a token.

Operation id: `storageServicesPublicAccess`.

Access: A session, or a token with the `secrets:read` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `service` (string, required): The database's slug or id (`svc_...`).

Body (JSON):

- `enabled` (boolean, required)

Answer (status 202):

- `service` (object, required)
  - `service.id` (string, required)
  - `service.kind` (string, required): One of the known values (postgres, redis). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `service.name` (string, required)
  - `service.slug` (string, required): Unique in the account. It is also the host name apps use to reach the service on its private network.
  - `service.version` (string, required): The major version, for example `18` (Postgres) or `9` (Redis, which runs Valkey 9).
  - `service.status` (string, required): One of the known values (creating, running, stopped, failed, deleting). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `service.statusReason` (string or null, required): Why it is `failed`; null otherwise.
  - `service.memoryMb` (integer, required): The container's memory limit.
  - `service.extensions` (array of string, required): The Postgres extensions it was created with, for example `vector`; empty for a plain database and for Redis. Fixed for the database's life.
  - `service.publicAccess` (boolean, required): Whether the database's port is published on the server (off by default).
  - `service.projects` (array of object, required): The projects it is connected to: those with an app attached to it.
    - `service.projects[].id` (string, required)
    - `service.projects[].slug` (string, required)
    - `service.projects[].name` (string, required)
  - `service.attachments` (array of object, required)
    - `service.attachments[].appId` (string, required)
    - `service.attachments[].app` (string, required): The app's slug.
    - `service.attachments[].projectId` (string, required): The project the app is in.
    - `service.attachments[].project` (string, required): That project's slug.
    - `service.attachments[].variable` (string, required): The environment variable the connection string is injected as.
    - `service.attachments[].environments` (array of "production" | "preview", required): Which environments of the app get the variables: `production`, `preview`, or both (the default).
    - `service.attachments[].sensitive` (boolean, required)
  - `service.createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `service.updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `service.updatedBy` (object, required): Who changed it last.
    - `service.updatedBy.type` ("user", required)
    - `service.updatedBy.userId` (string or null, required)
    - `service.updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.
- `warning` (string or null, required): Set when public access is on.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/storage/services/<service>/public-access" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"enabled":true}'
````

CLI: `camp db public`. MCP: none.

#### `POST /v1/storage/services/{service}/restore`

Restore one Postgres database from one of its own backups: the dump replaces what it holds, in one transaction. Connected apps keep running. Needs a project admin of a connected project or the owner, and the `delete` scope for a token. A dry run says what is replaced.

Operation id: `storageServicesRestore`.

Access: A session, or a token with the `delete` scope. Role: no project role is needed (or the handler decides what you may see).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `service` (string, required): The database's slug or id (`svc_...`).

Body (JSON):

- `backup` (string, required): The backup to restore, one of this database's own.

Answer (status 200):

- `id` (string, required)
- `backup` (string, required)
- `restored` (true, required)
- `durationMs` (integer, required)
- `note` (string, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/storage/services/<service>/restore" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"backup":"<backup>"}'
````

CLI: `camp db restore`. MCP: `restore_database`.

#### `POST /v1/storage/buckets`

Create a bucket in the account: private by default, reachable with access keys or signed URLs. The first bucket on the server also starts the storage container. Answers 202 with the bucket `creating`. Connect it to apps afterwards. Owner only.

Operation id: `storageBucketsCreate`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `name` (string, required): Lowercase letters, digits and dashes. Unique in the account.
- `public` (boolean): Default false. A public bucket's objects can be read by anyone.
- `maxSizeMb` (integer): A size limit in MiB. Default: none.

Answer (status 202):

- `id` (string, required)
- `name` (string, required): Unique in the account.
- `public` (boolean, required): Whether every object is readable by anyone at its public address (off by default).
- `maxSizeMb` (integer or null, required): The most the bucket may hold, in MiB; null for no limit.
- `status` (string, required): One of the known values (creating, running, failed, deleting). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `statusReason` (string or null, required): Why it is `failed`; null otherwise.
- `projects` (array of object, required): The projects it is connected to: those with an app attached to it.
  - `projects[].id` (string, required)
  - `projects[].slug` (string, required)
  - `projects[].name` (string, required)
- `attachments` (array of object, required)
  - `attachments[].appId` (string, required)
  - `attachments[].app` (string, required): The app's slug.
  - `attachments[].projectId` (string, required): The project the app is in.
  - `attachments[].project` (string, required): That project's slug.
  - `attachments[].prefix` (string, required): What the injected variables start with: `S3` gives `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, ...
  - `attachments[].accessKeyId` (string, required): The S3 access key made for this app. Its secret is shown only to those who may read secrets.
  - `attachments[].environments` (array of "production" | "preview", required): Which environments of the app get the variables: `production`, `preview`, or both (the default).
  - `attachments[].sensitive` (boolean, required)
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedBy` (object, required): Who changed it last.
  - `updatedBy.type` ("user", required)
  - `updatedBy.userId` (string or null, required)
  - `updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/storage/buckets" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"<name>"}'
````

CLI: `camp buckets create`. MCP: `create_bucket`.

#### `GET /v1/storage/buckets/{bucket}`

One bucket with its endpoint, region, platform bucket name, public address, what it holds and the apps it is connected to. The access keys (secrets included) go to the owner, a project admin of a connected project, or a token with `secrets:read`; for anyone else `credentials` is null.

Operation id: `storageBucketsGet`.

Access: A session or any valid token. Role: no project role is needed (or the handler decides what you may see).

Path parameters:

- `bucket` (string, required): The bucket's name or id (`bkt_...`).

Answer (status 200):

- `id` (string, required)
- `name` (string, required): Unique in the account.
- `public` (boolean, required): Whether every object is readable by anyone at its public address (off by default).
- `maxSizeMb` (integer or null, required): The most the bucket may hold, in MiB; null for no limit.
- `status` (string, required): One of the known values (creating, running, failed, deleting). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `statusReason` (string or null, required): Why it is `failed`; null otherwise.
- `projects` (array of object, required): The projects it is connected to: those with an app attached to it.
  - `projects[].id` (string, required)
  - `projects[].slug` (string, required)
  - `projects[].name` (string, required)
- `attachments` (array of object, required)
  - `attachments[].appId` (string, required)
  - `attachments[].app` (string, required): The app's slug.
  - `attachments[].projectId` (string, required): The project the app is in.
  - `attachments[].project` (string, required): That project's slug.
  - `attachments[].prefix` (string, required): What the injected variables start with: `S3` gives `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, ...
  - `attachments[].accessKeyId` (string, required): The S3 access key made for this app. Its secret is shown only to those who may read secrets.
  - `attachments[].environments` (array of "production" | "preview", required): Which environments of the app get the variables: `production`, `preview`, or both (the default).
  - `attachments[].sensitive` (boolean, required)
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedBy` (object, required): Who changed it last.
  - `updatedBy.type` ("user", required)
  - `updatedBy.userId` (string or null, required)
  - `updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.
- `access` (object, required)
  - `access.endpoint` (string or null, required): Null when the server has no address a name can be made from. The S3 endpoint, path style (`<endpoint>/<bucket>/<key>`), reachable from browsers. What an attached app is given.
  - `access.region` (string, required): Always `garage`: any S3 library needs some region string.
  - `access.bucket` (string, required): The bucket's name on the endpoint: the platform's own, not the name you chose.
  - `access.publicUrl` (string or null, required): Where objects are readable by anyone (`<publicUrl>/<key>`); null while the bucket is private.
  - `access.usage` (object or null, required): What it holds now; null when that cannot be read.
    - `access.usage.objects` (integer, required)
    - `access.usage.bytes` (integer, required)
- `credentials` (array of object or null, required): The access keys of the attachments, secrets included. Null unless the caller may read secrets (the owner, a project admin, or a token with `secrets:read`).

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/storage/buckets/<bucket>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp buckets get`. MCP: `get_bucket`.

#### `PATCH /v1/storage/buckets/{bucket}`

Make a bucket public or private, or change its size limit. Public means every object is readable by anyone; private again closes it at once. Owner only.

Operation id: `storageBucketsUpdate`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `bucket` (string, required): The bucket's name or id (`bkt_...`).

Body (JSON):

- `public` (boolean)
- `maxSizeMb` (integer or null): The new limit in MiB, or null for none.

Answer (status 200):

- `id` (string, required)
- `name` (string, required): Unique in the account.
- `public` (boolean, required): Whether every object is readable by anyone at its public address (off by default).
- `maxSizeMb` (integer or null, required): The most the bucket may hold, in MiB; null for no limit.
- `status` (string, required): One of the known values (creating, running, failed, deleting). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `statusReason` (string or null, required): Why it is `failed`; null otherwise.
- `projects` (array of object, required): The projects it is connected to: those with an app attached to it.
  - `projects[].id` (string, required)
  - `projects[].slug` (string, required)
  - `projects[].name` (string, required)
- `attachments` (array of object, required)
  - `attachments[].appId` (string, required)
  - `attachments[].app` (string, required): The app's slug.
  - `attachments[].projectId` (string, required): The project the app is in.
  - `attachments[].project` (string, required): That project's slug.
  - `attachments[].prefix` (string, required): What the injected variables start with: `S3` gives `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, ...
  - `attachments[].accessKeyId` (string, required): The S3 access key made for this app. Its secret is shown only to those who may read secrets.
  - `attachments[].environments` (array of "production" | "preview", required): Which environments of the app get the variables: `production`, `preview`, or both (the default).
  - `attachments[].sensitive` (boolean, required)
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedBy` (object, required): Who changed it last.
  - `updatedBy.type` ("user", required)
  - `updatedBy.userId` (string or null, required)
  - `updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X PATCH "$SERVER_URL/v1/storage/buckets/<bucket>" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: `camp buckets update`. MCP: `update_bucket`.

#### `DELETE /v1/storage/buckets/{bucket}`

Delete a bucket and every object in it. Cannot be undone; a dry run names how many objects and how much data would be lost. Refused while apps are connected unless `force` is true. Owner only, with the `delete` scope for a token.

Operation id: `storageBucketsDelete`.

Access: A session, or a token with the `delete` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `bucket` (string, required): The bucket's name or id (`bkt_...`).

Query:

- `force` (boolean): Delete even though apps are attached to it.

Answer (status 200):

- `id` (string, required)
- `deleted` (true, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/storage/buckets/<bucket>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp buckets rm`. MCP: `delete_bucket`.

#### `POST /v1/storage/buckets/{bucket}/attachments`

Connect a bucket to an app in any project: an access key with read and write on that bucket is made for the app, and `S3_*` variables are injected from the app's next deploy, into production and previews. Needs the developer role on the app's project; anyone but the owner connects only one already connected to a project they belong to (a new one's first connection is the owner's).

Operation id: `storageBucketsAttach`.

Access: A session, or a token with the `deploy` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `bucket` (string, required): The bucket's name or id (`bkt_...`).

Body (JSON):

- `app` (string, required): The app's slug or id, in the project the route names.
- `prefix` (string): What the variables start with. Default `S3`. An app attached to two buckets needs a different prefix for each. Only the default also sets the `AWS_*` variables.
- `environments` (array of "production" | "preview"): Which environments of the app get the variables: `production`, `preview`, or both (the default).
- `sensitive` (boolean): Whether the endpoint, region and bucket name are secrets too (the default). The access key and secret always are.
- `project` (string): The project of the app (slug or id). Not needed when `app` is an id.

Answer (status 201):

- `bucket` (object, required)
  - `bucket.id` (string, required)
  - `bucket.name` (string, required): Unique in the account.
  - `bucket.public` (boolean, required): Whether every object is readable by anyone at its public address (off by default).
  - `bucket.maxSizeMb` (integer or null, required): The most the bucket may hold, in MiB; null for no limit.
  - `bucket.status` (string, required): One of the known values (creating, running, failed, deleting). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `bucket.statusReason` (string or null, required): Why it is `failed`; null otherwise.
  - `bucket.projects` (array of object, required): The projects it is connected to: those with an app attached to it.
    - `bucket.projects[].id` (string, required)
    - `bucket.projects[].slug` (string, required)
    - `bucket.projects[].name` (string, required)
  - `bucket.attachments` (array of object, required)
    - `bucket.attachments[].appId` (string, required)
    - `bucket.attachments[].app` (string, required): The app's slug.
    - `bucket.attachments[].projectId` (string, required): The project the app is in.
    - `bucket.attachments[].project` (string, required): That project's slug.
    - `bucket.attachments[].prefix` (string, required): What the injected variables start with: `S3` gives `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, ...
    - `bucket.attachments[].accessKeyId` (string, required): The S3 access key made for this app. Its secret is shown only to those who may read secrets.
    - `bucket.attachments[].environments` (array of "production" | "preview", required): Which environments of the app get the variables: `production`, `preview`, or both (the default).
    - `bucket.attachments[].sensitive` (boolean, required)
  - `bucket.createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `bucket.updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `bucket.updatedBy` (object, required): Who changed it last.
    - `bucket.updatedBy.type` ("user", required)
    - `bucket.updatedBy.userId` (string or null, required)
    - `bucket.updatedBy.label` (string or null, required): What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.
- `attachment` (object, required)
  - `attachment.appId` (string, required)
  - `attachment.app` (string, required): The app's slug.
  - `attachment.projectId` (string, required): The project the app is in.
  - `attachment.project` (string, required): That project's slug.
  - `attachment.prefix` (string, required): What the injected variables start with: `S3` gives `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, ...
  - `attachment.accessKeyId` (string, required): The S3 access key made for this app. Its secret is shown only to those who may read secrets.
  - `attachment.environments` (array of "production" | "preview", required): Which environments of the app get the variables: `production`, `preview`, or both (the default).
  - `attachment.sensitive` (boolean, required)
- `variables` (array of string, required): The names of the variables the app gets from its next deploy.
- `appliesOnNextDeploy` (true, required)
- `note` (string, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/storage/buckets/<bucket>/attachments" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"app":"<app>"}'
````

CLI: `camp buckets attach`. MCP: `attach_bucket`.

#### `DELETE /v1/storage/buckets/{bucket}/attachments/{app}`

Disconnect a bucket from an app: its access key is deleted (it stops working at once) and the variables go from the app's next deploy. The objects stay. Needs the developer role on the app's project.

Operation id: `storageBucketsDetach`.

Access: A session, or a token with the `deploy` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `bucket` (string, required): The bucket's name or id (`bkt_...`).
- `app` (string, required): The app: its id (`app_...`), or its slug with `project` as a query parameter.

Query:

- `project` (string): The app's project (slug or id), when `app` is a slug.

Answer (status 200):

- `id` (string, required)
- `appId` (string, required)
- `detached` (true, required)
- `appliesOnNextDeploy` (true, required)
- `note` (string, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/storage/buckets/<bucket>/attachments/<app>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp buckets detach`. MCP: `detach_bucket`.

#### `GET /v1/storage/buckets/{bucket}/objects`

List what a bucket holds one folder at a time (`prefix`, `cursor`). Needs the bucket running. The owner, and members of a connected project, may read.

Operation id: `storageBucketsObjectsList`.

Access: A session, or a token with the `deploy` scope. Role: no project role is needed (or the handler decides what you may see).

Path parameters:

- `bucket` (string, required): The bucket's name or id (`bkt_...`).

Query:

- `prefix` (string): The folder to list: empty for the top, else ending in `/`. Default: `""`.
- `cursor` (string): Opaque. Pass the previous page's `nextCursor`.
- `limit` (integer): How many entries to return, 1 to 1000. Default: `100`.

Answer (status 200):

- `prefix` (string, required): The folder listed: empty for the top, else ending in `/`.
- `folders` (array of string, required): The folders directly under the prefix, each as a whole prefix ending in `/`.
- `items` (array of object, required): The objects directly under the prefix.
  - `items[].key` (string, required): The whole key, folders included: `photos/2026/cat.png`.
  - `items[].size` (integer, required): Bytes.
  - `items[].lastModified` (string (date-time) or null, required)
- `nextCursor` (string or null, required): Pass it as `cursor` to get the next page of this folder; null means the end.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/storage/buckets/<bucket>/objects" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: none. MCP: `list_objects`.

#### `GET /v1/storage/buckets/{bucket}/objects/download`

A signed address that downloads one object, valid for 15 minutes, straight from the storage. The owner, and members of a connected project, may read.

Operation id: `storageBucketsObjectsDownload`.

Access: A session, or a token with the `deploy` scope. Role: no project role is needed (or the handler decides what you may see).

Path parameters:

- `bucket` (string, required): The bucket's name or id (`bkt_...`).

Query:

- `key` (string, required): The object's key, for example `photos/cat.png`. A `/` makes a folder.

Answer (status 200):

- `key` (string, required)
- `method` ("GET" | "PUT", required)
- `url` (string, required): Send the request to this address: an upload is a `PUT` of the file as the body (its `Content-Type` becomes the object's type), a download a `GET`. No other header is needed.
- `expiresAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/storage/buckets/<bucket>/objects/download?key=%3Ckey%3E" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: none. MCP: none.

#### `POST /v1/storage/buckets/{bucket}/objects/upload`

A signed address that uploads one object (a `PUT` of the file), valid for 15 minutes. Needs the owner, or the developer role on a connected project.

Operation id: `storageBucketsObjectsUpload`.

Access: A session, or a token with the `deploy` scope. Role: no project role is needed (or the handler decides what you may see).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `bucket` (string, required): The bucket's name or id (`bkt_...`).

Body (JSON):

- `key` (string, required): The object's key, for example `photos/cat.png`. A `/` makes a folder.

Answer (status 200):

- `key` (string, required)
- `method` ("GET" | "PUT", required)
- `url` (string, required): Send the request to this address: an upload is a `PUT` of the file as the body (its `Content-Type` becomes the object's type), a download a `GET`. No other header is needed.
- `expiresAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/storage/buckets/<bucket>/objects/upload" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"key":"<key>"}'
````

CLI: none. MCP: none.

#### `POST /v1/storage/buckets/{bucket}/objects/delete`

Delete one object. Cannot be undone; a dry run says how large it is. Needs the owner, or a project admin of a connected project, and the `delete` scope for a token.

Operation id: `storageBucketsObjectsDelete`.

Access: A session, or a token with the `delete` scope. Role: no project role is needed (or the handler decides what you may see).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `bucket` (string, required): The bucket's name or id (`bkt_...`).

Body (JSON):

- `key` (string, required): The object's key, for example `photos/cat.png`. A `/` makes a folder.

Answer (status 200):

- `key` (string, required)
- `deleted` (true, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/storage/buckets/<bucket>/objects/delete" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"key":"<key>"}'
````

CLI: none. MCP: none.

## Backups

#### `GET /v1/backups`

List backups, newest first. Owner only. `kind`, `service` (a service id) and `status` narrow it.

Operation id: `backupsList`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Query:

- `limit` (integer): How many items to return, 1 to 100. Default: `50`.
- `cursor` (string): Opaque. Pass the previous page's `nextCursor` to get the next page; leave it out for the first.
- `kind` ("platform" | "service" | "buckets" | "sources"): `platform`, `service`, `buckets` or `sources`.
- `service` (string): A service id (`svc_...`).
- `status` ("running" | "succeeded" | "failed"): `running`, `succeeded` or `failed`.

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].kind` (string, required): One of the known values (platform, service, buckets, sources). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `items[].target` (string, required): `platform`, or the service as `project/service`.
  - `items[].serviceId` (string or null, required): The service; null for the platform's database, and after the service was deleted.
  - `items[].sourceVersion` (string or null, required): The Postgres major the dump came from (a restore needs a server of this major or newer).
  - `items[].trigger` (string, required): One of the known values (schedule, manual). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `items[].status` (string, required): One of the known values (running, succeeded, failed). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `items[].startedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].finishedAt` (string (date-time) or null, required)
  - `items[].sizeBytes` (integer or null, required)
  - `items[].location` (string or null, required): Where the local file is, relative to the server's data folder.
  - `items[].remote` (object, required)
    - `items[].remote.status` (string, required): One of the known values (none, uploaded, failed). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
    - `items[].remote.key` (string or null, required): The object's key in the off-server bucket.
    - `items[].remote.error` (string or null, required)
  - `items[].error` (string or null, required): Why the dump failed; null otherwise.
- `nextCursor` (string or null, required): Pass it as `cursor` to get the next page; null means this was the last.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/backups" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp backups list`. MCP: `list_backups`.

#### `POST /v1/backups/run`

Back up now: the platform's database and every Postgres service, or one target. Answers 202 with the backups `running`; each finishes in the background and is then copied off the server if a target is set. Owner only.

Operation id: `backupsRun`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `target` (string): `platform`, `buckets`, `sources`, or a database as `project/service`. Leave out for all of them.

Answer (status 202):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].kind` (string, required): One of the known values (platform, service, buckets, sources). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `items[].target` (string, required): `platform`, or the service as `project/service`.
  - `items[].serviceId` (string or null, required): The service; null for the platform's database, and after the service was deleted.
  - `items[].sourceVersion` (string or null, required): The Postgres major the dump came from (a restore needs a server of this major or newer).
  - `items[].trigger` (string, required): One of the known values (schedule, manual). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `items[].status` (string, required): One of the known values (running, succeeded, failed). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `items[].startedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].finishedAt` (string (date-time) or null, required)
  - `items[].sizeBytes` (integer or null, required)
  - `items[].location` (string or null, required): Where the local file is, relative to the server's data folder.
  - `items[].remote` (object, required)
    - `items[].remote.status` (string, required): One of the known values (none, uploaded, failed). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
    - `items[].remote.key` (string or null, required): The object's key in the off-server bucket.
    - `items[].remote.error` (string or null, required)
  - `items[].error` (string or null, required): Why the dump failed; null otherwise.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/backups/run" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: `camp backups run`. MCP: `run_backup`.

#### `GET /v1/backups/settings`

The backup schedule, how many are kept and the off-server target (never its secret). Owner only.

Operation id: `backupsSettingsGet`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Answer (status 200):

- `dailyAt` (string, required): Time of day (server time, `HH:MM`) the daily backup runs.
- `keepDaily` (integer, required): How many daily backups of each target are kept.
- `keepWeekly` (integer, required): How many weekly backups (one per week, older than the dailies) of each target are kept.
- `lastDailyOn` (string or null, required): The server-time date (`YYYY-MM-DD`) the daily backup last started.
- `offServer` (object or null, required): The off-server S3 target; null when none is set.
  - `offServer.endpoint` (string, required): The S3-compatible endpoint, for example `https://s3.eu-central-1.amazonaws.com`. Addressed path style.
  - `offServer.region` (string, required)
  - `offServer.bucket` (string, required)
  - `offServer.accessKeyId` (string, required)
  - `offServer.prefix` (string, required): Every object key starts with this, so one bucket can serve several servers. May be empty.
  - `offServer.secretSet` (true, required): The secret key is never shown.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/backups/settings" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp backups settings`. MCP: `get_backup_settings`.

#### `PATCH /v1/backups/settings`

Change the daily time, the retention or the off-server S3 target (its secret key is write-only, encrypted at rest). Owner only.

Operation id: `backupsSettingsUpdate`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `dailyAt` (string)
- `keepDaily` (integer)
- `keepWeekly` (integer)
- `offServer` (object or null): The off-server target; null removes it. Leave out to keep it as it is.
  - `offServer.endpoint` (string (uri), required)
  - `offServer.region` (string, required)
  - `offServer.bucket` (string, required)
  - `offServer.accessKeyId` (string, required)
  - `offServer.secretAccessKey` (string): Write-only. Leave out to keep the one already saved.
  - `offServer.prefix` (string or ""): Default: `""`.

Answer (status 200):

- `dailyAt` (string, required): Time of day (server time, `HH:MM`) the daily backup runs.
- `keepDaily` (integer, required): How many daily backups of each target are kept.
- `keepWeekly` (integer, required): How many weekly backups (one per week, older than the dailies) of each target are kept.
- `lastDailyOn` (string or null, required): The server-time date (`YYYY-MM-DD`) the daily backup last started.
- `offServer` (object or null, required): The off-server S3 target; null when none is set.
  - `offServer.endpoint` (string, required): The S3-compatible endpoint, for example `https://s3.eu-central-1.amazonaws.com`. Addressed path style.
  - `offServer.region` (string, required)
  - `offServer.bucket` (string, required)
  - `offServer.accessKeyId` (string, required)
  - `offServer.prefix` (string, required): Every object key starts with this, so one bucket can serve several servers. May be empty.
  - `offServer.secretSet` (true, required): The secret key is never shown.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X PATCH "$SERVER_URL/v1/backups/settings" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: `camp backups settings`. MCP: `update_backup_settings`.

#### `POST /v1/backups/settings/test-target`

Write a small object to the saved off-server bucket and delete it again. Answers 200 either way: `ok` says which. Owner only.

Operation id: `backupsTestTarget`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Answer (status 200):

- `ok` (boolean, required)
- `error` (string or null, required): What went wrong, when `ok` is false.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/backups/settings/test-target" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp backups test-target`. MCP: `test_backup_target`.

#### `GET /v1/backups/{backup}`

One backup. Owner only.

Operation id: `backupsGet`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Path parameters:

- `backup` (string, required): The backup's id (`bak_...`).

Answer (status 200):

- `id` (string, required)
- `kind` (string, required): One of the known values (platform, service, buckets, sources). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `target` (string, required): `platform`, or the service as `project/service`.
- `serviceId` (string or null, required): The service; null for the platform's database, and after the service was deleted.
- `sourceVersion` (string or null, required): The Postgres major the dump came from (a restore needs a server of this major or newer).
- `trigger` (string, required): One of the known values (schedule, manual). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `status` (string, required): One of the known values (running, succeeded, failed). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `startedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `finishedAt` (string (date-time) or null, required)
- `sizeBytes` (integer or null, required)
- `location` (string or null, required): Where the local file is, relative to the server's data folder.
- `remote` (object, required)
  - `remote.status` (string, required): One of the known values (none, uploaded, failed). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `remote.key` (string or null, required): The object's key in the off-server bucket.
  - `remote.error` (string or null, required)
- `error` (string or null, required): Why the dump failed; null otherwise.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/backups/<backup>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp backups get`. MCP: `get_backup`.

#### `DELETE /v1/backups/{backup}`

Delete a backup: its local file and its row. The copy in the off-server bucket is left (the bucket's own rules own it). Owner only, needs the `delete` scope for a token.

Operation id: `backupsDelete`.

Access: A session, or a token with the `delete` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `backup` (string, required): The backup's id (`bak_...`).

Answer (status 200):

- `id` (string, required)
- `deleted` (true, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/backups/<backup>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp backups rm`. MCP: `delete_backup`.

## Server

#### `GET /v1/server/doctor`

Check the server's health: disk, memory, Docker, the builder image, certificates, the latest backup and its off-server copy, the version, migrations, services and object storage. Each check is ok, warn or fail, with a message and what to do. Answers 200 whatever it finds; read `ok`. Owner only.

Operation id: `serverDoctor`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Answer (status 200):

- `ok` (boolean, required): False when any check failed. Warnings do not make it false.
- `version` (string, required): The server's version.
- `checkedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `checks` (array of object, required)
  - `checks[].name` (string, required): The check: disk, memory, docker, builder_image, certificates, backup, off_server, version, migrations, services, storage.
  - `checks[].status` (string, required): `ok`, `warn` (needs attention soon) or `fail` (broken or about to be).
  - `checks[].message` (string, required): What was found, with the numbers.
  - `checks[].fix` (string or null, required): What to do about it; null when the check is ok.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/server/doctor" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp server doctor`. MCP: `server_doctor`.

#### `GET /v1/server/update`

The server's version, the releases newer than it (with their notes, and which have breaking changes), the two update switches, whether an update can be started from here, and how the last update went. Owner only.

Operation id: `serverUpdateGet`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Answer (status 200):

- `version` (string, required): The version this server runs.
- `checkAutomatically` (boolean, required): Ask GitHub for new releases every 6 hours. On by default.
- `updateAutomatically` (boolean, required): Install a newer release found by a check without asking. Off by default. A release with breaking changes is never installed automatically.
- `checkedAt` (string (date-time) or null, required): When the releases were last asked for, UTC with milliseconds; null before the first check.
- `checkError` (string or null, required): Why the last check failed; null when it worked. `releases` are then those of the last check that worked.
- `releases` (array of object, required): The releases newer than the running version, newest first. Empty: the server is up to date as far as the last check knows.
  - `releases[].version` (string, required): The release's version, without the `v` of its tag.
  - `releases[].publishedAt` (string (date-time) or null, required)
  - `releases[].notes` (string, required): The release notes, as Markdown. Long notes are cut.
  - `releases[].url` (string, required): The release's page.
  - `releases[].prerelease` (boolean, required)
  - `releases[].breaking` (boolean, required): The notes have a `Breaking changes` heading, or the major version is above the running one.
- `breaking` (boolean, required): True when updating to the newest release crosses a release with breaking changes: starting it needs `acceptBreaking`.
- `canUpdate` (boolean, required): The host has an updater, so an update can be started from here. False: run `command` on the server.
- `command` (string or null, required): The command that installs the newest release when run on the server; null when there is none newer.
- `update` (object, required)
  - `update.state` (string, required): `none`: no update was started. `requested`: waiting for the updater on the server. `running`, then `succeeded` or `failed`.
  - `update.version` (string or null, required): The version it updates to.
  - `update.requestedAt` (string (date-time) or null, required)
  - `update.startedAt` (string (date-time) or null, required)
  - `update.finishedAt` (string (date-time) or null, required)
  - `update.exitCode` (integer or null, required)
  - `update.code` (string or null, required): The installer's error code, when it failed.
  - `update.message` (string or null, required): What the updater said, or that the request was not picked up.
  - `update.notPickedUp` (boolean, required): True when the request has waited 10 minutes without the updater starting: check the updater on the server.
  - `update.log` (array of string, required): The last lines of the installer's output of the last run.
- `host` (object, required)
  - `host.behind` (boolean, required): The host was set up by an older installer than this server needs, so some of its features wait (apps on their own project networks).
  - `host.finishing` (boolean, required): The server has asked the updater for one more run of its own version to bring the host up to date; nothing to do.
  - `host.command` (string or null, required): Set when the host is behind and the dashboard cannot finish it (no updater, or the finishing run failed): the command to run on the server.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/server/update" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp server update`. MCP: `get_server_update`.

#### `POST /v1/server/update/check`

Ask GitHub for the releases now, instead of waiting for the 6-hourly check. A check that fails is reported in `checkError` and keeps the releases of the last one that worked. With `updateAutomatically` on, a newer release without breaking changes is started by this check. Owner only.

Operation id: `serverUpdateCheck`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Answer (status 200):

- `version` (string, required): The version this server runs.
- `checkAutomatically` (boolean, required): Ask GitHub for new releases every 6 hours. On by default.
- `updateAutomatically` (boolean, required): Install a newer release found by a check without asking. Off by default. A release with breaking changes is never installed automatically.
- `checkedAt` (string (date-time) or null, required): When the releases were last asked for, UTC with milliseconds; null before the first check.
- `checkError` (string or null, required): Why the last check failed; null when it worked. `releases` are then those of the last check that worked.
- `releases` (array of object, required): The releases newer than the running version, newest first. Empty: the server is up to date as far as the last check knows.
  - `releases[].version` (string, required): The release's version, without the `v` of its tag.
  - `releases[].publishedAt` (string (date-time) or null, required)
  - `releases[].notes` (string, required): The release notes, as Markdown. Long notes are cut.
  - `releases[].url` (string, required): The release's page.
  - `releases[].prerelease` (boolean, required)
  - `releases[].breaking` (boolean, required): The notes have a `Breaking changes` heading, or the major version is above the running one.
- `breaking` (boolean, required): True when updating to the newest release crosses a release with breaking changes: starting it needs `acceptBreaking`.
- `canUpdate` (boolean, required): The host has an updater, so an update can be started from here. False: run `command` on the server.
- `command` (string or null, required): The command that installs the newest release when run on the server; null when there is none newer.
- `update` (object, required)
  - `update.state` (string, required): `none`: no update was started. `requested`: waiting for the updater on the server. `running`, then `succeeded` or `failed`.
  - `update.version` (string or null, required): The version it updates to.
  - `update.requestedAt` (string (date-time) or null, required)
  - `update.startedAt` (string (date-time) or null, required)
  - `update.finishedAt` (string (date-time) or null, required)
  - `update.exitCode` (integer or null, required)
  - `update.code` (string or null, required): The installer's error code, when it failed.
  - `update.message` (string or null, required): What the updater said, or that the request was not picked up.
  - `update.notPickedUp` (boolean, required): True when the request has waited 10 minutes without the updater starting: check the updater on the server.
  - `update.log` (array of string, required): The last lines of the installer's output of the last run.
- `host` (object, required)
  - `host.behind` (boolean, required): The host was set up by an older installer than this server needs, so some of its features wait (apps on their own project networks).
  - `host.finishing` (boolean, required): The server has asked the updater for one more run of its own version to bring the host up to date; nothing to do.
  - `host.command` (string or null, required): Set when the host is behind and the dashboard cannot finish it (no updater, or the finishing run failed): the command to run on the server.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/server/update/check" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp server update check`. MCP: `check_server_update`.

#### `PATCH /v1/server/update`

Turn the 6-hourly check (`checkAutomatically`, default on) and automatic updates (`updateAutomatically`, default off) on or off. A release with breaking changes is never installed automatically. Owner only.

Operation id: `serverUpdateSettings`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `checkAutomatically` (boolean)
- `updateAutomatically` (boolean)

Answer (status 200):

- `version` (string, required): The version this server runs.
- `checkAutomatically` (boolean, required): Ask GitHub for new releases every 6 hours. On by default.
- `updateAutomatically` (boolean, required): Install a newer release found by a check without asking. Off by default. A release with breaking changes is never installed automatically.
- `checkedAt` (string (date-time) or null, required): When the releases were last asked for, UTC with milliseconds; null before the first check.
- `checkError` (string or null, required): Why the last check failed; null when it worked. `releases` are then those of the last check that worked.
- `releases` (array of object, required): The releases newer than the running version, newest first. Empty: the server is up to date as far as the last check knows.
  - `releases[].version` (string, required): The release's version, without the `v` of its tag.
  - `releases[].publishedAt` (string (date-time) or null, required)
  - `releases[].notes` (string, required): The release notes, as Markdown. Long notes are cut.
  - `releases[].url` (string, required): The release's page.
  - `releases[].prerelease` (boolean, required)
  - `releases[].breaking` (boolean, required): The notes have a `Breaking changes` heading, or the major version is above the running one.
- `breaking` (boolean, required): True when updating to the newest release crosses a release with breaking changes: starting it needs `acceptBreaking`.
- `canUpdate` (boolean, required): The host has an updater, so an update can be started from here. False: run `command` on the server.
- `command` (string or null, required): The command that installs the newest release when run on the server; null when there is none newer.
- `update` (object, required)
  - `update.state` (string, required): `none`: no update was started. `requested`: waiting for the updater on the server. `running`, then `succeeded` or `failed`.
  - `update.version` (string or null, required): The version it updates to.
  - `update.requestedAt` (string (date-time) or null, required)
  - `update.startedAt` (string (date-time) or null, required)
  - `update.finishedAt` (string (date-time) or null, required)
  - `update.exitCode` (integer or null, required)
  - `update.code` (string or null, required): The installer's error code, when it failed.
  - `update.message` (string or null, required): What the updater said, or that the request was not picked up.
  - `update.notPickedUp` (boolean, required): True when the request has waited 10 minutes without the updater starting: check the updater on the server.
  - `update.log` (array of string, required): The last lines of the installer's output of the last run.
- `host` (object, required)
  - `host.behind` (boolean, required): The host was set up by an older installer than this server needs, so some of its features wait (apps on their own project networks).
  - `host.finishing` (boolean, required): The server has asked the updater for one more run of its own version to bring the host up to date; nothing to do.
  - `host.command` (string or null, required): Set when the host is behind and the dashboard cannot finish it (no updater, or the finishing run failed): the command to run on the server.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X PATCH "$SERVER_URL/v1/server/update" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: `camp server update`. MCP: `set_server_update_settings`.

#### `POST /v1/server/update/start`

Start the update to the newest release, or to `version` from the releases on offer. The updater on the server does it and the server restarts: poll `serverUpdateGet` (requests fail for a moment) until `update.state` is `succeeded` or `failed`. Refused with `conflict` when an update is already requested or running, when the version is not on offer, when the update has breaking changes and `acceptBreaking` is not true (`detail.versions` names them), and when the host has no updater (the hint has the command to run on the server). Owner only.

Operation id: `serverUpdateStart`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `version` (string): One of the versions in `releases`. Default: the newest.
- `acceptBreaking` (boolean): Needed when a release from the running version up to the chosen one has breaking changes.

Answer (status 202):

- `version` (string, required): The version this server runs.
- `checkAutomatically` (boolean, required): Ask GitHub for new releases every 6 hours. On by default.
- `updateAutomatically` (boolean, required): Install a newer release found by a check without asking. Off by default. A release with breaking changes is never installed automatically.
- `checkedAt` (string (date-time) or null, required): When the releases were last asked for, UTC with milliseconds; null before the first check.
- `checkError` (string or null, required): Why the last check failed; null when it worked. `releases` are then those of the last check that worked.
- `releases` (array of object, required): The releases newer than the running version, newest first. Empty: the server is up to date as far as the last check knows.
  - `releases[].version` (string, required): The release's version, without the `v` of its tag.
  - `releases[].publishedAt` (string (date-time) or null, required)
  - `releases[].notes` (string, required): The release notes, as Markdown. Long notes are cut.
  - `releases[].url` (string, required): The release's page.
  - `releases[].prerelease` (boolean, required)
  - `releases[].breaking` (boolean, required): The notes have a `Breaking changes` heading, or the major version is above the running one.
- `breaking` (boolean, required): True when updating to the newest release crosses a release with breaking changes: starting it needs `acceptBreaking`.
- `canUpdate` (boolean, required): The host has an updater, so an update can be started from here. False: run `command` on the server.
- `command` (string or null, required): The command that installs the newest release when run on the server; null when there is none newer.
- `update` (object, required)
  - `update.state` (string, required): `none`: no update was started. `requested`: waiting for the updater on the server. `running`, then `succeeded` or `failed`.
  - `update.version` (string or null, required): The version it updates to.
  - `update.requestedAt` (string (date-time) or null, required)
  - `update.startedAt` (string (date-time) or null, required)
  - `update.finishedAt` (string (date-time) or null, required)
  - `update.exitCode` (integer or null, required)
  - `update.code` (string or null, required): The installer's error code, when it failed.
  - `update.message` (string or null, required): What the updater said, or that the request was not picked up.
  - `update.notPickedUp` (boolean, required): True when the request has waited 10 minutes without the updater starting: check the updater on the server.
  - `update.log` (array of string, required): The last lines of the installer's output of the last run.
- `host` (object, required)
  - `host.behind` (boolean, required): The host was set up by an older installer than this server needs, so some of its features wait (apps on their own project networks).
  - `host.finishing` (boolean, required): The server has asked the updater for one more run of its own version to bring the host up to date; nothing to do.
  - `host.command` (string or null, required): Set when the host is behind and the dashboard cannot finish it (no updater, or the finishing run failed): the command to run on the server.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/server/update/start" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: `camp server update apply`. MCP: `start_server_update`.

## Notifications

#### `GET /v1/projects/{project}/notifications/channels`

List a project's notification channels (webhooks and email) with the events each hears about. A webhook's address is shown masked. Needs a project admin.

Operation id: `notificationsList`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].projectId` (string or null, required): The project it belongs to; null for a server channel (the owner's: it hears the server's own events and every project's).
  - `items[].name` (string, required)
  - `items[].kind` (string, required): One of the known values (webhook, email). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `items[].format` (string or null, required): A webhook's message format; null for email.
  - `items[].url` (string or null, required): A webhook's address with the path and query hidden (it carries a token): `https://hooks.slack.com/…a1b2`. Null for email.
  - `items[].to` (array of string, required): An email channel's recipients; empty for a webhook.
  - `items[].events` (array of string, required): The events it hears about. Defaults to all of them.
  - `items[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/notifications/channels" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp notify channels list`. MCP: `list_notification_channels`.

#### `POST /v1/projects/{project}/notifications/channels`

Add a channel to a project: a webhook (Slack, Discord or plain JSON) or an email list (needs the owner's SMTP settings). It hears about deploy failures, apps going down and recovering, cron failures and backup failures of the project; each can be turned off. Needs a project admin.

Operation id: `notificationsCreate`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.

Body (JSON):

- `name` (string, required)
- `kind` ("webhook" | "email", required)
- `url` (string (uri)): A webhook's address. Required for `webhook`.
- `format` ("slack" | "discord" | "json"): A webhook's message format. Default `json`.
- `to` (array of string (email)): An email channel's recipients. Required for `email`; needs the owner's SMTP settings.
- `events` (array of "deploy.failed" | "app.down" | "cron.failed" | "backup.failed" | "domain.misconfigured" | "update.waiting" | "disk.high"): The events it hears about. Default: every event.

Answer (status 201):

- `id` (string, required)
- `projectId` (string or null, required): The project it belongs to; null for a server channel (the owner's: it hears the server's own events and every project's).
- `name` (string, required)
- `kind` (string, required): One of the known values (webhook, email). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `format` (string or null, required): A webhook's message format; null for email.
- `url` (string or null, required): A webhook's address with the path and query hidden (it carries a token): `https://hooks.slack.com/…a1b2`. Null for email.
- `to` (array of string, required): An email channel's recipients; empty for a webhook.
- `events` (array of string, required): The events it hears about. Defaults to all of them.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/notifications/channels" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"<name>","kind":"webhook"}'
````

CLI: `camp notify channels add`. MCP: `add_notification_channel`.

#### `PATCH /v1/projects/{project}/notifications/channels/{channel}`

Change a channel's name, address, format, recipients or the events it hears about. Fields left out are kept. Needs a project admin.

Operation id: `notificationsUpdate`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `channel` (string, required): The channel's id (`ntf_...`) or name.

Body (JSON):

- `name` (string)
- `url` (string (uri)): Replaces a webhook's address.
- `format` ("slack" | "discord" | "json")
- `to` (array of string (email))
- `events` (array of "deploy.failed" | "app.down" | "cron.failed" | "backup.failed" | "domain.misconfigured" | "update.waiting" | "disk.high"): Replaces the list of events it hears about. An empty list silences it.

Answer (status 200):

- `id` (string, required)
- `projectId` (string or null, required): The project it belongs to; null for a server channel (the owner's: it hears the server's own events and every project's).
- `name` (string, required)
- `kind` (string, required): One of the known values (webhook, email). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `format` (string or null, required): A webhook's message format; null for email.
- `url` (string or null, required): A webhook's address with the path and query hidden (it carries a token): `https://hooks.slack.com/…a1b2`. Null for email.
- `to` (array of string, required): An email channel's recipients; empty for a webhook.
- `events` (array of string, required): The events it hears about. Defaults to all of them.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X PATCH "$SERVER_URL/v1/projects/<project>/notifications/channels/<channel>" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: `camp notify channels update`. MCP: `update_notification_channel`.

#### `DELETE /v1/projects/{project}/notifications/channels/{channel}`

Delete a channel and its delivery history. Needs a project admin.

Operation id: `notificationsDelete`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `channel` (string, required): The channel's id (`ntf_...`) or name.

Answer (status 200):

- `id` (string, required)
- `deleted` (true, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/projects/<project>/notifications/channels/<channel>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp notify channels rm`. MCP: `remove_notification_channel`.

#### `POST /v1/projects/{project}/notifications/channels/{channel}/test`

Send a test message to a channel now and say whether it arrived. Needs a project admin.

Operation id: `notificationsTest`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `channel` (string, required): The channel's id (`ntf_...`) or name.

Answer (status 200):

- `ok` (boolean, required)
- `error` (string or null, required): Why the test message did not arrive (never the address); null when it did.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/notifications/channels/<channel>/test" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp notify channels test`. MCP: `test_notification_channel`.

#### `GET /v1/projects/{project}/notifications/deliveries`

The project's most recent notification deliveries: which event went to which channel, whether it arrived, how many tries it took and why it failed. Needs a project admin.

Operation id: `notificationsDeliveries`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].channelId` (string, required)
  - `items[].channelName` (string, required)
  - `items[].eventId` (string, required)
  - `items[].event` (string, required): One of the known values (deploy.failed, app.down, cron.failed, backup.failed, domain.misconfigured, update.waiting, disk.high, app.recovered, domain.recovered). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `items[].status` (string, required): One of the known values (pending, sent, failed, skipped). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `items[].attempts` (integer, required)
  - `items[].lastError` (string or null, required)
  - `items[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].sentAt` (string (date-time) or null, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/notifications/deliveries" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp notify deliveries`. MCP: `list_notification_deliveries`.

#### `GET /v1/notifications/channels`

List the server's notification channels. They hear the server's own events (such as a platform backup failure) and every project's. Owner only.

Operation id: `notificationsServerList`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].projectId` (string or null, required): The project it belongs to; null for a server channel (the owner's: it hears the server's own events and every project's).
  - `items[].name` (string, required)
  - `items[].kind` (string, required): One of the known values (webhook, email). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `items[].format` (string or null, required): A webhook's message format; null for email.
  - `items[].url` (string or null, required): A webhook's address with the path and query hidden (it carries a token): `https://hooks.slack.com/…a1b2`. Null for email.
  - `items[].to` (array of string, required): An email channel's recipients; empty for a webhook.
  - `items[].events` (array of string, required): The events it hears about. Defaults to all of them.
  - `items[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/notifications/channels" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp notify channels list`. MCP: `list_server_notification_channels`.

#### `POST /v1/notifications/channels`

Add a server channel: a webhook or an email list that hears the server's own events and every project's (one channel with `app.down` covers every app, present and future). Owner only.

Operation id: `notificationsServerCreate`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `name` (string, required)
- `kind` ("webhook" | "email", required)
- `url` (string (uri)): A webhook's address. Required for `webhook`.
- `format` ("slack" | "discord" | "json"): A webhook's message format. Default `json`.
- `to` (array of string (email)): An email channel's recipients. Required for `email`; needs the owner's SMTP settings.
- `events` (array of "deploy.failed" | "app.down" | "cron.failed" | "backup.failed" | "domain.misconfigured" | "update.waiting" | "disk.high"): The events it hears about. Default: every event.

Answer (status 201):

- `id` (string, required)
- `projectId` (string or null, required): The project it belongs to; null for a server channel (the owner's: it hears the server's own events and every project's).
- `name` (string, required)
- `kind` (string, required): One of the known values (webhook, email). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `format` (string or null, required): A webhook's message format; null for email.
- `url` (string or null, required): A webhook's address with the path and query hidden (it carries a token): `https://hooks.slack.com/…a1b2`. Null for email.
- `to` (array of string, required): An email channel's recipients; empty for a webhook.
- `events` (array of string, required): The events it hears about. Defaults to all of them.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/notifications/channels" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"<name>","kind":"webhook"}'
````

CLI: `camp notify channels add`. MCP: `add_server_notification_channel`.

#### `PATCH /v1/notifications/channels/{channel}`

Change a server channel. Owner only.

Operation id: `notificationsServerUpdate`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `channel` (string, required): The channel's id (`ntf_...`) or name.

Body (JSON):

- `name` (string)
- `url` (string (uri)): Replaces a webhook's address.
- `format` ("slack" | "discord" | "json")
- `to` (array of string (email))
- `events` (array of "deploy.failed" | "app.down" | "cron.failed" | "backup.failed" | "domain.misconfigured" | "update.waiting" | "disk.high"): Replaces the list of events it hears about. An empty list silences it.

Answer (status 200):

- `id` (string, required)
- `projectId` (string or null, required): The project it belongs to; null for a server channel (the owner's: it hears the server's own events and every project's).
- `name` (string, required)
- `kind` (string, required): One of the known values (webhook, email). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `format` (string or null, required): A webhook's message format; null for email.
- `url` (string or null, required): A webhook's address with the path and query hidden (it carries a token): `https://hooks.slack.com/…a1b2`. Null for email.
- `to` (array of string, required): An email channel's recipients; empty for a webhook.
- `events` (array of string, required): The events it hears about. Defaults to all of them.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X PATCH "$SERVER_URL/v1/notifications/channels/<channel>" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: `camp notify channels update`. MCP: `update_server_notification_channel`.

#### `DELETE /v1/notifications/channels/{channel}`

Delete a server channel and its delivery history. Owner only.

Operation id: `notificationsServerDelete`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `channel` (string, required): The channel's id (`ntf_...`) or name.

Answer (status 200):

- `id` (string, required)
- `deleted` (true, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/notifications/channels/<channel>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp notify channels rm`. MCP: `remove_server_notification_channel`.

#### `POST /v1/notifications/channels/{channel}/test`

Send a test message to a server channel now. Owner only.

Operation id: `notificationsServerTest`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `channel` (string, required): The channel's id (`ntf_...`) or name.

Answer (status 200):

- `ok` (boolean, required)
- `error` (string or null, required): Why the test message did not arrive (never the address); null when it did.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/notifications/channels/<channel>/test" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp notify channels test`. MCP: `test_server_notification_channel`.

#### `GET /v1/notifications/deliveries`

The most recent deliveries of the server's channels. Owner only.

Operation id: `notificationsServerDeliveries`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].channelId` (string, required)
  - `items[].channelName` (string, required)
  - `items[].eventId` (string, required)
  - `items[].event` (string, required): One of the known values (deploy.failed, app.down, cron.failed, backup.failed, domain.misconfigured, update.waiting, disk.high, app.recovered, domain.recovered). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `items[].status` (string, required): One of the known values (pending, sent, failed, skipped). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `items[].attempts` (integer, required)
  - `items[].lastError` (string or null, required)
  - `items[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].sentAt` (string (date-time) or null, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/notifications/deliveries" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp notify deliveries`. MCP: `list_server_notification_deliveries`.

#### `GET /v1/notifications/smtp`

The SMTP settings email channels send through (the password is never shown). Owner only.

Operation id: `notificationsSmtpGet`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Answer (status 200):

- `smtp` (object or null, required): Null until the owner has set it up.
  - `smtp.host` (string, required)
  - `smtp.port` (integer, required)
  - `smtp.tls` (string, required): One of the known values (none, starttls, tls). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `smtp.username` (string or null, required)
  - `smtp.passwordSet` (boolean, required): The password is never shown.
  - `smtp.from` (string, required): The sender address of every email.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/notifications/smtp" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp notify smtp`. MCP: `get_smtp_settings`.

#### `PATCH /v1/notifications/smtp`

Set the SMTP settings: host, port, TLS mode, user, password and the sender address. Leave the password out to keep the saved one. Owner only.

Operation id: `notificationsSmtpUpdate`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `host` (string, required)
- `port` (integer, required)
- `tls` ("none" | "starttls" | "tls", required): `tls`: encrypted from the first byte (port 465). `starttls`: upgrade after hello (port 587). `none`: plain text, for a relay on a trusted network.
- `username` (string or null)
- `password` (string): Write-only. Leave out to keep the one saved.
- `from` (string (email), required)

Answer (status 200):

- `smtp` (object or null, required): Null until the owner has set it up.
  - `smtp.host` (string, required)
  - `smtp.port` (integer, required)
  - `smtp.tls` (string, required): One of the known values (none, starttls, tls). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `smtp.username` (string or null, required)
  - `smtp.passwordSet` (boolean, required): The password is never shown.
  - `smtp.from` (string, required): The sender address of every email.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X PATCH "$SERVER_URL/v1/notifications/smtp" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"host":"<host>","port":1,"tls":"none","from":"<from>"}'
````

CLI: `camp notify smtp`. MCP: `update_smtp_settings`.

#### `DELETE /v1/notifications/smtp`

Remove the SMTP settings. Email channels stay but cannot send until settings are saved again. Owner only.

Operation id: `notificationsSmtpDelete`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Answer (status 200):

- `removed` (true, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/notifications/smtp" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp notify smtp rm`. MCP: `remove_smtp_settings`.

#### `POST /v1/notifications/smtp/test`

Send a test email through the saved SMTP settings, to the given address or the caller's own. Owner only.

Operation id: `notificationsSmtpTest`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `to` (string (email)): Where to send the test message. Default: the caller's own address.

Answer (status 200):

- `ok` (boolean, required)
- `to` (string, required)
- `error` (string or null, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/notifications/smtp/test" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: `camp notify smtp test`. MCP: `test_smtp_settings`.

#### `GET /v1/notifications/settings`

The owner's notification switches: whether webhooks may go to private network addresses. Owner only.

Operation id: `notificationsSettingsGet`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Answer (status 200):

- `allowPrivateWebhookTargets` (boolean, required): Webhooks may go to private, loopback and link-local addresses (a receiver on your own network). Off by default: a project admin could otherwise aim one at the server's internal services.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/notifications/settings" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp notify settings`. MCP: `get_notification_settings`.

#### `PATCH /v1/notifications/settings`

Allow or refuse webhooks to private, loopback and link-local addresses (default refuse). Turn it on only for a receiver on your own network. Owner only.

Operation id: `notificationsSettingsUpdate`.

Access: A session, or a token with the `deploy` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- see the OpenAPI document

Answer (status 200):

- `allowPrivateWebhookTargets` (boolean, required): Webhooks may go to private, loopback and link-local addresses (a receiver on your own network). Off by default: a project admin could otherwise aim one at the server's internal services.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X PATCH "$SERVER_URL/v1/notifications/settings" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '"<body>"'
````

CLI: `camp notify settings`. MCP: `update_notification_settings`.

## Invites

#### `POST /v1/invites`

Invite someone by email, with a role on each of one or more projects. The answer holds the link, shown once. The owner may invite to any project as any role; a project admin only to a project they administer, as developer or viewer. A token needs the elevated scope `members:manage`.

Operation id: `invitesCreate`.

Access: A session, or a token with the `members:manage` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `email` (string (email), required)
- `projects` (array of object, required): The projects to join and the role on each. An admin may invite to their own projects, as developer or viewer; the owner to any project, as any role.
  - `projects[].project` (string, required): A project's slug or id.
  - `projects[].role` ("admin" | "developer" | "viewer", required)

Answer (status 201):

- `id` (string, required)
- `email` (string (email), required)
- `projects` (array of object, required)
  - `projects[].project` (object, required)
    - `projects[].project.id` (string, required)
    - `projects[].project.slug` (string, required)
    - `projects[].project.name` (string, required)
  - `projects[].role` (string, required): One of the known values (admin, developer, viewer). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `createdBy` (object or null, required): Who made the invite. Null once that person has been removed.
  - `createdBy.id` (string, required)
  - `createdBy.email` (string, required)
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `expiresAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `link` (string, required): The invite link, with its secret after `#`. Shown once, never again. Send it to the person; there is no email.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/invites" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"email":"<email>","projects":[]}'
````

CLI: `camp invites create`. MCP: `create_invite`.

#### `GET /v1/invites`

List the invites still waiting (not used, not revoked, not expired) that you may manage: all of them for the owner, those that name only projects you administer for a project admin. The links are not shown again.

Operation id: `invitesList`.

Access: A session, or a token with the `members:manage` scope. Role: `admin` on the project or higher (the owner may always).

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].email` (string (email), required)
  - `items[].projects` (array of object, required)
    - `items[].projects[].project` (object, required)
    - `items[].projects[].role` (string, required): One of the known values (admin, developer, viewer). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `items[].createdBy` (object or null, required): Who made the invite. Null once that person has been removed.
    - `items[].createdBy.id` (string, required)
    - `items[].createdBy.email` (string, required)
  - `items[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].expiresAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/invites" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp invites list`. MCP: `list_invites`.

#### `DELETE /v1/invites/{invite}`

Revoke an invite that has not been used: its link stops working at once. Needs the same standing as making it.

Operation id: `invitesRevoke`.

Access: A session, or a token with the `members:manage` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `invite` (string, required): Invite id.

Answer (status 200):

- `id` (string, required)
- `deleted` (true, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/invites/<invite>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp invites revoke`. MCP: `revoke_invite`.

#### `POST /v1/invites/preview`

What an invite link offers: the email, the projects and roles, and whether that email already has a login. For the invite page; changes nothing. The secret goes in the body, never in the address.

Operation id: `invitesPreview`.

Access: No sign-in needed.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `token` (string, required): The secret after `#` in the invite link.

Answer (status 200):

- `email` (string (email), required)
- `organisationName` (string, required)
- `accountExists` (boolean, required): True when this email already has a login here: accepting then needs that login's password and adds the projects to it.
- `projects` (array of object, required)
  - `projects[].name` (string, required)
  - `projects[].slug` (string, required)
  - `projects[].role` (string, required): One of the known values (admin, developer, viewer). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `expiresAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`invite_invalid` (410), `forbidden` (403), `validation_failed` (400), `rate_limited` (429), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/invites/preview" \
  -H "Content-Type: application/json" \
  -d '{"token":"<token>"}'
````

CLI: none. MCP: none.

#### `POST /v1/invites/accept`

Use an invite link. For a new email this creates the login with the password given (12 to 200 characters). For an email that already has a login, the password must be that login's: it joins the projects. Either way the person is signed in. A project they already belong to keeps its role.

Operation id: `invitesAccept`.

Access: No sign-in needed.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `token` (string, required): The secret after `#` in the invite link.
- `password` (string, required)
- `code` (string): For an account with two-factor sign-in on: the code from the authenticator app, or a recovery code. Without it the answer is `two_factor_required`.

Answer (status 201):

- `user` (object, required)
  - `user.id` (string, required)
  - `user.organisationId` (string, required)
  - `user.email` (string (email), required)
  - `user.isOwner` (boolean, required)
  - `user.twoFactorEnabled` (boolean, required)
  - `user.createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`invalid_credentials` (401), `two_factor_required` (401), `two_factor_invalid` (401), `two_factor_locked` (429), `invite_invalid` (410), `forbidden` (403), `validation_failed` (400), `rate_limited` (429), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/invites/accept" \
  -H "Content-Type: application/json" \
  -d '{"token":"<token>","password":"<password>"}'
````

CLI: none. MCP: none.

## Members

#### `GET /v1/projects/{project}/members`

List the project's members with their role. Any member of the project may read it. The owner can reach every project, listed or not.

Operation id: `membersList`.

Access: A session or any valid token. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.

Answer (status 200):

- `items` (array of object, required)
  - `items[].user` (object, required)
    - `items[].user.id` (string, required)
    - `items[].user.email` (string, required)
  - `items[].role` (string, required): One of the known values (admin, developer, viewer). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `items[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/members" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp members list`. MCP: `list_members`.

#### `PATCH /v1/projects/{project}/members/{user}`

Change a member's role. It applies from their next request. A project admin may set developer or viewer on a developer or viewer; anything involving the admin role is the owner's. Someone who stops being an admin loses the invites they made for the project that are still waiting. A token needs the elevated scope `members:manage`.

Operation id: `membersSet`.

Access: A session, or a token with the `members:manage` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `user` (string, required): The member's user id, or their email.

Body (JSON):

- `role` ("admin" | "developer" | "viewer", required)

Answer (status 200):

- `user` (object, required)
  - `user.id` (string, required)
  - `user.email` (string, required)
- `role` (string, required): One of the known values (admin, developer, viewer). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X PATCH "$SERVER_URL/v1/projects/<project>/members/<user>" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"role":"admin"}'
````

CLI: `camp members set`. MCP: `set_member_role`.

#### `DELETE /v1/projects/{project}/members/{user}`

Remove a member from the project. From their next request they cannot see it, a token of theirs limited to this project grants nothing, and the invites they made for it that are still waiting stop working; their sessions and their access to other projects are untouched. Removing a project admin is the owner's. A token needs the elevated scope `members:manage`.

Operation id: `membersRemove`.

Access: A session, or a token with the `members:manage` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `user` (string, required): The member's user id, or their email.

Answer (status 200):

- `id` (string, required)
- `deleted` (true, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/projects/<project>/members/<user>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp members rm`. MCP: `remove_member`.

## Users

#### `GET /v1/users`

List everyone with a login, each with their projects and roles. Owner only. A token needs the elevated scope `members:manage` and no project list.

Operation id: `usersList`.

Access: A session, or a token with the `members:manage` scope. Role: owner only.

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].organisationId` (string, required)
  - `items[].email` (string (email), required)
  - `items[].isOwner` (boolean, required)
  - `items[].twoFactorEnabled` (boolean, required)
  - `items[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].projects` (array of object, required)
    - `items[].projects[].project` (object, required)
    - `items[].projects[].role` (string, required): One of the known values (admin, developer, viewer). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/users" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp users list`, `camp users rm`. MCP: `list_users`.

#### `DELETE /v1/users/{user}`

Remove a user: their sessions and tokens stop working at once, their memberships go, and the invites they made that are still waiting stop working. Their audit history stays. The owner cannot be removed. Owner only. A token needs the elevated scope `members:manage` and no project list.

Operation id: `usersRemove`.

Access: A session, or a token with the `members:manage` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `user` (string, required): User id.

Answer (status 200):

- `id` (string, required)
- `deleted` (true, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/users/<user>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp users rm`. MCP: `remove_user`.

#### `POST /v1/users/{user}/two-factor/reset`

Turn off another person's two-factor sign-in, for someone who lost their authenticator app and recovery codes. Their browser sessions end; their tokens keep working. Owner only, and only in the browser: a token cannot do it. Not for your own account (use the Account screen).

Operation id: `usersTwoFactorReset`.

Access: A signed-in person only; tokens are refused. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `user` (string, required): User id.

Answer (status 200):

- `id` (string, required)
- `reset` (true, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/users/<user>/two-factor/reset" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: none. MCP: none.

## Your account

#### `POST /v1/account/password`

Change your password. The current one is required. Every other browser session of yours is signed out; this one stays. Tokens are not affected. The new password must be 12 to 200 characters.

Operation id: `accountPasswordChange`.

Access: A signed-in person only; tokens are refused. Role: no project role is needed (or the handler decides what you may see).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `currentPassword` (string, required)
- `newPassword` (string, required)

Answer (status 200):

- `changed` (true, required)
- `otherSessionsSignedOut` (integer, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `validation_failed` (400), `rate_limited` (429), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/account/password" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"currentPassword":"<currentPassword>","newPassword":"<newPassword>"}'
````

CLI: none. MCP: none.

#### `GET /v1/account/sessions`

Your browser sessions that are still valid, newest first, with the one making this request marked.

Operation id: `accountSessionsList`.

Access: A signed-in person only; tokens are refused. Role: no project role is needed (or the handler decides what you may see).

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].lastUsedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].expiresAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].current` (boolean, required): True for the session making this request.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/account/sessions" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: none. MCP: none.

#### `DELETE /v1/account/sessions`

Sign out every other browser session of yours. This one stays.

Operation id: `accountSessionsRevokeOthers`.

Access: A signed-in person only; tokens are refused. Role: no project role is needed (or the handler decides what you may see).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Answer (status 200):

- `signedOut` (integer, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/account/sessions" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: none. MCP: none.

#### `POST /v1/account/two-factor/start`

Begin turning on two-factor sign-in. Makes a new secret (kept pending, replacing any earlier pending one) and returns it with the `otpauth://` address an authenticator app reads, usually as a QR code. Nothing changes at sign-in until `accountTwoFactorConfirm` succeeds. Browser session only.

Operation id: `accountTwoFactorStart`.

Access: A signed-in person only; tokens are refused. Role: no project role is needed (or the handler decides what you may see).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Answer (status 200):

- `secret` (string, required): The secret in base32, for typing into an authenticator app by hand. Shown here only.
- `uri` (string, required): The `otpauth://totp/...` address that carries the secret. Draw it as a QR code.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `conflict` (409), `rate_limited` (429), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/account/two-factor/start" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: none. MCP: none.

#### `POST /v1/account/two-factor/confirm`

Finish turning on two-factor sign-in with the first 6-digit code from the app. Returns 10 recovery codes, once: each works one time in place of an app code.

Operation id: `accountTwoFactorConfirm`.

Access: A signed-in person only; tokens are refused. Role: no project role is needed (or the handler decides what you may see).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `code` (string, required)

Answer (status 200):

- `recoveryCodes` (array of string, required): Shown once. Only their hashes are kept.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `two_factor_invalid` (401), `token_invalid` (401), `forbidden` (403), `validation_failed` (400), `conflict` (409), `rate_limited` (429), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/account/two-factor/confirm" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"code":"<code>"}'
````

CLI: none. MCP: none.

#### `POST /v1/account/two-factor/disable`

Turn two-factor sign-in off. Needs your password and a current code (or a recovery code).

Operation id: `accountTwoFactorDisable`.

Access: A signed-in person only; tokens are refused. Role: no project role is needed (or the handler decides what you may see).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `password` (string, required)
- `code` (string, required): The 6-digit code from the authenticator app, or a recovery code.

Answer (status 200):

- `disabled` (true, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `two_factor_invalid` (401), `two_factor_locked` (429), `token_invalid` (401), `forbidden` (403), `validation_failed` (400), `conflict` (409), `rate_limited` (429), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/account/two-factor/disable" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"password":"<password>","code":"<code>"}'
````

CLI: none. MCP: none.

#### `POST /v1/account/two-factor/recovery-codes`

Make 10 new recovery codes; the old ones stop working. Needs a current code (or a recovery code). Returned once.

Operation id: `accountTwoFactorRecoveryCodes`.

Access: A signed-in person only; tokens are refused. Role: no project role is needed (or the handler decides what you may see).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `code` (string, required): The 6-digit code from the authenticator app, or a recovery code.

Answer (status 200):

- `recoveryCodes` (array of string, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `two_factor_invalid` (401), `two_factor_locked` (429), `token_invalid` (401), `forbidden` (403), `validation_failed` (400), `conflict` (409), `rate_limited` (429), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/account/two-factor/recovery-codes" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"code":"<code>"}'
````

CLI: none. MCP: none.

## Usage

#### `GET /v1/projects/{project}/apps/{app}/usage`

An app's CPU, memory, network, block IO and disk over the last hour, day or 7 days: sampled every minute, kept by the minute for a day and by the hour for 7 days. Summed over the containers counted: production's by default, or `environment` (an environment id, or `all` for production, previews and kept older versions). A viewer may read.

Operation id: `usageApp`.

Access: A session or any valid token. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.

Query:

- `range` ("1h" | "24h" | "7d"): How far back: `1h` and `24h` by the minute, `7d` by the hour. Default: `"1h"`.
- `environment` (string): `production` (the default), `all`, or an environment id (environmentsList).

Answer (status 200):

- `range` ("1h" | "24h" | "7d", required)
- `resolution` ("minute" | "hour", required)
- `from` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `to` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `environment` (string, required): What was counted: an environment id, or `all`. Without an `environment` query, production's.
- `points` (array of object, required): Oldest first. A minute or hour with no sample is not there.
  - `points[].time` (string (date-time), required): The minute, or the hour, this point is for: a moment in UTC with milliseconds, for example 2026-12-03T10:00:00.000Z.
  - `points[].cpuPercent` (number, required): 100 is one full core. Over 100 on several cores. An hour's point: the average.
  - `points[].cpuPercentMax` (number, required): The highest minute (a minute's point: the same as cpuPercent). Over several containers an hour's is the sum of each one's highest.
  - `points[].memoryBytes` (integer, required): Memory in use, without reclaimable cache. An hour's point: the average.
  - `points[].memoryBytesMax` (integer, required)
  - `points[].memoryLimitBytes` (integer, required)
  - `points[].networkRxBytes` (integer, required): Received in the minute.
  - `points[].networkTxBytes` (integer, required): Sent in the minute.
  - `points[].blockReadBytes` (integer, required)
  - `points[].blockWriteBytes` (integer, required)
  - `points[].diskBytes` (integer or null, required): The containers' writable layers and the app's Next.js cache volume, measured every 10 minutes; null before the first measurement.
- `latest` (object or null, required): The newest point, or null when nothing was sampled in the range (the app is not running, or not for a minute yet).
  - `latest.time` (string (date-time), required): The minute, or the hour, this point is for: a moment in UTC with milliseconds, for example 2026-12-03T10:00:00.000Z.
  - `latest.cpuPercent` (number, required): 100 is one full core. Over 100 on several cores. An hour's point: the average.
  - `latest.cpuPercentMax` (number, required): The highest minute (a minute's point: the same as cpuPercent). Over several containers an hour's is the sum of each one's highest.
  - `latest.memoryBytes` (integer, required): Memory in use, without reclaimable cache. An hour's point: the average.
  - `latest.memoryBytesMax` (integer, required)
  - `latest.memoryLimitBytes` (integer, required)
  - `latest.networkRxBytes` (integer, required): Received in the minute.
  - `latest.networkTxBytes` (integer, required): Sent in the minute.
  - `latest.blockReadBytes` (integer, required)
  - `latest.blockWriteBytes` (integer, required)
  - `latest.diskBytes` (integer or null, required): The containers' writable layers and the app's Next.js cache volume, measured every 10 minutes; null before the first measurement.
- `peak` (object or null, required): The highest of each value over the range, null with no points.
  - `peak.cpuPercent` (number, required)
  - `peak.memoryBytes` (integer, required)
  - `peak.networkRxBytes` (integer, required)
  - `peak.networkTxBytes` (integer, required)
  - `peak.diskBytes` (integer or null, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/apps/<app>/usage" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp usage`. MCP: `get_app_usage`.

#### `GET /v1/projects/{project}/usage`

The newest production usage of every app in a project, one row each. A viewer may read.

Operation id: `usageProject`.

Access: A session or any valid token. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.

Answer (status 200):

- `items` (array of object, required)
  - `items[].appId` (string, required)
  - `items[].appSlug` (string, required)
  - `items[].latest` (object or null, required): Null when the app has no running production container sampled in the last few minutes.
    - `items[].latest.time` (string (date-time), required): The minute, or the hour, this point is for: a moment in UTC with milliseconds, for example 2026-12-03T10:00:00.000Z.
    - `items[].latest.cpuPercent` (number, required): 100 is one full core. Over 100 on several cores. An hour's point: the average.
    - `items[].latest.cpuPercentMax` (number, required): The highest minute (a minute's point: the same as cpuPercent). Over several containers an hour's is the sum of each one's highest.
    - `items[].latest.memoryBytes` (integer, required): Memory in use, without reclaimable cache. An hour's point: the average.
    - `items[].latest.memoryBytesMax` (integer, required)
    - `items[].latest.memoryLimitBytes` (integer, required)
    - `items[].latest.networkRxBytes` (integer, required): Received in the minute.
    - `items[].latest.networkTxBytes` (integer, required): Sent in the minute.
    - `items[].latest.blockReadBytes` (integer, required)
    - `items[].latest.blockWriteBytes` (integer, required)
    - `items[].latest.diskBytes` (integer or null, required): The containers' writable layers and the app's Next.js cache volume, measured every 10 minutes; null before the first measurement.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/usage" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: none. MCP: `get_project_usage`.

#### `GET /v1/usage/host`

The server's own CPU, memory and the free disk of the data directory over the last hour, day or 7 days. The owner only.

Operation id: `usageHost`.

Access: A session or any valid token. Role: owner only.

Query:

- `range` ("1h" | "24h" | "7d"): How far back: `1h` and `24h` by the minute, `7d` by the hour. Default: `"1h"`.

Answer (status 200):

- `range` ("1h" | "24h" | "7d", required)
- `resolution` ("minute" | "hour", required)
- `from` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `to` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `points` (array of object, required)
  - `points[].time` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `points[].cpuPercent` (number, required): Of all the host's cores together.
  - `points[].memoryUsedBytes` (integer, required)
  - `points[].memoryTotalBytes` (integer, required)
  - `points[].diskFreeBytes` (integer, required): Free where the data directory is.
  - `points[].diskTotalBytes` (integer, required)
- `latest` (object or null, required)
  - `latest.time` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `latest.cpuPercent` (number, required): Of all the host's cores together.
  - `latest.memoryUsedBytes` (integer, required)
  - `latest.memoryTotalBytes` (integer, required)
  - `latest.diskFreeBytes` (integer, required): Free where the data directory is.
  - `latest.diskTotalBytes` (integer, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/usage/host" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: none. MCP: `get_host_usage`.

## Metrics

#### `GET /v1/projects/{project}/apps/{app}/metrics`

An app's requests as the proxy saw them: totals over time (requests, status 2xx to 5xx, bytes out, median, 95th and 99th percentile time to answer) and the busiest routes. Kept by the minute for 7 days and by the hour for 30. Nothing about the visitor is kept. A viewer may read.

Operation id: `metricsApp`.

Access: A session or any valid token. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.

Query:

- `range` ("1h" | "6h" | "24h" | "7d" | "30d"): How far back: `1h` and `6h` by the minute, `24h` and `7d` by the hour, `30d` by 6 hours. Default: `"1h"`.
- `environment` (string): `production` (the default), `preview` (every preview environment), `all`, or an environment id (environmentsList).

Answer (status 200):

- `range` ("1h" | "6h" | "24h" | "7d" | "30d", required)
- `stepSeconds` (integer, required): The width of one point.
- `from` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `to` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `environment` (string, required): What was counted: `production`, `preview` (every preview), `all`, or an environment id.
- `points` (array of object, required): Oldest first. A step with no request is not there.
  - `points[].time` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `points[].requests` (integer, required)
  - `points[].status2xx` (integer, required)
  - `points[].status3xx` (integer, required)
  - `points[].status4xx` (integer, required)
  - `points[].status5xx` (integer, required)
  - `points[].bytesOut` (integer, required): Bytes of response bodies sent to visitors.
  - `points[].p50Ms` (number or null, required): Median time to answer, milliseconds. Null with no requests.
  - `points[].p95Ms` (number or null, required)
  - `points[].p99Ms` (number or null, required)
- `totals` (object, required)
  - `totals.requests` (integer, required)
  - `totals.status2xx` (integer, required)
  - `totals.status3xx` (integer, required)
  - `totals.status4xx` (integer, required)
  - `totals.status5xx` (integer, required)
  - `totals.bytesOut` (integer, required): Bytes of response bodies sent to visitors.
  - `totals.p50Ms` (number or null, required): Median time to answer, milliseconds. Null with no requests.
  - `totals.p95Ms` (number or null, required)
  - `totals.p99Ms` (number or null, required)
  - `totals.errorRate` (number, required): Share of requests answered 5xx, 0 to 1.
- `routes` (array of object, required): The 100 busiest routes in the range, busiest first.
  - `routes[].route` (string, required): The path with numbers, ids and hashes replaced by `:id` and `:hash`, no query string, for example `/api/users/:id`. A route past the limit of distinct routes in a minute counts as `other`.
  - `routes[].requests` (integer, required)
  - `routes[].status2xx` (integer, required)
  - `routes[].status3xx` (integer, required)
  - `routes[].status4xx` (integer, required)
  - `routes[].status5xx` (integer, required)
  - `routes[].bytesOut` (integer, required): Bytes of response bodies sent to visitors.
  - `routes[].p50Ms` (number or null, required): Median time to answer, milliseconds. Null with no requests.
  - `routes[].p95Ms` (number or null, required)
  - `routes[].p99Ms` (number or null, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/apps/<app>/metrics" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp metrics`. MCP: `get_app_metrics`.

#### `GET /v1/metrics`

Requests of every project you can see: all of them over time, and each project's totals and requests over time, busiest first. Same figures and keep as metricsApp.

Operation id: `metricsOverview`.

Access: A session or any valid token. Role: no project role is needed (or the handler decides what you may see).

Query:

- `range` ("1h" | "6h" | "24h" | "7d" | "30d"): How far back: `1h` and `6h` by the minute, `24h` and `7d` by the hour, `30d` by 6 hours. Default: `"1h"`.
- `environment` (string): `production` (the default), `preview` (every preview environment), `all`, or an environment id (environmentsList).

Answer (status 200):

- `range` ("1h" | "6h" | "24h" | "7d" | "30d", required)
- `stepSeconds` (integer, required)
- `from` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `to` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `environment` (string, required)
- `points` (array of object, required): Every project you can see, together.
  - `points[].time` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `points[].requests` (integer, required)
  - `points[].status2xx` (integer, required)
  - `points[].status3xx` (integer, required)
  - `points[].status4xx` (integer, required)
  - `points[].status5xx` (integer, required)
  - `points[].bytesOut` (integer, required): Bytes of response bodies sent to visitors.
  - `points[].p50Ms` (number or null, required): Median time to answer, milliseconds. Null with no requests.
  - `points[].p95Ms` (number or null, required)
  - `points[].p99Ms` (number or null, required)
- `totals` (object, required)
  - `totals.requests` (integer, required)
  - `totals.status2xx` (integer, required)
  - `totals.status3xx` (integer, required)
  - `totals.status4xx` (integer, required)
  - `totals.status5xx` (integer, required)
  - `totals.bytesOut` (integer, required): Bytes of response bodies sent to visitors.
  - `totals.p50Ms` (number or null, required): Median time to answer, milliseconds. Null with no requests.
  - `totals.p95Ms` (number or null, required)
  - `totals.p99Ms` (number or null, required)
  - `totals.errorRate` (number, required): Share of requests answered 5xx, 0 to 1.
- `projects` (array of object, required): The projects with requests, busiest first (at most 50).
  - `projects[].projectId` (string, required)
  - `projects[].projectSlug` (string, required)
  - `projects[].projectName` (string, required)
  - `projects[].totals` (object, required)
    - `projects[].totals.requests` (integer, required)
    - `projects[].totals.status2xx` (integer, required)
    - `projects[].totals.status3xx` (integer, required)
    - `projects[].totals.status4xx` (integer, required)
    - `projects[].totals.status5xx` (integer, required)
    - `projects[].totals.bytesOut` (integer, required): Bytes of response bodies sent to visitors.
    - `projects[].totals.p50Ms` (number or null, required): Median time to answer, milliseconds. Null with no requests.
    - `projects[].totals.p95Ms` (number or null, required)
    - `projects[].totals.p99Ms` (number or null, required)
    - `projects[].totals.errorRate` (number, required): Share of requests answered 5xx, 0 to 1.
  - `projects[].points` (array of object, required): Requests and 5xx per step, oldest first.
    - `projects[].points[].time` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
    - `projects[].points[].requests` (integer, required)
    - `projects[].points[].status5xx` (integer, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/metrics" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp metrics`. MCP: `get_account_metrics`.

#### `GET /v1/metrics/uptime`

Uptime of every app you can see that has a live production version: the share of the range it answered its health check, and each outage with when it began and ended. Read from what the app-down monitor recorded (one check a minute; an outage begins at the third failed check in a row), which is kept for as long as the app exists.

Operation id: `metricsUptime`.

Access: A session or any valid token. Role: no project role is needed (or the handler decides what you may see).

Query:

- `range` ("1h" | "6h" | "24h" | "7d" | "30d"): How far back: `1h`, `6h`, `24h`, `7d` or `30d`. Default: `"30d"`.

Answer (status 200):

- `range` ("1h" | "6h" | "24h" | "7d" | "30d", required)
- `from` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `to` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `apps` (array of object, required): Every app you can see that has a live production version, least uptime first.
  - `apps[].projectId` (string, required)
  - `apps[].projectSlug` (string, required)
  - `apps[].projectName` (string, required)
  - `apps[].appId` (string, required)
  - `apps[].appSlug` (string, required)
  - `apps[].appName` (string, required)
  - `apps[].since` (string (date-time), required): From when the figures count, UTC with milliseconds: the start of the range, or when the app was made if that is later.
  - `apps[].downSince` (string (date-time) or null, required): Since when the app has not answered, UTC with milliseconds; null while it answers.
  - `apps[].uptime` (number, required): Share of the time since `since` that was not in an outage, 0 to 1.
  - `apps[].incidents` (integer, required): Outages that touch the range, the one going on now included.
  - `apps[].downSeconds` (integer, required): Seconds in an outage since `since`.
- `incidents` (array of object, required): The outages that touch the range, newest first (at most 100).
  - `incidents[].projectSlug` (string, required)
  - `incidents[].projectName` (string, required)
  - `incidents[].appId` (string, required)
  - `incidents[].appSlug` (string, required)
  - `incidents[].appName` (string, required)
  - `incidents[].startedAt` (string (date-time), required): When the third health check in a row failed, UTC with milliseconds.
  - `incidents[].endedAt` (string (date-time) or null, required): When the app answered again, UTC with milliseconds; null while the outage goes on.
  - `incidents[].seconds` (integer, required): How long it lasted, or has lasted so far.
  - `incidents[].restarted` (boolean, required): Whether the server restarted the container when the outage began (it does for a container that is running but not answering).

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/metrics/uptime" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: none. MCP: `get_uptime`.

## Insights

#### `GET /v1/projects/{project}/apps/{app}/insights`

An app's Speed Insights: the Real Experience Score and the 75th percentile of LCP, INP, CLS, FCP and TTFB from real visitors' browsers, for the range, by day, by route and by deployment, for mobile and desktop. Daily figures are kept 90 days. Nothing about the visitor is kept. A viewer may read.

Operation id: `insightsApp`.

Access: A session or any valid token. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.

Query:

- `range` ("1d" | "7d" | "30d" | "90d"): How many days back, today included. Default: `"7d"`.
- `environment` (string): `production` (the default), `preview`, `all`, or an environment id (environmentsList).
- `device` ("all" | "mobile" | "desktop"): `mobile`, `desktop`, or `all` (the default). Default: `"all"`.

Answer (status 200):

- `enabled` (boolean, required): Whether Speed Insights is on for the app. Off: nothing is collected and the app's addresses have no insights route.
- `scriptTag` (string, required): The tag to put in the app's HTML head. The React component in `@onenomad/insights` renders the same tag.
- `range` ("1d" | "7d" | "30d" | "90d", required)
- `from` (string, required): The first UTC day counted.
- `to` (string, required): The last UTC day counted.
- `environment` (string, required): What was counted: `production`, `preview`, `all`, or an environment id.
- `device` ("all" | "mobile" | "desktop", required)
- `totals` (object, required): The whole range. The 75th percentile of a range is the mean of its days' 75th percentiles, weighted by their page views.
  - `totals.samples` (integer, required): Page views reported.
  - `totals.score` (integer or null, required): The Real Experience Score, 0 to 100: 90 and up good, 50 to 89 needs improvement, below 50 poor. Null with no samples.
  - `totals.rating` ("good" | "needs-improvement" | "poor" or null, required)
  - `totals.lcp` (number or null, required): Largest Contentful Paint, 75th percentile, milliseconds.
  - `totals.inp` (number or null, required): Interaction to Next Paint, 75th percentile, milliseconds.
  - `totals.cls` (number or null, required): Cumulative Layout Shift, 75th percentile, no unit.
  - `totals.fcp` (number or null, required): First Contentful Paint, 75th percentile, milliseconds.
  - `totals.ttfb` (number or null, required): Time to First Byte, 75th percentile, milliseconds.
- `devices` (object, required)
  - `devices.mobile` (object or null, required)
    - `devices.mobile.samples` (integer, required): Page views reported.
    - `devices.mobile.score` (integer or null, required): The Real Experience Score, 0 to 100: 90 and up good, 50 to 89 needs improvement, below 50 poor. Null with no samples.
    - `devices.mobile.rating` ("good" | "needs-improvement" | "poor" or null, required)
    - `devices.mobile.lcp` (number or null, required): Largest Contentful Paint, 75th percentile, milliseconds.
    - `devices.mobile.inp` (number or null, required): Interaction to Next Paint, 75th percentile, milliseconds.
    - `devices.mobile.cls` (number or null, required): Cumulative Layout Shift, 75th percentile, no unit.
    - `devices.mobile.fcp` (number or null, required): First Contentful Paint, 75th percentile, milliseconds.
    - `devices.mobile.ttfb` (number or null, required): Time to First Byte, 75th percentile, milliseconds.
  - `devices.desktop` (object or null, required)
    - `devices.desktop.samples` (integer, required): Page views reported.
    - `devices.desktop.score` (integer or null, required): The Real Experience Score, 0 to 100: 90 and up good, 50 to 89 needs improvement, below 50 poor. Null with no samples.
    - `devices.desktop.rating` ("good" | "needs-improvement" | "poor" or null, required)
    - `devices.desktop.lcp` (number or null, required): Largest Contentful Paint, 75th percentile, milliseconds.
    - `devices.desktop.inp` (number or null, required): Interaction to Next Paint, 75th percentile, milliseconds.
    - `devices.desktop.cls` (number or null, required): Cumulative Layout Shift, 75th percentile, no unit.
    - `devices.desktop.fcp` (number or null, required): First Contentful Paint, 75th percentile, milliseconds.
    - `devices.desktop.ttfb` (number or null, required): Time to First Byte, 75th percentile, milliseconds.
- `days` (array of object, required): Oldest first. A day with no report is not there.
  - `days[].day` (string, required): The UTC day, YYYY-MM-DD.
  - `days[].samples` (integer, required): Page views reported.
  - `days[].score` (integer or null, required): The Real Experience Score, 0 to 100: 90 and up good, 50 to 89 needs improvement, below 50 poor. Null with no samples.
  - `days[].rating` ("good" | "needs-improvement" | "poor" or null, required)
  - `days[].lcp` (number or null, required): Largest Contentful Paint, 75th percentile, milliseconds.
  - `days[].inp` (number or null, required): Interaction to Next Paint, 75th percentile, milliseconds.
  - `days[].cls` (number or null, required): Cumulative Layout Shift, 75th percentile, no unit.
  - `days[].fcp` (number or null, required): First Contentful Paint, 75th percentile, milliseconds.
  - `days[].ttfb` (number or null, required): Time to First Byte, 75th percentile, milliseconds.
- `routes` (array of object, required): The routes with the most page views, busiest first.
  - `routes[].route` (string, required): The path with numbers, ids and hashes replaced by `:id` and `:hash`; routes past the day's limit count as `other`.
  - `routes[].samples` (integer, required): Page views reported.
  - `routes[].score` (integer or null, required): The Real Experience Score, 0 to 100: 90 and up good, 50 to 89 needs improvement, below 50 poor. Null with no samples.
  - `routes[].rating` ("good" | "needs-improvement" | "poor" or null, required)
  - `routes[].lcp` (number or null, required): Largest Contentful Paint, 75th percentile, milliseconds.
  - `routes[].inp` (number or null, required): Interaction to Next Paint, 75th percentile, milliseconds.
  - `routes[].cls` (number or null, required): Cumulative Layout Shift, 75th percentile, no unit.
  - `routes[].fcp` (number or null, required): First Contentful Paint, 75th percentile, milliseconds.
  - `routes[].ttfb` (number or null, required): Time to First Byte, 75th percentile, milliseconds.
- `deployments` (array of object, required): The deployments with reports in the range, most recent day first. Compare two to see whether a deploy made a page slower.
  - `deployments[].deploymentId` (string or null, required): The deployment that served the page when the report arrived. Null when the server could not tell.
  - `deployments[].samples` (integer, required): Page views reported.
  - `deployments[].score` (integer or null, required): The Real Experience Score, 0 to 100: 90 and up good, 50 to 89 needs improvement, below 50 poor. Null with no samples.
  - `deployments[].rating` ("good" | "needs-improvement" | "poor" or null, required)
  - `deployments[].lcp` (number or null, required): Largest Contentful Paint, 75th percentile, milliseconds.
  - `deployments[].inp` (number or null, required): Interaction to Next Paint, 75th percentile, milliseconds.
  - `deployments[].cls` (number or null, required): Cumulative Layout Shift, 75th percentile, no unit.
  - `deployments[].fcp` (number or null, required): First Contentful Paint, 75th percentile, milliseconds.
  - `deployments[].ttfb` (number or null, required): Time to First Byte, 75th percentile, milliseconds.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/apps/<app>/insights" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp insights`. MCP: `get_app_insights`.

#### `GET /v1/insights`

The Speed Insights of every project you can see: the Real Experience Score and the 75th percentile of each vital for all of them, and for each project and each of its apps, busiest first. Same range, environment and device as insightsApp.

Operation id: `insightsOverview`.

Access: A session or any valid token. Role: no project role is needed (or the handler decides what you may see).

Query:

- `range` ("1d" | "7d" | "30d" | "90d"): How many days back, today included. Default: `"7d"`.
- `environment` (string): `production` (the default), `preview`, `all`, or an environment id.
- `device` ("all" | "mobile" | "desktop"): `mobile`, `desktop`, or `all` (the default). Default: `"all"`.

Answer (status 200):

- `range` ("1d" | "7d" | "30d" | "90d", required)
- `from` (string, required)
- `to` (string, required)
- `environment` (string, required)
- `device` ("all" | "mobile" | "desktop", required)
- `totals` (object, required): Every project you can see, together.
  - `totals.samples` (integer, required): Page views reported.
  - `totals.score` (integer or null, required): The Real Experience Score, 0 to 100: 90 and up good, 50 to 89 needs improvement, below 50 poor. Null with no samples.
  - `totals.rating` ("good" | "needs-improvement" | "poor" or null, required)
  - `totals.lcp` (number or null, required): Largest Contentful Paint, 75th percentile, milliseconds.
  - `totals.inp` (number or null, required): Interaction to Next Paint, 75th percentile, milliseconds.
  - `totals.cls` (number or null, required): Cumulative Layout Shift, 75th percentile, no unit.
  - `totals.fcp` (number or null, required): First Contentful Paint, 75th percentile, milliseconds.
  - `totals.ttfb` (number or null, required): Time to First Byte, 75th percentile, milliseconds.
- `enabledApps` (integer, required): How many apps you can see have Speed Insights switched on.
- `projects` (array of object, required): The projects with page views, busiest first (at most 50).
  - `projects[].projectId` (string, required)
  - `projects[].projectSlug` (string, required)
  - `projects[].projectName` (string, required)
  - `projects[].samples` (integer, required): Page views reported.
  - `projects[].score` (integer or null, required): The Real Experience Score, 0 to 100: 90 and up good, 50 to 89 needs improvement, below 50 poor. Null with no samples.
  - `projects[].rating` ("good" | "needs-improvement" | "poor" or null, required)
  - `projects[].lcp` (number or null, required): Largest Contentful Paint, 75th percentile, milliseconds.
  - `projects[].inp` (number or null, required): Interaction to Next Paint, 75th percentile, milliseconds.
  - `projects[].cls` (number or null, required): Cumulative Layout Shift, 75th percentile, no unit.
  - `projects[].fcp` (number or null, required): First Contentful Paint, 75th percentile, milliseconds.
  - `projects[].ttfb` (number or null, required): Time to First Byte, 75th percentile, milliseconds.
  - `projects[].apps` (array of object, required): The project's apps with page views in the range, busiest first.
    - `projects[].apps[].appSlug` (string, required)
    - `projects[].apps[].appName` (string, required)
    - `projects[].apps[].samples` (integer, required): Page views reported.
    - `projects[].apps[].score` (integer or null, required): The Real Experience Score, 0 to 100: 90 and up good, 50 to 89 needs improvement, below 50 poor. Null with no samples.
    - `projects[].apps[].rating` ("good" | "needs-improvement" | "poor" or null, required)
    - `projects[].apps[].lcp` (number or null, required): Largest Contentful Paint, 75th percentile, milliseconds.
    - `projects[].apps[].inp` (number or null, required): Interaction to Next Paint, 75th percentile, milliseconds.
    - `projects[].apps[].cls` (number or null, required): Cumulative Layout Shift, 75th percentile, no unit.
    - `projects[].apps[].fcp` (number or null, required): First Contentful Paint, 75th percentile, milliseconds.
    - `projects[].apps[].ttfb` (number or null, required): Time to First Byte, 75th percentile, milliseconds.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/insights" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp insights`. MCP: `get_account_insights`.

#### `PATCH /v1/projects/{project}/apps/{app}/insights`

Turn Speed Insights on or off for an app. On: Caddy sends `/_basecamp/insights/*` on every address of the app (its own, previews and custom domains) to the server, and the app adds the script tag. Off: the route is removed and reports are refused; what was kept stays until it expires. Needs the developer role and a token with the `deploy` scope.

Operation id: `insightsSet`.

Access: A session, or a token with the `deploy` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.

Body (JSON):

- `enabled` (boolean, required)

Answer (status 200):

- `enabled` (boolean, required)
- `scriptTag` (string, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X PATCH "$SERVER_URL/v1/projects/<project>/apps/<app>/insights" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"enabled":true}'
````

CLI: `camp insights`. MCP: `set_app_insights`.

## Analytics

#### `GET /v1/projects/{project}/apps/{app}/analytics`

An app's Web Analytics: visitors, page views and bounce rate over the range, and the top pages, referrers, UTM values, countries, devices, browsers and operating systems, each of which can be a filter for all the rest. Hourly and daily figures are kept for as long as the app exists. No cookie, address or user agent is kept. A viewer may read.

Operation id: `analyticsApp`.

Access: A session or any valid token. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.

Query:

- `range` ("1d" | "7d" | "30d" | "90d" | "all"): How many days back, today included. `1d` is today, by hour; `all` is everything since the first view. Default: `"7d"`.
- `environment` (string): `production` (the default), `preview`, `all`, or an environment id (environmentsList).
- `limit` (integer): How many entries in each top list. Default: `10`.
- `page` (string): Only views of this path.
- `referrer` (string): Only views that came from this referrer host (empty: direct).
- `utmSource` (string): Only views with this utm_source.
- `utmMedium` (string): Only views with this utm_medium.
- `utmCampaign` (string): Only views with this utm_campaign.
- `country` (string): Only views from this country (two letters; empty: not known).
- `device` (string): Only `desktop`, `mobile` or `tablet`.
- `browser` (string): Only this browser.
- `os` (string): Only this operating system.

Answer (status 200):

- `enabled` (boolean, required): Whether Web Analytics is on for the app. Off: nothing is collected.
- `scriptTag` (string, required): The tag to put in the app's HTML head (the same one as Speed Insights).
- `range` ("1d" | "7d" | "30d" | "90d" | "all", required)
- `from` (string, required): The first UTC day counted.
- `to` (string, required): The last UTC day counted.
- `environment` (string, required): What was counted: `production`, `preview`, `all`, or an environment id.
- `granularity` ("hour" | "day", required): `hour` for the range `1d` without filters, otherwise `day`.
- `totals` (object, required)
  - `totals.visitors` (integer, required): Different visitors. A visitor is counted once a day; over several days the days' visitors add up (a visitor who comes back on another day counts again, because nothing links the days).
  - `totals.pageViews` (integer, required)
  - `totals.bounceRate` (number or null, required): The share of visitors who viewed one page only, in the day (or hour). Null with no visitors.
- `series` (array of object, required): Oldest first. An hour or a day with no view is not there.
  - `series[].at` (string, required): The UTC day (YYYY-MM-DD), or the UTC hour (YYYY-MM-DDTHH:00Z) when the granularity is `hour`.
  - `series[].visitors` (integer, required): Different visitors. A visitor is counted once a day; over several days the days' visitors add up (a visitor who comes back on another day counts again, because nothing links the days).
  - `series[].pageViews` (integer, required)
  - `series[].bounceRate` (number or null, required): The share of visitors who viewed one page only, in the day (or hour). Null with no visitors.
- `pages` (array of object, required)
  - `pages[].value` (string or null, required): The path, referrer host, UTM value, country code (ISO 3166-1 alpha-2), device class, browser or operating system. Null: no referrer (direct) or a country that is not known.
  - `pages[].visitors` (integer, required): Different visitors. A visitor is counted once a day; over several days the days' visitors add up (a visitor who comes back on another day counts again, because nothing links the days).
  - `pages[].pageViews` (integer, required)
  - `pages[].bounceRate` (number or null, required): The share of visitors who viewed one page only, in the day (or hour). Null with no visitors.
- `referrers` (array of object, required)
  - `referrers[].value` (string or null, required): The path, referrer host, UTM value, country code (ISO 3166-1 alpha-2), device class, browser or operating system. Null: no referrer (direct) or a country that is not known.
  - `referrers[].visitors` (integer, required): Different visitors. A visitor is counted once a day; over several days the days' visitors add up (a visitor who comes back on another day counts again, because nothing links the days).
  - `referrers[].pageViews` (integer, required)
  - `referrers[].bounceRate` (number or null, required): The share of visitors who viewed one page only, in the day (or hour). Null with no visitors.
- `utmSources` (array of object, required)
  - `utmSources[].value` (string or null, required): The path, referrer host, UTM value, country code (ISO 3166-1 alpha-2), device class, browser or operating system. Null: no referrer (direct) or a country that is not known.
  - `utmSources[].visitors` (integer, required): Different visitors. A visitor is counted once a day; over several days the days' visitors add up (a visitor who comes back on another day counts again, because nothing links the days).
  - `utmSources[].pageViews` (integer, required)
  - `utmSources[].bounceRate` (number or null, required): The share of visitors who viewed one page only, in the day (or hour). Null with no visitors.
- `utmMediums` (array of object, required)
  - `utmMediums[].value` (string or null, required): The path, referrer host, UTM value, country code (ISO 3166-1 alpha-2), device class, browser or operating system. Null: no referrer (direct) or a country that is not known.
  - `utmMediums[].visitors` (integer, required): Different visitors. A visitor is counted once a day; over several days the days' visitors add up (a visitor who comes back on another day counts again, because nothing links the days).
  - `utmMediums[].pageViews` (integer, required)
  - `utmMediums[].bounceRate` (number or null, required): The share of visitors who viewed one page only, in the day (or hour). Null with no visitors.
- `utmCampaigns` (array of object, required)
  - `utmCampaigns[].value` (string or null, required): The path, referrer host, UTM value, country code (ISO 3166-1 alpha-2), device class, browser or operating system. Null: no referrer (direct) or a country that is not known.
  - `utmCampaigns[].visitors` (integer, required): Different visitors. A visitor is counted once a day; over several days the days' visitors add up (a visitor who comes back on another day counts again, because nothing links the days).
  - `utmCampaigns[].pageViews` (integer, required)
  - `utmCampaigns[].bounceRate` (number or null, required): The share of visitors who viewed one page only, in the day (or hour). Null with no visitors.
- `countries` (array of object, required): Countries come from the DB-IP Lite database (IP geolocation by DB-IP, CC BY 4.0, https://db-ip.com); show that credit wherever they are shown.
  - `countries[].value` (string or null, required): The path, referrer host, UTM value, country code (ISO 3166-1 alpha-2), device class, browser or operating system. Null: no referrer (direct) or a country that is not known.
  - `countries[].visitors` (integer, required): Different visitors. A visitor is counted once a day; over several days the days' visitors add up (a visitor who comes back on another day counts again, because nothing links the days).
  - `countries[].pageViews` (integer, required)
  - `countries[].bounceRate` (number or null, required): The share of visitors who viewed one page only, in the day (or hour). Null with no visitors.
- `devices` (array of object, required)
  - `devices[].value` (string or null, required): The path, referrer host, UTM value, country code (ISO 3166-1 alpha-2), device class, browser or operating system. Null: no referrer (direct) or a country that is not known.
  - `devices[].visitors` (integer, required): Different visitors. A visitor is counted once a day; over several days the days' visitors add up (a visitor who comes back on another day counts again, because nothing links the days).
  - `devices[].pageViews` (integer, required)
  - `devices[].bounceRate` (number or null, required): The share of visitors who viewed one page only, in the day (or hour). Null with no visitors.
- `browsers` (array of object, required)
  - `browsers[].value` (string or null, required): The path, referrer host, UTM value, country code (ISO 3166-1 alpha-2), device class, browser or operating system. Null: no referrer (direct) or a country that is not known.
  - `browsers[].visitors` (integer, required): Different visitors. A visitor is counted once a day; over several days the days' visitors add up (a visitor who comes back on another day counts again, because nothing links the days).
  - `browsers[].pageViews` (integer, required)
  - `browsers[].bounceRate` (number or null, required): The share of visitors who viewed one page only, in the day (or hour). Null with no visitors.
- `systems` (array of object, required): Operating systems.
  - `systems[].value` (string or null, required): The path, referrer host, UTM value, country code (ISO 3166-1 alpha-2), device class, browser or operating system. Null: no referrer (direct) or a country that is not known.
  - `systems[].visitors` (integer, required): Different visitors. A visitor is counted once a day; over several days the days' visitors add up (a visitor who comes back on another day counts again, because nothing links the days).
  - `systems[].pageViews` (integer, required)
  - `systems[].bounceRate` (number or null, required): The share of visitors who viewed one page only, in the day (or hour). Null with no visitors.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/apps/<app>/analytics" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp analytics`. MCP: `get_app_analytics`.

#### `GET /v1/analytics`

The Web Analytics of every project you can see: visitors, page views and bounce rate for all of them by day, and for each project and each of its apps, busiest first.

Operation id: `analyticsOverview`.

Access: A session or any valid token. Role: no project role is needed (or the handler decides what you may see).

Query:

- `range` ("1d" | "7d" | "30d" | "90d" | "all"): How many days back, today included; `all` is everything since the first view. Default: `"7d"`.
- `environment` (string): `production` (the default), `preview`, `all`, or an environment id.

Answer (status 200):

- `range` ("1d" | "7d" | "30d" | "90d" | "all", required)
- `from` (string, required)
- `to` (string, required)
- `environment` (string, required)
- `totals` (object, required): Every project you can see, together.
  - `totals.visitors` (integer, required): Different visitors. A visitor is counted once a day; over several days the days' visitors add up (a visitor who comes back on another day counts again, because nothing links the days).
  - `totals.pageViews` (integer, required)
  - `totals.bounceRate` (number or null, required): The share of visitors who viewed one page only, in the day (or hour). Null with no visitors.
- `series` (array of object, required): By day, oldest first.
  - `series[].at` (string, required): The UTC day (YYYY-MM-DD), or the UTC hour (YYYY-MM-DDTHH:00Z) when the granularity is `hour`.
  - `series[].visitors` (integer, required): Different visitors. A visitor is counted once a day; over several days the days' visitors add up (a visitor who comes back on another day counts again, because nothing links the days).
  - `series[].pageViews` (integer, required)
  - `series[].bounceRate` (number or null, required): The share of visitors who viewed one page only, in the day (or hour). Null with no visitors.
- `enabledApps` (integer, required): How many apps you can see have Web Analytics switched on.
- `projects` (array of object, required): The projects with views, busiest first (at most 50).
  - `projects[].projectId` (string, required)
  - `projects[].projectSlug` (string, required)
  - `projects[].projectName` (string, required)
  - `projects[].visitors` (integer, required): Different visitors. A visitor is counted once a day; over several days the days' visitors add up (a visitor who comes back on another day counts again, because nothing links the days).
  - `projects[].pageViews` (integer, required)
  - `projects[].bounceRate` (number or null, required): The share of visitors who viewed one page only, in the day (or hour). Null with no visitors.
  - `projects[].apps` (array of object, required): The project's apps with views in the range, busiest first.
    - `projects[].apps[].appSlug` (string, required)
    - `projects[].apps[].appName` (string, required)
    - `projects[].apps[].visitors` (integer, required): Different visitors. A visitor is counted once a day; over several days the days' visitors add up (a visitor who comes back on another day counts again, because nothing links the days).
    - `projects[].apps[].pageViews` (integer, required)
    - `projects[].apps[].bounceRate` (number or null, required): The share of visitors who viewed one page only, in the day (or hour). Null with no visitors.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/analytics" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp analytics`. MCP: `get_account_analytics`.

#### `PATCH /v1/projects/{project}/apps/{app}/analytics`

Turn Web Analytics on or off for an app. On: the server takes page views from the app's pages (the script tag is the one of Speed Insights, which can stay off). Off: page views are refused; what was kept stays. Needs the developer role and a token with the `deploy` scope.

Operation id: `analyticsSet`.

Access: A session, or a token with the `deploy` scope. Role: `developer` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.

Body (JSON):

- `enabled` (boolean, required)

Answer (status 200):

- `enabled` (boolean, required)
- `scriptTag` (string, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X PATCH "$SERVER_URL/v1/projects/<project>/apps/<app>/analytics" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"enabled":true}'
````

CLI: `camp analytics`. MCP: `set_app_analytics`.

## Drains

#### `GET /v1/drains`

List the account's log drains: where each sends, for which projects, sources and environments, and its delivery status (last success, last error, lines delivered and lines dropped). Keys are never shown. Needs the owner or a project admin; an admin works only with drains set for projects they administer.

Operation id: `drainsList`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].name` (string, required)
  - `items[].enabled` (boolean, required)
  - `items[].kind` (string, required): One of the known values (https, datadog, axiom, betterstack, syslog). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `items[].destination` (object, required)
    - `items[].destination.url` (string or null, required): An HTTPS drain's address with the path and query hidden (it may carry a token).
    - `items[].destination.format` (string or null, required)
    - `items[].destination.headerNames` (array of string, required): The names of an HTTPS drain's extra headers; the values are never shown.
    - `items[].destination.site` (string or null, required)
    - `items[].destination.dataset` (string or null, required)
    - `items[].destination.host` (string or null, required)
    - `items[].destination.port` (integer or null, required)
  - `items[].projects` (array of object, required): Empty: every project.
    - `items[].projects[].id` (string, required)
    - `items[].projects[].slug` (string, required)
    - `items[].projects[].name` (string, required)
  - `items[].sources` (array of string, required)
  - `items[].environments` (array of string, required)
  - `items[].status` (object, required)
    - `items[].status.lastSuccessAt` (string (date-time) or null, required): When, in UTC with milliseconds, a delivery last got an answer that says it was received.
    - `items[].status.lastAttemptAt` (string (date-time) or null, required)
    - `items[].status.lastError` (string or null, required): Why the last delivery failed, without the address or any key; null after a success.
    - `items[].status.sentLines` (integer, required): Lines delivered since the drain was made.
    - `items[].status.droppedLines` (integer, required): Lines thrown away, oldest first, because the receiver was too slow or down and the buffer was full.
  - `items[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/drains" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp drains list`. MCP: `list_log_drains`.

#### `POST /v1/drains`

Add a log drain: runtime and build logs and the request log of the chosen projects, sources and environments go to an HTTPS address (NDJSON or a JSON array, signed with an HMAC header), to Datadog, Axiom or Better Stack, or to a syslog server over TLS. Delivery is batched and retried, and never slows an app: when the receiver is down the oldest lines are dropped and counted. An HTTPS drain's signing secret is in the answer once. Needs the owner or a project admin; an admin works only with drains set for projects they administer. Only the owner may set a drain for every project.

Operation id: `drainsCreate`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `name` (string, required)
- `destination` (object, required)
  - `destination.kind` ("https", required)
  - `destination.url` (string (uri), required)
  - `destination.format` ("ndjson" | "json"): `ndjson`: one JSON line per log line. `json`: one JSON array per delivery. Default: `"ndjson"`.
  - `destination.headers` (object): Extra headers, for example an Authorization header. Write-only: only their names are shown.
- `projects` (array of string): The projects it carries, by slug or id. Empty or left out: every project, now and later.
- `sources` (array of "runtime" | "build" | "request"): What it carries: `runtime`, `build`, `request`. Default: all three.
- `environments` (array of "production" | "preview"): `production`, `preview`. Default: both.

Answer (status 201):

- `id` (string, required)
- `name` (string, required)
- `enabled` (boolean, required)
- `kind` (string, required): One of the known values (https, datadog, axiom, betterstack, syslog). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `destination` (object, required)
  - `destination.url` (string or null, required): An HTTPS drain's address with the path and query hidden (it may carry a token).
  - `destination.format` (string or null, required)
  - `destination.headerNames` (array of string, required): The names of an HTTPS drain's extra headers; the values are never shown.
  - `destination.site` (string or null, required)
  - `destination.dataset` (string or null, required)
  - `destination.host` (string or null, required)
  - `destination.port` (integer or null, required)
- `projects` (array of object, required): Empty: every project.
  - `projects[].id` (string, required)
  - `projects[].slug` (string, required)
  - `projects[].name` (string, required)
- `sources` (array of string, required)
- `environments` (array of string, required)
- `status` (object, required)
  - `status.lastSuccessAt` (string (date-time) or null, required): When, in UTC with milliseconds, a delivery last got an answer that says it was received.
  - `status.lastAttemptAt` (string (date-time) or null, required)
  - `status.lastError` (string or null, required): Why the last delivery failed, without the address or any key; null after a success.
  - `status.sentLines` (integer, required): Lines delivered since the drain was made.
  - `status.droppedLines` (integer, required): Lines thrown away, oldest first, because the receiver was too slow or down and the buffer was full.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `signingSecret` (string or null, required): An HTTPS drain's signing secret: every delivery carries `X-Basecamp-Signature: sha256=<hex HMAC-SHA256 of the body>`. Shown only here; null for the other kinds.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/drains" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"<name>","destination":{"kind":"https","url":"<url>"}}'
````

CLI: `camp drains add`. MCP: `add_log_drain`.

#### `PATCH /v1/drains/{drain}`

Change a drain's name, destination, projects, sources or environments, or switch it off or on. Fields left out are kept; a new destination replaces the old one with its keys. Needs the owner or a project admin; an admin works only with drains set for projects they administer.

Operation id: `drainsUpdate`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `drain` (string, required): The drain's id (`drn_...`) or name.

Body (JSON):

- `name` (string)
- `destination` (object): Replaces the whole destination, keys included (they are never shown, so they cannot be kept in part).
  - `destination.kind` ("https", required)
  - `destination.url` (string (uri), required)
  - `destination.format` ("ndjson" | "json"): `ndjson`: one JSON line per log line. `json`: one JSON array per delivery. Default: `"ndjson"`.
  - `destination.headers` (object): Extra headers, for example an Authorization header. Write-only: only their names are shown.
- `projects` (array of string): Replaces the list. An empty list means every project.
- `sources` (array of "runtime" | "build" | "request"): What it carries: `runtime`, `build`, `request`. Default: all three.
- `environments` (array of "production" | "preview"): `production`, `preview`. Default: both.
- `enabled` (boolean): Switch it off to stop delivery and keep the settings.

Answer (status 200):

- `id` (string, required)
- `name` (string, required)
- `enabled` (boolean, required)
- `kind` (string, required): One of the known values (https, datadog, axiom, betterstack, syslog). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `destination` (object, required)
  - `destination.url` (string or null, required): An HTTPS drain's address with the path and query hidden (it may carry a token).
  - `destination.format` (string or null, required)
  - `destination.headerNames` (array of string, required): The names of an HTTPS drain's extra headers; the values are never shown.
  - `destination.site` (string or null, required)
  - `destination.dataset` (string or null, required)
  - `destination.host` (string or null, required)
  - `destination.port` (integer or null, required)
- `projects` (array of object, required): Empty: every project.
  - `projects[].id` (string, required)
  - `projects[].slug` (string, required)
  - `projects[].name` (string, required)
- `sources` (array of string, required)
- `environments` (array of string, required)
- `status` (object, required)
  - `status.lastSuccessAt` (string (date-time) or null, required): When, in UTC with milliseconds, a delivery last got an answer that says it was received.
  - `status.lastAttemptAt` (string (date-time) or null, required)
  - `status.lastError` (string or null, required): Why the last delivery failed, without the address or any key; null after a success.
  - `status.sentLines` (integer, required): Lines delivered since the drain was made.
  - `status.droppedLines` (integer, required): Lines thrown away, oldest first, because the receiver was too slow or down and the buffer was full.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X PATCH "$SERVER_URL/v1/drains/<drain>" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: `camp drains update`. MCP: `update_log_drain`.

#### `DELETE /v1/drains/{drain}`

Delete a drain; lines still waiting in its buffer are lost. Needs the owner or a project admin; an admin works only with drains set for projects they administer.

Operation id: `drainsDelete`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `drain` (string, required): The drain's id (`drn_...`) or name.

Answer (status 200):

- `id` (string, required)
- `deleted` (true, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/drains/<drain>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp drains rm`. MCP: `remove_log_drain`.

#### `POST /v1/drains/{drain}/test`

Send one sample line to the drain now and say whether it arrived. Needs the owner or a project admin; an admin works only with drains set for projects they administer.

Operation id: `drainsTest`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `drain` (string, required): The drain's id (`drn_...`) or name.

Answer (status 200):

- `ok` (boolean, required)
- `error` (string or null, required): Why the sample line did not arrive (never the address or a key); null when it did.
- `note` (string or null): Set for a Datadog, Axiom or Better Stack drain: that preset's format has not been verified against a live account, so a test line that was accepted is not yet proof the service shows it. Null otherwise.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/drains/<drain>/test" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp drains test`. MCP: `test_log_drain`.

## DNS

#### `GET /v1/dns/connections`

List the account's DNS connections: each one's provider and the zones it reached when it was last checked. Tokens are never shown. Needs the owner and, for a token, the `domains` scope.

Operation id: `dnsConnectionsList`.

Access: A session, or a token with the `domains` scope. Role: owner only.

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].name` (string, required)
  - `items[].provider` (string, required): One of the known values (digitalocean, porkbun, cloudflare). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `items[].zones` (array of object, required): The zones the token reached when the connection was made, tested or its token replaced.
    - `items[].zones[].name` (string, required): The zone's name, for example `example.com`.
    - `items[].zones[].writable` (boolean, required): False when Basecamp can see the zone but the provider will not let this token change it (Porkbun: API access is off for the domain).
    - `items[].zones[].note` (string or null, required): Why it is not writable and what to do, or that another provider answers for it; null otherwise.
    - `items[].zones[].servedElsewhere` (string or null, required): The nameservers that answer for the zone when they are not this provider's (a domain registered at Porkbun whose DNS is at Cloudflare, or a zone added before its nameservers moved): a change made here is not seen, and the zone does not count against another connection that does answer for it. Null when the provider answers, or when it could not be told. Default: `null`.
  - `items[].zonesCheckedAt` (string (date-time) or null, required)
  - `items[].lastError` (string or null, required): Why the last check failed (the provider's reason, never the token); null after a success.
  - `items[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/dns/connections" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp dns connections`, `camp dns update`. MCP: `list_dns_connections`.

#### `POST /v1/dns/connections`

Connect a DigitalOcean, Porkbun or Cloudflare account so its zones can be managed from here. The token is checked against the provider first (a refused token is answered with the provider's reason) and stored encrypted, never shown again. A zone that another connection already reaches is refused. Basecamp only calls the provider's API; it never answers DNS. Needs the owner and, for a token, the `domains` scope.

Operation id: `dnsConnectionsCreate`.

Access: A session, or a token with the `domains` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Body (JSON):

- `name` (string, required): A name for the connection, unique in the account.
- `credentials` (object, required)
  - `credentials.provider` ("digitalocean", required)
  - `credentials.token` (string, required): A DigitalOcean personal access token with read and write scope on domains. Write-only: it is stored encrypted and never shown again.

Answer (status 201):

- `id` (string, required)
- `name` (string, required)
- `provider` (string, required): One of the known values (digitalocean, porkbun, cloudflare). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `zones` (array of object, required): The zones the token reached when the connection was made, tested or its token replaced.
  - `zones[].name` (string, required): The zone's name, for example `example.com`.
  - `zones[].writable` (boolean, required): False when Basecamp can see the zone but the provider will not let this token change it (Porkbun: API access is off for the domain).
  - `zones[].note` (string or null, required): Why it is not writable and what to do, or that another provider answers for it; null otherwise.
  - `zones[].servedElsewhere` (string or null, required): The nameservers that answer for the zone when they are not this provider's (a domain registered at Porkbun whose DNS is at Cloudflare, or a zone added before its nameservers moved): a change made here is not seen, and the zone does not count against another connection that does answer for it. Null when the provider answers, or when it could not be told. Default: `null`.
- `zonesCheckedAt` (string (date-time) or null, required)
- `lastError` (string or null, required): Why the last check failed (the provider's reason, never the token); null after a success.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/dns/connections" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"<name>","credentials":{"provider":"digitalocean","token":"<token>"}}'
````

CLI: `camp dns connect`. MCP: `connect_dns_provider`.

#### `PATCH /v1/dns/connections/{connection}`

Rename a connection, or replace its token (the new one is checked first, and must be for the same provider). Needs the owner and, for a token, the `domains` scope.

Operation id: `dnsConnectionsUpdate`.

Access: A session, or a token with the `domains` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `connection` (string, required): The connection's id (`dns_...`) or name.

Body (JSON):

- `name` (string)
- `credentials` (object): Replaces the token. It must be for the same provider.
  - `credentials.provider` ("digitalocean", required)
  - `credentials.token` (string, required): A DigitalOcean personal access token with read and write scope on domains. Write-only: it is stored encrypted and never shown again.

Answer (status 200):

- `id` (string, required)
- `name` (string, required)
- `provider` (string, required): One of the known values (digitalocean, porkbun, cloudflare). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `zones` (array of object, required): The zones the token reached when the connection was made, tested or its token replaced.
  - `zones[].name` (string, required): The zone's name, for example `example.com`.
  - `zones[].writable` (boolean, required): False when Basecamp can see the zone but the provider will not let this token change it (Porkbun: API access is off for the domain).
  - `zones[].note` (string or null, required): Why it is not writable and what to do, or that another provider answers for it; null otherwise.
  - `zones[].servedElsewhere` (string or null, required): The nameservers that answer for the zone when they are not this provider's (a domain registered at Porkbun whose DNS is at Cloudflare, or a zone added before its nameservers moved): a change made here is not seen, and the zone does not count against another connection that does answer for it. Null when the provider answers, or when it could not be told. Default: `null`.
- `zonesCheckedAt` (string (date-time) or null, required)
- `lastError` (string or null, required): Why the last check failed (the provider's reason, never the token); null after a success.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X PATCH "$SERVER_URL/v1/dns/connections/<connection>" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: `camp dns update`. MCP: `update_dns_connection`.

#### `DELETE /v1/dns/connections/{connection}`

Disconnect: forget the token. Every record stays at the provider; Basecamp changes nothing there. Needs the owner and, for a token, the `domains` scope.

Operation id: `dnsConnectionsDelete`.

Access: A session, or a token with the `domains` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `connection` (string, required): The connection's id (`dns_...`) or name.

Answer (status 200):

- `id` (string, required)
- `deleted` (true, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/dns/connections/<connection>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp dns disconnect`. MCP: `disconnect_dns_provider`.

#### `POST /v1/dns/connections/{connection}/test`

Check the token against the provider now and list its zones. A refusal is answered with ok false and the provider's reason. Needs the owner and, for a token, the `domains` scope.

Operation id: `dnsConnectionsTest`.

Access: A session, or a token with the `domains` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `connection` (string, required): The connection's id (`dns_...`) or name.

Answer (status 200):

- `ok` (boolean, required)
- `error` (string or null, required): Why the token was refused or the zones could not be listed, in the provider's words (never the token); null when it worked.
- `zones` (array of object, required)
  - `zones[].name` (string, required): The zone's name, for example `example.com`.
  - `zones[].writable` (boolean, required): False when Basecamp can see the zone but the provider will not let this token change it (Porkbun: API access is off for the domain).
  - `zones[].note` (string or null, required): Why it is not writable and what to do, or that another provider answers for it; null otherwise.
  - `zones[].servedElsewhere` (string or null, required): The nameservers that answer for the zone when they are not this provider's (a domain registered at Porkbun whose DNS is at Cloudflare, or a zone added before its nameservers moved): a change made here is not seen, and the zone does not count against another connection that does answer for it. Null when the provider answers, or when it could not be told. Default: `null`.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/dns/connections/<connection>/test" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp dns test`. MCP: `test_dns_connection`.

#### `GET /v1/dns/zones`

List the zones of every connection, as each reached them when it was last checked (connect, test, replace the token, or `refresh`). With `refresh=true` each provider is asked now. A connection whose last check failed, or that cannot be asked, is named in `problems` and its zones are not listed. Needs the owner and, for a token, the `domains` scope.

Operation id: `dnsZonesList`.

Access: A session, or a token with the `domains` scope. Role: owner only.

Query:

- `refresh` (boolean): Ask every provider now and keep what it says (default false: the zones each connection reached when it was last checked).

Answer (status 200):

- `items` (array of object, required): Every zone of every connection, by name.
  - `items[].name` (string, required)
  - `items[].provider` (string, required): One of the known values (digitalocean, porkbun, cloudflare). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `items[].connection` (object, required)
    - `items[].connection.id` (string, required)
    - `items[].connection.name` (string, required)
  - `items[].writable` (boolean, required)
  - `items[].note` (string or null, required)
  - `items[].servedElsewhere` (string or null, required): The nameservers that answer for the zone when they are not this provider's (a domain registered at Porkbun whose DNS is at Cloudflare, or a zone added before its nameservers moved): a change made here is not seen, and the zone does not count against another connection that does answer for it. Null when the provider answers, or when it could not be told. Default: `null`.
- `problems` (array of object, required): Connections whose last check failed or that could not be asked (a revoked token, the provider down): their zones are missing from `items`.
  - `problems[].connection` (string, required)
  - `problems[].error` (string, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/dns/zones" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp dns zones`. MCP: `list_dns_zones`.

#### `GET /v1/dns/zones/{zone}/records`

List a zone's records, read from the provider now: name, type, value, TTL, priority and the app domain that uses the name. The apex NS, SOA and types other than A, AAAA, CNAME, MX, TXT, CAA, SRV, NS and ALIAS (Porkbun's) are shown and cannot be changed. Needs the owner and, for a token, the `domains` scope.

Operation id: `dnsRecordsList`.

Access: A session, or a token with the `domains` scope. Role: owner only.

Path parameters:

- `zone` (string, required): The zone's name, for example `example.com`, from the zone list.

Answer (status 200):

- `zone` (object, required)
  - `zone.name` (string, required)
  - `zone.provider` (string, required): One of the known values (digitalocean, porkbun, cloudflare). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `zone.connection` (object, required)
    - `zone.connection.id` (string, required)
    - `zone.connection.name` (string, required)
  - `zone.writable` (boolean, required)
  - `zone.note` (string or null, required)
  - `zone.servedElsewhere` (string or null, required): The nameservers that answer for the zone when they are not this provider's (a domain registered at Porkbun whose DNS is at Cloudflare, or a zone added before its nameservers moved): a change made here is not seen, and the zone does not count against another connection that does answer for it. Null when the provider answers, or when it could not be told. Default: `null`.
- `items` (array of object, required): The apex first, then by name and type.
  - `items[].id` (string, required): The provider's own id for the record.
  - `items[].name` (string, required): Relative to the zone: `@` for the apex.
  - `items[].type` (string, required): Any type the zone holds; only those in `dnsRecordTypes` are editable.
  - `items[].value` (string, required)
  - `items[].ttl` (integer or null, required): Seconds; null when the provider chooses.
  - `items[].priority` (integer or null, required)
  - `items[].proxied` (boolean or null, required): Cloudflare only: its proxy answers for the name. Shown, never set from here.
  - `items[].editable` (boolean, required)
  - `items[].readOnlyReason` (string or null, required): Why it cannot be changed from here; null when it can.
  - `items[].usedBy` (object or null, required): The app domain Basecamp serves on this name, if there is one.
    - `items[].usedBy.hostname` (string, required)
    - `items[].usedBy.project` (object, required)
    - `items[].usedBy.app` (object, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/dns/zones/<zone>/records" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp dns records`. MCP: `list_dns_records`.

#### `POST /v1/dns/zones/{zone}/records`

Add a record to a zone. Checked here first (an IP for A and AAAA, a hostname for CNAME, MX, NS and ALIAS, no CNAME beside another record of its name, no A, AAAA, CNAME or second ALIAS beside an ALIAS, ALIAS at Porkbun only, the provider's lowest TTL), then applied at the provider at once. When other nameservers answer for the zone, `notSeen` says the change is not seen yet and offers switching the nameservers to this provider. Needs the owner and, for a token, the `domains` scope.

Operation id: `dnsRecordsAdd`.

Access: A session, or a token with the `domains` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `zone` (string, required): The zone's name, for example `example.com`, from the zone list.

Body (JSON):

- `name` (string, required): The name relative to the zone: `@` for the apex, `www`, `_sip._tcp`, `*`. Never the full name, never a trailing dot.
- `type` ("A" | "AAAA" | "CNAME" | "MX" | "TXT" | "CAA" | "SRV" | "NS", required): One of A, AAAA, CNAME, MX, TXT, CAA, SRV, NS, ALIAS (ALIAS at Porkbun only). The apex's NS records, SOA and any other type cannot be changed from here.
- `value` (string, required): The record's value: an IP address for A and AAAA; a hostname without a trailing dot for CNAME, NS, ALIAS and the mail host of an MX; the text for TXT (no quotes); `weight port target` for SRV; `flags tag "value"` for CAA.
- `ttl` (integer or null): Seconds. Null or omitted lets the provider choose. The providers' lowest: DigitalOcean 30, Porkbun 600, Cloudflare 60.
- `priority` (integer or null): MX and SRV only (MX defaults to 10, SRV to 0); null for the other types.

Answer (status 201):

- `id` (string, required): The provider's own id for the record.
- `name` (string, required): Relative to the zone: `@` for the apex.
- `type` (string, required): Any type the zone holds; only those in `dnsRecordTypes` are editable.
- `value` (string, required)
- `ttl` (integer or null, required): Seconds; null when the provider chooses.
- `priority` (integer or null, required)
- `proxied` (boolean or null, required): Cloudflare only: its proxy answers for the name. Shown, never set from here.
- `editable` (boolean, required)
- `readOnlyReason` (string or null, required): Why it cannot be changed from here; null when it can.
- `usedBy` (object or null, required): The app domain Basecamp serves on this name, if there is one.
  - `usedBy.hostname` (string, required)
  - `usedBy.project` (object, required)
    - `usedBy.project.slug` (string, required)
    - `usedBy.project.name` (string, required)
  - `usedBy.app` (object, required)
    - `usedBy.app.slug` (string, required)
    - `usedBy.app.name` (string, required)
- `notSeen` (object or null, required): Set when the zone is answered by other nameservers, so the change is not seen yet: ask the person whether to switch the nameservers or keep them. Null when the provider answers (and when an older server did not send it). Default: `null`.
  - `notSeen.answeredBy` (string, required): The nameservers that answer for the zone now.
  - `notSeen.connection` (object, required): The connection the change was written to: pointing the domain's nameservers at its provider makes the change seen.
    - `notSeen.connection.id` (string, required)
    - `notSeen.connection.name` (string, required)
  - `notSeen.provider` (string, required): One of the known values (digitalocean, porkbun, cloudflare). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `notSeen.canSwitch` (boolean, required): True when a connected registrar lists the domain, so its nameservers can be switched from here (set them with `to` this connection).
  - `notSeen.message` (string, required): What to tell the person: the change is not seen, and the choice of switching the nameservers to this provider or keeping them.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/dns/zones/<zone>/records" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"<name>","type":"A","value":"<value>"}'
````

CLI: `camp dns add`. MCP: `add_dns_record`.

#### `PATCH /v1/dns/zones/{zone}/records/{record}`

Change a record; fields left out keep their value. Checked here first (an IP for A and AAAA, a hostname for CNAME, MX, NS and ALIAS, no CNAME beside another record of its name, no A, AAAA, CNAME or second ALIAS beside an ALIAS, ALIAS at Porkbun only, the provider's lowest TTL), then applied at the provider at once. When other nameservers answer for the zone, `notSeen` says the change is not seen yet and offers switching the nameservers to this provider. Needs the owner and, for a token, the `domains` scope.

Operation id: `dnsRecordsUpdate`.

Access: A session, or a token with the `domains` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `zone` (string, required): The zone's name, for example `example.com`, from the zone list.
- `record` (string, required): The record's id, from the record list.

Body (JSON):

- `name` (string): The name relative to the zone: `@` for the apex, `www`, `_sip._tcp`, `*`. Never the full name, never a trailing dot.
- `type` ("A" | "AAAA" | "CNAME" | "MX" | "TXT" | "CAA" | "SRV" | "NS"): One of A, AAAA, CNAME, MX, TXT, CAA, SRV, NS, ALIAS (ALIAS at Porkbun only). The apex's NS records, SOA and any other type cannot be changed from here.
- `value` (string): The record's value: an IP address for A and AAAA; a hostname without a trailing dot for CNAME, NS, ALIAS and the mail host of an MX; the text for TXT (no quotes); `weight port target` for SRV; `flags tag "value"` for CAA.
- `ttl` (integer or null): Seconds. Null or omitted lets the provider choose. The providers' lowest: DigitalOcean 30, Porkbun 600, Cloudflare 60.
- `priority` (integer or null): MX and SRV only (MX defaults to 10, SRV to 0); null for the other types.

Answer (status 200):

- `id` (string, required): The provider's own id for the record.
- `name` (string, required): Relative to the zone: `@` for the apex.
- `type` (string, required): Any type the zone holds; only those in `dnsRecordTypes` are editable.
- `value` (string, required)
- `ttl` (integer or null, required): Seconds; null when the provider chooses.
- `priority` (integer or null, required)
- `proxied` (boolean or null, required): Cloudflare only: its proxy answers for the name. Shown, never set from here.
- `editable` (boolean, required)
- `readOnlyReason` (string or null, required): Why it cannot be changed from here; null when it can.
- `usedBy` (object or null, required): The app domain Basecamp serves on this name, if there is one.
  - `usedBy.hostname` (string, required)
  - `usedBy.project` (object, required)
    - `usedBy.project.slug` (string, required)
    - `usedBy.project.name` (string, required)
  - `usedBy.app` (object, required)
    - `usedBy.app.slug` (string, required)
    - `usedBy.app.name` (string, required)
- `notSeen` (object or null, required): Set when the zone is answered by other nameservers, so the change is not seen yet: ask the person whether to switch the nameservers or keep them. Null when the provider answers (and when an older server did not send it). Default: `null`.
  - `notSeen.answeredBy` (string, required): The nameservers that answer for the zone now.
  - `notSeen.connection` (object, required): The connection the change was written to: pointing the domain's nameservers at its provider makes the change seen.
    - `notSeen.connection.id` (string, required)
    - `notSeen.connection.name` (string, required)
  - `notSeen.provider` (string, required): One of the known values (digitalocean, porkbun, cloudflare). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `notSeen.canSwitch` (boolean, required): True when a connected registrar lists the domain, so its nameservers can be switched from here (set them with `to` this connection).
  - `notSeen.message` (string, required): What to tell the person: the change is not seen, and the choice of switching the nameservers to this provider or keeping them.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X PATCH "$SERVER_URL/v1/dns/zones/<zone>/records/<record>" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: `camp dns change`. MCP: `update_dns_record`.

#### `DELETE /v1/dns/zones/{zone}/records/{record}`

Delete a record at the provider. The plan names the app domain that uses the name, if one does. Needs the owner and, for a token, the `domains` scope.

Operation id: `dnsRecordsRemove`.

Access: A session, or a token with the `domains` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `zone` (string, required): The zone's name, for example `example.com`, from the zone list.
- `record` (string, required): The record's id, from the record list.

Answer (status 200):

- `id` (string, required)
- `deleted` (true, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/dns/zones/<zone>/records/<record>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp dns remove`. MCP: `delete_dns_record`.

#### `POST /v1/dns/zones/{zone}/import`

Import a BIND zone file into a managed zone, for moving a zone off a host Basecamp cannot reach. Each record is added, changed (one A, AAAA, CNAME or ALIAS value for another at the same name) or left alone when the zone already has it; the apex SOA and NS and unsupported types are skipped and listed. An ALIAS is imported into a Porkbun zone; elsewhere, or when it clashes with the zone, it is skipped with the reason and never refuses the import. Every record is checked first as a record added by hand is, against the zone as it will be after the import, and a bad line is refused with its line number before anything is sent. TTLs below the provider's lowest are raised to it. With `dryRun` the plan is returned and nothing changes. Applied record by record: a provider failure on one is reported and the rest go on. When other nameservers answer for the zone, `notSeen` says the change is not seen yet and offers switching the nameservers to this provider. Needs the owner and, for a token, the `domains` scope.

Operation id: `dnsZoneImport`.

Access: A session, or a token with the `domains` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `zone` (string, required): The zone's name, for example `example.com`, from the zone list.

Body (JSON):

- `zoneFile` (string, required): The text of a BIND zone file, as Vercel, Cloudflare and most hosts export it: `$ORIGIN`, `$TTL`, relative or absolute names, `@`, a blank name for the same as above, comments, parentheses across lines, quoted TXT strings. A, AAAA, CNAME, MX, TXT, CAA, SRV and NS below the apex are imported, and ALIAS into a Porkbun zone; the apex SOA and NS and other types are skipped and listed, and so is an ALIAS another provider cannot hold or that clashes with the zone. One bad line refuses the whole import, and so does a file of more than 1000 records (import it in parts).

Answer (status 200):

- `zone` (string, required)
- `added` (integer, required)
- `changed` (integer, required)
- `left` (integer, required): Records the zone already had, the same.
- `failed` (integer, required)
- `results` (array of object, required)
  - `results[].line` (integer, required): The line of the zone file; in a copy, the record's place in the source zone's list.
  - `results[].action` ("add" | "change" | "leave", required)
  - `results[].name` (string, required)
  - `results[].type` (string, required)
  - `results[].value` (string, required)
  - `results[].ok` (boolean, required)
  - `results[].error` (string or null, required): The provider's reason when this record failed; null otherwise. A failure does not stop the others.
  - `results[].note` (string or null, required): What was adjusted, for example a TTL raised to the provider's lowest.
- `skipped` (array of object, required): Lines (in a copy, records) that were not imported, with why.
  - `skipped[].line` (integer, required)
  - `skipped[].text` (string, required)
  - `skipped[].why` (string, required)
- `notSeen` (object or null, required): Set when the zone is answered by other nameservers, so the change is not seen yet: ask the person whether to switch the nameservers or keep them. Null when the provider answers (and when an older server did not send it). Default: `null`.
  - `notSeen.answeredBy` (string, required): The nameservers that answer for the zone now.
  - `notSeen.connection` (object, required): The connection the change was written to: pointing the domain's nameservers at its provider makes the change seen.
    - `notSeen.connection.id` (string, required)
    - `notSeen.connection.name` (string, required)
  - `notSeen.provider` (string, required): One of the known values (digitalocean, porkbun, cloudflare). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `notSeen.canSwitch` (boolean, required): True when a connected registrar lists the domain, so its nameservers can be switched from here (set them with `to` this connection).
  - `notSeen.message` (string, required): What to tell the person: the change is not seen, and the choice of switching the nameservers to this provider or keeping them.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/dns/zones/<zone>/import" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"zoneFile":"<zoneFile>"}'
````

CLI: `camp dns import`. MCP: `import_dns_zone`.

#### `GET /v1/dns/zones/{zone}/export`

Export a zone as a BIND zone file, read from the provider now: every record it lists, the apex NS, SOA and types Basecamp does not edit included, with names relative to the zone and hostnames ending in a dot. Importing the file into another zone (`dnsZoneImport`) brings back its editable records. Needs the owner and, for a token, the `domains` scope.

Operation id: `dnsZoneExport`.

Access: A session, or a token with the `domains` scope. Role: owner only.

Path parameters:

- `zone` (string, required): The zone's name, for example `example.com`, from the zone list.

Answer (status 200):

- `zone` (string, required)
- `provider` (string, required): One of the known values (digitalocean, porkbun, cloudflare). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `connection` (object, required)
  - `connection.id` (string, required)
  - `connection.name` (string, required)
- `exportedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `records` (integer, required): How many records the file holds: every record the provider lists, read-only ones included.
- `zoneFile` (string, required): The BIND zone file: `$ORIGIN` and `$TTL`, then one line per record with its name relative to the zone (`@` for the apex), TTL, `IN`, type and value. Hostnames end in a dot; TXT is quoted in strings of at most 255 bytes. A record whose TTL the provider chooses takes the `$TTL`.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/dns/zones/<zone>/export" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp dns export`. MCP: `export_dns_zone`.

#### `POST /v1/dns/connections/{connection}/zones`

Make an empty zone at a connection's provider, ready for its records before the domain's nameservers point there. DigitalOcean only: a Porkbun zone is a domain registered at Porkbun, and Cloudflare zones are not made from here yet. With `dryRun` nothing is made. Needs the owner and, for a token, the `domains` scope.

Operation id: `dnsZonesCreate`.

Access: A session, or a token with the `domains` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `connection` (string, required): The connection's id (`dns_...`) or name.

Body (JSON):

- `name` (string, required): The zone's name, for example `example.com`.

Answer (status 201):

- `name` (string, required)
- `provider` (string, required): One of the known values (digitalocean, porkbun, cloudflare). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `connection` (object, required)
  - `connection.id` (string, required)
  - `connection.name` (string, required)
- `writable` (boolean, required)
- `note` (string or null, required)
- `servedElsewhere` (string or null, required): The nameservers that answer for the zone when they are not this provider's (a domain registered at Porkbun whose DNS is at Cloudflare, or a zone added before its nameservers moved): a change made here is not seen, and the zone does not count against another connection that does answer for it. Null when the provider answers, or when it could not be told. Default: `null`.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/dns/connections/<connection>/zones" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"<name>"}'
````

CLI: `camp dns zones create`. MCP: `create_dns_zone`.

#### `POST /v1/dns/zones/{zone}/copy`

Copy a zone's records from one connection to another, making the zone at `to` first when its provider has none (DigitalOcean only; `created` says so). Records are planned and applied as a zone-file import is: added, changed or left alone, never deleted. The apex NS and SOA are skipped, and so is any record the target cannot hold, with the reason. An ALIAS is copied as it is into a Porkbun zone; for another target it (or Cloudflare's CNAME at the apex) is resolved now to the A and AAAA records it answers with and listed in `converted`: those do not follow later changes to the target's addresses. With `dryRun` the plan is returned and nothing changes. Needs the owner and, for a token, the `domains` scope.

Operation id: `dnsZoneCopy`.

Access: A session, or a token with the `domains` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `zone` (string, required): The zone's name, for example `example.com`, from the zone list.

Body (JSON):

- `to` (string, required): The connection to copy into, by id or name. When its provider has no such zone it is made first (DigitalOcean only).
- `from` (string): The connection to copy from, by id or name. Left out: the one whose provider answers for the zone now, else the one that lists it.

Answer (status 200):

- `zone` (string, required)
- `added` (integer, required)
- `changed` (integer, required)
- `left` (integer, required): Records the zone already had, the same.
- `failed` (integer, required)
- `results` (array of object, required)
  - `results[].line` (integer, required): The line of the zone file; in a copy, the record's place in the source zone's list.
  - `results[].action` ("add" | "change" | "leave", required)
  - `results[].name` (string, required)
  - `results[].type` (string, required)
  - `results[].value` (string, required)
  - `results[].ok` (boolean, required)
  - `results[].error` (string or null, required): The provider's reason when this record failed; null otherwise. A failure does not stop the others.
  - `results[].note` (string or null, required): What was adjusted, for example a TTL raised to the provider's lowest.
- `skipped` (array of object, required): Lines (in a copy, records) that were not imported, with why.
  - `skipped[].line` (integer, required)
  - `skipped[].text` (string, required)
  - `skipped[].why` (string, required)
- `notSeen` (object or null, required): Set when the zone is answered by other nameservers, so the change is not seen yet: ask the person whether to switch the nameservers or keep them. Null when the provider answers (and when an older server did not send it). Default: `null`.
  - `notSeen.answeredBy` (string, required): The nameservers that answer for the zone now.
  - `notSeen.connection` (object, required): The connection the change was written to: pointing the domain's nameservers at its provider makes the change seen.
    - `notSeen.connection.id` (string, required)
    - `notSeen.connection.name` (string, required)
  - `notSeen.provider` (string, required): One of the known values (digitalocean, porkbun, cloudflare). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `notSeen.canSwitch` (boolean, required): True when a connected registrar lists the domain, so its nameservers can be switched from here (set them with `to` this connection).
  - `notSeen.message` (string, required): What to tell the person: the change is not seen, and the choice of switching the nameservers to this provider or keeping them.
- `from` (object, required)
  - `from.connection` (object, required)
    - `from.connection.id` (string, required)
    - `from.connection.name` (string, required)
  - `from.provider` (string, required): One of the known values (digitalocean, porkbun, cloudflare). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `to` (object, required)
  - `to.connection` (object, required)
    - `to.connection.id` (string, required)
    - `to.connection.name` (string, required)
  - `to.provider` (string, required): One of the known values (digitalocean, porkbun, cloudflare). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `created` (boolean, required): True when the zone was made at `to` before the records were copied.
- `converted` (array of object, required): Records the target cannot hold as they are (an ALIAS anywhere but Porkbun), turned into the A and AAAA records they answered with. They do not follow later changes to the target's addresses.
  - `converted[].name` (string, required)
  - `converted[].type` (string, required): ALIAS, or a CNAME at the apex (Cloudflare flattens it).
  - `converted[].value` (string, required): The name it pointed to.
  - `converted[].records` (array of string, required): What it became at `to`, `TYPE value`: the target's addresses when it was copied.
  - `converted[].note` (string, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/dns/zones/<zone>/copy" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"to":"<to>"}'
````

CLI: `camp dns copy`, `camp dns move`. MCP: `copy_dns_zone`.

#### `GET /v1/dns/zones/{zone}/nameservers`

Where a domain's DNS is answered from: the nameservers set at its registrar (a connected Porkbun that lists the domain) and whether DNSSEC is on there, the nameservers answering publicly now, and each connection's nameservers for the zone and whether it holds the zone. Asks the registrar and the providers now. Needs the owner and, for a token, the `domains` scope.

Operation id: `dnsNameserversGet`.

Access: A session, or a token with the `domains` scope. Role: owner only.

Path parameters:

- `zone` (string, required): The zone's name, for example `example.com`, from the zone list.

Answer (status 200):

- `zone` (string, required)
- `registrar` (object or null, required): The connected registrar that lists the domain (a Porkbun connection). Null when none does: the nameservers are then set wherever the domain is registered.
  - `registrar.connection` (object, required)
    - `registrar.connection.id` (string, required)
    - `registrar.connection.name` (string, required)
  - `registrar.provider` (string, required): One of the known values (digitalocean, porkbun, cloudflare). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `registrar.nameservers` (array of string or null, required): The nameservers the registry has for the domain, set at the registrar; null when it could not be asked (see `error`).
  - `registrar.dnssec` (boolean or null, required): True when DNSSEC records (DS) are set at the registry: switching the nameservers would then break the domain until DNSSEC is turned off. Null when it could not be asked.
  - `registrar.error` (string or null, required): Why the registrar could not be asked (its reason, never a token); null otherwise.
- `answering` (array of string or null, required): The nameservers that answer for the domain publicly now; null when the lookup failed.
- `providers` (array of object, required): Each connection, in the order they were made.
  - `providers[].connection` (object, required)
    - `providers[].connection.id` (string, required)
    - `providers[].connection.name` (string, required)
  - `providers[].provider` (string, required): One of the known values (digitalocean, porkbun, cloudflare). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
  - `providers[].holdsZone` (boolean, required): The provider has the zone, so the nameservers can point at it once its records are right.
  - `providers[].nameservers` (array of string, required): The provider's nameservers for the zone: DigitalOcean's and Porkbun's are the same for every zone; Cloudflare's are the pair it gave the zone, and none when it does not hold it.
  - `providers[].answering` (boolean, required): These are the nameservers answering now.
  - `providers[].error` (string or null, required): Why the provider's nameservers could not be read; null otherwise.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/dns/zones/<zone>/nameservers" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp dns nameservers`, `camp dns move`. MCP: `get_dns_nameservers`.

#### `PATCH /v1/dns/zones/{zone}/nameservers`

Set a domain's nameservers at its registrar: `to` a connection, whose provider's nameservers are set, or `nameservers` to set by name. Refused when `to` does not hold the zone (copy it first), when DNSSEC records are set at the registry (turn DNSSEC off first, or the domain stops resolving), and when no connected registrar lists the domain. The plan lists the records the provider answering now has and the new one lacks. Resolvers follow within hours (up to two days). Needs the owner and, for a token, the `domains` scope.

Operation id: `dnsNameserversSet`.

Access: A session, or a token with the `domains` scope. Role: owner only.

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `zone` (string, required): The zone's name, for example `example.com`, from the zone list.

Body (JSON):

- `to` (string): The connection whose provider is to answer for the domain: its nameservers are set. It must hold the zone; copy the zone there first.
- `nameservers` (array of string): The nameservers to set instead, for a provider that is not connected.
- `force` (boolean): Switch even when the provider answering now has records the new one lacks (`dns_records_missing`), or when Basecamp cannot tell what the nameservers answering now serve (`dns_answering_unknown`). Only when the person has seen what would stop answering and said to go ahead.

Answer (status 200):

- `zone` (string, required)
- `registrar` (object, required)
  - `registrar.id` (string, required)
  - `registrar.name` (string, required)
- `before` (array of string, required): The nameservers the registry had.
- `nameservers` (array of string, required): The nameservers set.
- `changed` (boolean, required): False when the registry already had these, and nothing was sent.
- `to` (object or null, required): The connection whose nameservers these are; null when they are not a connected provider's.
  - `to.connection` (object, required)
    - `to.connection.id` (string, required)
    - `to.connection.name` (string, required)
  - `to.provider` (string, required): One of the known values (digitalocean, porkbun, cloudflare). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.
- `missing` (array of string, required): Records the provider answering now has and the new one lacks, `TYPE name value`: names that stop answering, or answer differently, once resolvers follow the change.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X PATCH "$SERVER_URL/v1/dns/zones/<zone>/nameservers" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: `camp dns nameservers`, `camp dns move`. MCP: `set_dns_nameservers`.

## Protection

#### `GET /v1/projects/{project}/protection`

A project's deployment protection: what it covers (`off`, `previews`, or `all` = previews and production, custom domains included), how a visitor gets in (`signin`: a member of the project signs in to Basecamp; `password`: one shared password), whether a password is saved (never shown) and whether this server can enforce it. A member may read.

Operation id: `protectionGet`.

Access: A session or any valid token. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.

Answer (status 200):

- `mode` (string, required): `off`: nothing is protected. `previews`: every preview address is. `all`: previews and production, custom domains included.
- `method` (string, required): `signin`: a Basecamp account that is a member of the project (the owner counts). `password`: one shared password.
- `passwordSet` (boolean, required): Whether a shared password is saved. Only the `password` method uses it; it is never shown.
- `available` (boolean, required): Whether this server can enforce protection. False when it was installed before the edge gate existed: upgrade it, then turn protection on. While false, a project's setting has no effect.
- `updatedAt` (string (date-time) or null, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/protection" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp protection show`. MCP: `get_protection`.

#### `PATCH /v1/projects/{project}/protection`

Change a project's deployment protection. Fields left out are kept. `mode` is `off`, `previews` or `all`; `method` is `signin` (members of the project) or `password` (the shared `password`, which `password` sets or replaces and which is stored hashed). The `password` method needs a password saved before protection is on. Changing the method or the password signs everyone out of the protected addresses. Turning protection on needs a server that can enforce it (`available` in the answer). Needs a project admin and the `deploy` scope.

Operation id: `protectionSet`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.

Body (JSON):

- `mode` ("off" | "previews" | "all")
- `method` ("signin" | "password")
- `password` (string): The shared password for the `password` method. Write-only; saving a new one signs out everyone who typed the old one.

Answer (status 200):

- `mode` (string, required): `off`: nothing is protected. `previews`: every preview address is. `all`: previews and production, custom domains included.
- `method` (string, required): `signin`: a Basecamp account that is a member of the project (the owner counts). `password`: one shared password.
- `passwordSet` (boolean, required): Whether a shared password is saved. Only the `password` method uses it; it is never shown.
- `available` (boolean, required): Whether this server can enforce protection. False when it was installed before the edge gate existed: upgrade it, then turn protection on. While false, a project's setting has no effect.
- `updatedAt` (string (date-time) or null, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X PATCH "$SERVER_URL/v1/projects/<project>/protection" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: `camp protection set`. MCP: `set_protection`.

## Firewall

#### `GET /v1/projects/{project}/firewall`

A project's firewall: its rules in the order they run, the IP block list, and whether attack challenge mode is on. Any member may read it; a token needs `deploy`.

Operation id: `firewallGet`.

Access: A session, or a token with the `deploy` scope. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.

Answer (status 200):

- `attackChallenge` (boolean, required): Attack challenge mode: every visitor without a valid pass answers a proof-of-work page first (a pass lasts an hour).
- `rules` (array of object, required)
  - `rules[].id` (string, required)
  - `rules[].name` (string, required)
  - `rules[].enabled` (boolean, required)
  - `rules[].position` (integer, required): 1 is first. Rules run in this order.
  - `rules[].action` (string, required): `deny` (403), `allow` (let through, and skip the rules after it and attack challenge mode), `challenge` (the proof-of-work page; a visitor who passed it goes on), `rate_limit` (count the request; past the limit, 429; under it, go on to the next rule).
  - `rules[].conditions` (array of object, required): All of them must hold. None: the rule matches every request.
    - `rules[].conditions[].field` ("ip" | "country" | "path" | "method" | "host" | "user_agent", required): `ip` (the visitor's address; an address or a range such as `203.0.113.0/24`), `country` (two-letter code, for example `NL`), `path` (without the query string), `method`, `host` (the address the visitor used), `user_agent`.
    - `rules[].conditions[].op` ("is" | "is_not" | "starts_with" | "ends_with" | "contains", required): `is` (any of the values), `is_not` (none of them), `starts_with`, `ends_with`, `contains` (any of the values). Which go with which field: ip, country and method take `is` and `is_not`; host adds `ends_with`; path takes all five; user_agent takes `is`, `is_not`, `starts_with` and `contains`. A path is compared as sent; the rest ignore case (a country or method as upper case).
    - `rules[].conditions[].values` (array of string, required)
  - `rules[].rateLimit` (object or null, required): Set for a `rate_limit` rule, null for the others.
    - `rules[].rateLimit.requests` (integer, required): How many requests one address may make in a window.
    - `rules[].rateLimit.windowSeconds` (integer, required): The window, in seconds. Past the limit a visitor gets 429 with `Retry-After`.
  - `rules[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `rules[].updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `blocked` (array of object, required)
  - `blocked[].id` (string, required)
  - `blocked[].value` (string, required): An IP address or a range in CIDR form.
  - `blocked[].note` (string, required)
  - `blocked[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `limits` (object, required)
  - `limits.rules` (integer, required)
  - `limits.blocks` (integer, required)
- `active` (boolean, required): Whether this server can enforce it now: false when the server has no edge gate (an install from before it).

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/firewall" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp firewall show`, `camp firewall rules`, `camp firewall rules move`. MCP: `get_firewall`.

#### `PATCH /v1/projects/{project}/firewall`

Switch attack challenge mode on or off: while it is on, every visitor to the project's addresses answers a proof-of-work page first (a pass lasts an hour), unless a rule lets them through. Refused with `gate_unavailable` when this server has no edge gate (an install from before it: run the upgrade). Needs the project admin role and a token with `deploy`.

Operation id: `firewallUpdate`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.

Body (JSON):

- `attackChallenge` (boolean)

Answer (status 200):

- `attackChallenge` (boolean, required): Attack challenge mode: every visitor without a valid pass answers a proof-of-work page first (a pass lasts an hour).
- `rules` (array of object, required)
  - `rules[].id` (string, required)
  - `rules[].name` (string, required)
  - `rules[].enabled` (boolean, required)
  - `rules[].position` (integer, required): 1 is first. Rules run in this order.
  - `rules[].action` (string, required): `deny` (403), `allow` (let through, and skip the rules after it and attack challenge mode), `challenge` (the proof-of-work page; a visitor who passed it goes on), `rate_limit` (count the request; past the limit, 429; under it, go on to the next rule).
  - `rules[].conditions` (array of object, required): All of them must hold. None: the rule matches every request.
    - `rules[].conditions[].field` ("ip" | "country" | "path" | "method" | "host" | "user_agent", required): `ip` (the visitor's address; an address or a range such as `203.0.113.0/24`), `country` (two-letter code, for example `NL`), `path` (without the query string), `method`, `host` (the address the visitor used), `user_agent`.
    - `rules[].conditions[].op` ("is" | "is_not" | "starts_with" | "ends_with" | "contains", required): `is` (any of the values), `is_not` (none of them), `starts_with`, `ends_with`, `contains` (any of the values). Which go with which field: ip, country and method take `is` and `is_not`; host adds `ends_with`; path takes all five; user_agent takes `is`, `is_not`, `starts_with` and `contains`. A path is compared as sent; the rest ignore case (a country or method as upper case).
    - `rules[].conditions[].values` (array of string, required)
  - `rules[].rateLimit` (object or null, required): Set for a `rate_limit` rule, null for the others.
    - `rules[].rateLimit.requests` (integer, required): How many requests one address may make in a window.
    - `rules[].rateLimit.windowSeconds` (integer, required): The window, in seconds. Past the limit a visitor gets 429 with `Retry-After`.
  - `rules[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `rules[].updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `blocked` (array of object, required)
  - `blocked[].id` (string, required)
  - `blocked[].value` (string, required): An IP address or a range in CIDR form.
  - `blocked[].note` (string, required)
  - `blocked[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `limits` (object, required)
  - `limits.rules` (integer, required)
  - `limits.blocks` (integer, required)
- `active` (boolean, required): Whether this server can enforce it now: false when the server has no edge gate (an install from before it).

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X PATCH "$SERVER_URL/v1/projects/<project>/firewall" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: `camp firewall attack`. MCP: `set_attack_challenge_mode`.

#### `POST /v1/projects/{project}/firewall/rules`

Add a rule. Rules run in order and the first whose conditions all hold decides: `deny` (403), `allow` (let through, skip the rest), `challenge` (proof-of-work page) or `rate_limit` (past `requests` per `windowSeconds` from one address, 429 with Retry-After; under the limit the next rule is tried). It goes last unless `position` says otherwise. At most 100 per project. Refused with `gate_unavailable` when this server has no edge gate (an install from before it: run the upgrade). Needs the project admin role and a token with `deploy`.

Operation id: `firewallRulesCreate`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.

Body (JSON):

- `name` (string, required)
- `action` ("deny" | "allow" | "challenge" | "rate_limit", required)
- `conditions` (array of object, required)
  - `conditions[].field` ("ip" | "country" | "path" | "method" | "host" | "user_agent", required): `ip` (the visitor's address; an address or a range such as `203.0.113.0/24`), `country` (two-letter code, for example `NL`), `path` (without the query string), `method`, `host` (the address the visitor used), `user_agent`.
  - `conditions[].op` ("is" | "is_not" | "starts_with" | "ends_with" | "contains", required): `is` (any of the values), `is_not` (none of them), `starts_with`, `ends_with`, `contains` (any of the values). Which go with which field: ip, country and method take `is` and `is_not`; host adds `ends_with`; path takes all five; user_agent takes `is`, `is_not`, `starts_with` and `contains`. A path is compared as sent; the rest ignore case (a country or method as upper case).
  - `conditions[].values` (array of string, required)
- `rateLimit` (object or null)
  - `rateLimit.requests` (integer, required): How many requests one address may make in a window.
  - `rateLimit.windowSeconds` (integer, required): The window, in seconds. Past the limit a visitor gets 429 with `Retry-After`.
- `enabled` (boolean)
- `position` (integer): Where to put it (1 is first). Default: last.

Answer (status 201):

- `id` (string, required)
- `name` (string, required)
- `enabled` (boolean, required)
- `position` (integer, required): 1 is first. Rules run in this order.
- `action` (string, required): `deny` (403), `allow` (let through, and skip the rules after it and attack challenge mode), `challenge` (the proof-of-work page; a visitor who passed it goes on), `rate_limit` (count the request; past the limit, 429; under it, go on to the next rule).
- `conditions` (array of object, required): All of them must hold. None: the rule matches every request.
  - `conditions[].field` ("ip" | "country" | "path" | "method" | "host" | "user_agent", required): `ip` (the visitor's address; an address or a range such as `203.0.113.0/24`), `country` (two-letter code, for example `NL`), `path` (without the query string), `method`, `host` (the address the visitor used), `user_agent`.
  - `conditions[].op` ("is" | "is_not" | "starts_with" | "ends_with" | "contains", required): `is` (any of the values), `is_not` (none of them), `starts_with`, `ends_with`, `contains` (any of the values). Which go with which field: ip, country and method take `is` and `is_not`; host adds `ends_with`; path takes all five; user_agent takes `is`, `is_not`, `starts_with` and `contains`. A path is compared as sent; the rest ignore case (a country or method as upper case).
  - `conditions[].values` (array of string, required)
- `rateLimit` (object or null, required): Set for a `rate_limit` rule, null for the others.
  - `rateLimit.requests` (integer, required): How many requests one address may make in a window.
  - `rateLimit.windowSeconds` (integer, required): The window, in seconds. Past the limit a visitor gets 429 with `Retry-After`.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/firewall/rules" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"<name>","action":"deny","conditions":[]}'
````

CLI: `camp firewall rules add`. MCP: `add_firewall_rule`.

#### `PATCH /v1/projects/{project}/firewall/rules/{rule}`

Change a rule's name, action, conditions or limit, or switch it off or on. Fields left out are kept; `conditions` replaces the list. Refused with `gate_unavailable` when this server has no edge gate (an install from before it: run the upgrade). Needs the project admin role and a token with `deploy`.

Operation id: `firewallRulesUpdate`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `rule` (string, required): The rule's id (`fwr_...`).

Body (JSON):

- `name` (string)
- `action` ("deny" | "allow" | "challenge" | "rate_limit")
- `conditions` (array of object)
  - `conditions[].field` ("ip" | "country" | "path" | "method" | "host" | "user_agent", required): `ip` (the visitor's address; an address or a range such as `203.0.113.0/24`), `country` (two-letter code, for example `NL`), `path` (without the query string), `method`, `host` (the address the visitor used), `user_agent`.
  - `conditions[].op` ("is" | "is_not" | "starts_with" | "ends_with" | "contains", required): `is` (any of the values), `is_not` (none of them), `starts_with`, `ends_with`, `contains` (any of the values). Which go with which field: ip, country and method take `is` and `is_not`; host adds `ends_with`; path takes all five; user_agent takes `is`, `is_not`, `starts_with` and `contains`. A path is compared as sent; the rest ignore case (a country or method as upper case).
  - `conditions[].values` (array of string, required)
- `rateLimit` (object or null)
  - `rateLimit.requests` (integer, required): How many requests one address may make in a window.
  - `rateLimit.windowSeconds` (integer, required): The window, in seconds. Past the limit a visitor gets 429 with `Retry-After`.
- `enabled` (boolean)

Answer (status 200):

- `id` (string, required)
- `name` (string, required)
- `enabled` (boolean, required)
- `position` (integer, required): 1 is first. Rules run in this order.
- `action` (string, required): `deny` (403), `allow` (let through, and skip the rules after it and attack challenge mode), `challenge` (the proof-of-work page; a visitor who passed it goes on), `rate_limit` (count the request; past the limit, 429; under it, go on to the next rule).
- `conditions` (array of object, required): All of them must hold. None: the rule matches every request.
  - `conditions[].field` ("ip" | "country" | "path" | "method" | "host" | "user_agent", required): `ip` (the visitor's address; an address or a range such as `203.0.113.0/24`), `country` (two-letter code, for example `NL`), `path` (without the query string), `method`, `host` (the address the visitor used), `user_agent`.
  - `conditions[].op` ("is" | "is_not" | "starts_with" | "ends_with" | "contains", required): `is` (any of the values), `is_not` (none of them), `starts_with`, `ends_with`, `contains` (any of the values). Which go with which field: ip, country and method take `is` and `is_not`; host adds `ends_with`; path takes all five; user_agent takes `is`, `is_not`, `starts_with` and `contains`. A path is compared as sent; the rest ignore case (a country or method as upper case).
  - `conditions[].values` (array of string, required)
- `rateLimit` (object or null, required): Set for a `rate_limit` rule, null for the others.
  - `rateLimit.requests` (integer, required): How many requests one address may make in a window.
  - `rateLimit.windowSeconds` (integer, required): The window, in seconds. Past the limit a visitor gets 429 with `Retry-After`.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X PATCH "$SERVER_URL/v1/projects/<project>/firewall/rules/<rule>" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: `camp firewall rules set`. MCP: `update_firewall_rule`.

#### `DELETE /v1/projects/{project}/firewall/rules/{rule}`

Delete a rule. Its past counts are kept for their seven days. Needs the project admin role and a token with `deploy`.

Operation id: `firewallRulesDelete`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `rule` (string, required): The rule's id (`fwr_...`).

Answer (status 200):

- `id` (string, required)
- `deleted` (true, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/projects/<project>/firewall/rules/<rule>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp firewall rules rm`. MCP: `remove_firewall_rule`.

#### `POST /v1/projects/{project}/firewall/rules/order`

Put the rules in a new order: the body lists every rule's id, first to run first. Needs the project admin role and a token with `deploy`.

Operation id: `firewallRulesReorder`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.

Body (JSON):

- `order` (array of string, required): Every rule's id, in the order they should run.

Answer (status 200):

- `attackChallenge` (boolean, required): Attack challenge mode: every visitor without a valid pass answers a proof-of-work page first (a pass lasts an hour).
- `rules` (array of object, required)
  - `rules[].id` (string, required)
  - `rules[].name` (string, required)
  - `rules[].enabled` (boolean, required)
  - `rules[].position` (integer, required): 1 is first. Rules run in this order.
  - `rules[].action` (string, required): `deny` (403), `allow` (let through, and skip the rules after it and attack challenge mode), `challenge` (the proof-of-work page; a visitor who passed it goes on), `rate_limit` (count the request; past the limit, 429; under it, go on to the next rule).
  - `rules[].conditions` (array of object, required): All of them must hold. None: the rule matches every request.
    - `rules[].conditions[].field` ("ip" | "country" | "path" | "method" | "host" | "user_agent", required): `ip` (the visitor's address; an address or a range such as `203.0.113.0/24`), `country` (two-letter code, for example `NL`), `path` (without the query string), `method`, `host` (the address the visitor used), `user_agent`.
    - `rules[].conditions[].op` ("is" | "is_not" | "starts_with" | "ends_with" | "contains", required): `is` (any of the values), `is_not` (none of them), `starts_with`, `ends_with`, `contains` (any of the values). Which go with which field: ip, country and method take `is` and `is_not`; host adds `ends_with`; path takes all five; user_agent takes `is`, `is_not`, `starts_with` and `contains`. A path is compared as sent; the rest ignore case (a country or method as upper case).
    - `rules[].conditions[].values` (array of string, required)
  - `rules[].rateLimit` (object or null, required): Set for a `rate_limit` rule, null for the others.
    - `rules[].rateLimit.requests` (integer, required): How many requests one address may make in a window.
    - `rules[].rateLimit.windowSeconds` (integer, required): The window, in seconds. Past the limit a visitor gets 429 with `Retry-After`.
  - `rules[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `rules[].updatedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `blocked` (array of object, required)
  - `blocked[].id` (string, required)
  - `blocked[].value` (string, required): An IP address or a range in CIDR form.
  - `blocked[].note` (string, required)
  - `blocked[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `limits` (object, required)
  - `limits.rules` (integer, required)
  - `limits.blocks` (integer, required)
- `active` (boolean, required): Whether this server can enforce it now: false when the server has no edge gate (an install from before it).

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/firewall/rules/order" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"order":[]}'
````

CLI: `camp firewall rules move`. MCP: `reorder_firewall_rules`.

#### `POST /v1/projects/{project}/firewall/blocks`

Block an IP address or a range in CIDR form (`203.0.113.0/24`, `2001:db8::/32`): every request from it is answered 403, before any rule. At most 1000 per project. Refused with `gate_unavailable` when this server has no edge gate (an install from before it: run the upgrade). Needs the project admin role and a token with `deploy`.

Operation id: `firewallBlocksCreate`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.

Body (JSON):

- `value` (string, required)
- `note` (string)

Answer (status 201):

- `id` (string, required)
- `value` (string, required): An IP address or a range in CIDR form.
- `note` (string, required)
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/firewall/blocks" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"value":"<value>"}'
````

CLI: `camp firewall block add`. MCP: `block_ip`.

#### `DELETE /v1/projects/{project}/firewall/blocks/{block}`

Take an address or a range off the block list. Needs the project admin role and a token with `deploy`.

Operation id: `firewallBlocksDelete`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `block` (string, required): The entry's id (`fwb_...`) or its address or range.

Answer (status 200):

- `id` (string, required)
- `deleted` (true, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X DELETE "$SERVER_URL/v1/projects/<project>/firewall/blocks/<block>" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp firewall block rm`. MCP: `unblock_ip`.

#### `GET /v1/projects/{project}/firewall/traffic`

What the firewall did over the last hour, day or week: counts of denied, allowed, challenged and rate-limited requests over time, and the same counts by what decided (each rule, the block list, attack challenge mode). Counted by the minute and kept 7 days. Any member may read it.

Operation id: `firewallTraffic`.

Access: A session, or a token with the `deploy` scope. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.

Query:

- `range` ("1h" | "24h" | "7d"): `1h` (by the minute), `24h` and `7d` (by the hour). Counts are kept 7 days. Default: `"24h"`.

Answer (status 200):

- `range` ("1h" | "24h" | "7d", required)
- `from` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `to` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `step` ("minute" | "hour", required)
- `series` (array of object, required): Oldest first, one entry per step, empty steps included.
  - `series[].deny` (integer, required)
  - `series[].allow` (integer, required)
  - `series[].challenge` (integer, required)
  - `series[].rateLimit` (integer, required)
  - `series[].at` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `rules` (array of object, required): The same counts by what decided, busiest first.
  - `rules[].deny` (integer, required)
  - `rules[].allow` (integer, required)
  - `rules[].challenge` (integer, required)
  - `rules[].rateLimit` (integer, required)
  - `rules[].ruleId` (string, required): A rule's id, or `block_list` or `attack_mode`. A rule since deleted keeps its counts.
  - `rules[].name` (string or null, required): The rule's name; null for a deleted rule.
  - `rules[].total` (integer, required)
- `totals` (object, required)
  - `totals.deny` (integer, required)
  - `totals.allow` (integer, required)
  - `totals.challenge` (integer, required)
  - `totals.rateLimit` (integer, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/firewall/traffic" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp firewall traffic`. MCP: `get_firewall_traffic`.

## Rollouts

#### `GET /v1/projects/{project}/apps/{app}/rollouts`

An app's rolling releases, newest first (the last 20): each with its status, stages, the share of visitors on the new version now, when it moves on, and the new version's request and 5xx counts in the stage. A release that is `progressing` or `held` is the one running now.

Operation id: `rolloutsList`.

Access: A session or any valid token. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.

Answer (status 200):

- `items` (array of object, required)
  - `items[].id` (string, required)
  - `items[].status` ("progressing" | "held" | "completed" | "aborted" | "rolled_back", required): `progressing` and `held` are running (both versions serve); `completed` (everyone is on the new version), `aborted` (someone sent everyone back to the old one, or a newer deploy replaced it) and `rolled_back` (the 5xx rule did) are over.
  - `items[].deploymentId` (string, required): The new version.
  - `items[].previousDeploymentId` (string, required): The version it replaces, which keeps running and serves the rest while the release runs.
  - `items[].stages` (array of object, required)
    - `items[].stages[].percent` (integer, required): The share of new visitors sent to the new version in this stage, 1 to 99.
    - `items[].stages[].waitMinutes` (integer, required): How long to stay in this stage before the next one (with auto-advance on).
  - `items[].autoAdvance` (boolean, required)
  - `items[].stageIndex` (integer, required): The current stage, counted from 0.
  - `items[].percent` (integer, required): The share of new visitors on the new version now: the stage's, or 100 once completed (0 after an abort or rollback).
  - `items[].stageStartedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].nextAdvanceAt` (string (date-time) or null, required)
  - `items[].requests` (integer, required): Requests the new version answered in this stage.
  - `items[].errors` (integer, required): How many of them were 5xx.
  - `items[].errorRate` (number or null, required): `errors / requests`, or null until the stage has at least 20 requests.
  - `items[].reason` (string or null, required): Why a release is over (the 5xx rule's numbers, a newer deploy), or the note of the last hold.
  - `items[].createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
  - `items[].finishedAt` (string (date-time) or null, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/apps/<app>/rollouts" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp rollout list`, `camp rollout settings`. MCP: `list_rollouts`.

#### `GET /v1/projects/{project}/apps/{app}/rollouts/settings`

The app's rolling release settings: whether a production deploy is released in stages, whether the stages advance by themselves, and the stages (the share of new visitors on the new version, and the wait before the next stage).

Operation id: `rolloutsSettingsGet`.

Access: A session or any valid token. Role: `viewer` on the project or higher (the owner may always).

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.

Answer (status 200):

- `enabled` (boolean, required): Whether a production deploy of this app is released in stages.
- `autoAdvance` (boolean, required): On: each stage moves on by itself after its wait. Off: a release waits at its first stage until someone promotes it.
- `stages` (array of object, required)
  - `stages[].percent` (integer, required): The share of new visitors sent to the new version in this stage, 1 to 99.
  - `stages[].waitMinutes` (integer, required): How long to stay in this stage before the next one (with auto-advance on).

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl "$SERVER_URL/v1/projects/<project>/apps/<app>/rollouts/settings" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp rollout settings`. MCP: `get_rollout_settings`.

#### `PATCH /v1/projects/{project}/apps/{app}/rollouts/settings`

Turn rolling releases on or off for an app, set whether stages advance by themselves, or replace the stages (up to 10, each sending more visitors to the new version than the one before; the release completes after the last stage's wait). It applies to the next production deploy; a release already running keeps the stages it started with. Off: a deploy switches all traffic at once, as before. Needs a project admin and, for a token, the `deploy` scope.

Operation id: `rolloutsSettingsUpdate`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.

Body (JSON):

- `enabled` (boolean): Whether a production deploy of this app is released in stages.
- `autoAdvance` (boolean): On: each stage moves on by itself after its wait. Off: a release waits at its first stage until someone promotes it.
- `stages` (array of object)
  - `stages[].percent` (integer, required): The share of new visitors sent to the new version in this stage, 1 to 99.
  - `stages[].waitMinutes` (integer, required): How long to stay in this stage before the next one (with auto-advance on).

Answer (status 200):

- `enabled` (boolean, required): Whether a production deploy of this app is released in stages.
- `autoAdvance` (boolean, required): On: each stage moves on by itself after its wait. Off: a release waits at its first stage until someone promotes it.
- `stages` (array of object, required)
  - `stages[].percent` (integer, required): The share of new visitors sent to the new version in this stage, 1 to 99.
  - `stages[].waitMinutes` (integer, required): How long to stay in this stage before the next one (with auto-advance on).

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `internal` (500)

Example:

````sh
curl -X PATCH "$SERVER_URL/v1/projects/<project>/apps/<app>/rollouts/settings" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: `camp rollout settings`. MCP: `update_rollout_settings`.

#### `POST /v1/projects/{project}/apps/{app}/rollouts/{rollout}/hold`

Stop a running release where it is: both versions keep their share and the stage no longer advances. The 5xx rule still applies. Needs a project admin and, for a token, the `deploy` scope.

Operation id: `rolloutsHold`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.
- `rollout` (string, required): The release's id (`rol_...`), from rolloutsList.

Answer (status 200):

- `id` (string, required)
- `status` ("progressing" | "held" | "completed" | "aborted" | "rolled_back", required): `progressing` and `held` are running (both versions serve); `completed` (everyone is on the new version), `aborted` (someone sent everyone back to the old one, or a newer deploy replaced it) and `rolled_back` (the 5xx rule did) are over.
- `deploymentId` (string, required): The new version.
- `previousDeploymentId` (string, required): The version it replaces, which keeps running and serves the rest while the release runs.
- `stages` (array of object, required)
  - `stages[].percent` (integer, required): The share of new visitors sent to the new version in this stage, 1 to 99.
  - `stages[].waitMinutes` (integer, required): How long to stay in this stage before the next one (with auto-advance on).
- `autoAdvance` (boolean, required)
- `stageIndex` (integer, required): The current stage, counted from 0.
- `percent` (integer, required): The share of new visitors on the new version now: the stage's, or 100 once completed (0 after an abort or rollback).
- `stageStartedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `nextAdvanceAt` (string (date-time) or null, required)
- `requests` (integer, required): Requests the new version answered in this stage.
- `errors` (integer, required): How many of them were 5xx.
- `errorRate` (number or null, required): `errors / requests`, or null until the stage has at least 20 requests.
- `reason` (string or null, required): Why a release is over (the 5xx rule's numbers, a newer deploy), or the note of the last hold.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `finishedAt` (string (date-time) or null, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/apps/<app>/rollouts/<rollout>/hold" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp rollout settings`. MCP: `hold_rollout`.

#### `POST /v1/projects/{project}/apps/{app}/rollouts/{rollout}/resume`

Let a held release go on: the current stage's wait starts again. Needs a project admin and, for a token, the `deploy` scope.

Operation id: `rolloutsResume`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.
- `rollout` (string, required): The release's id (`rol_...`), from rolloutsList.

Answer (status 200):

- `id` (string, required)
- `status` ("progressing" | "held" | "completed" | "aborted" | "rolled_back", required): `progressing` and `held` are running (both versions serve); `completed` (everyone is on the new version), `aborted` (someone sent everyone back to the old one, or a newer deploy replaced it) and `rolled_back` (the 5xx rule did) are over.
- `deploymentId` (string, required): The new version.
- `previousDeploymentId` (string, required): The version it replaces, which keeps running and serves the rest while the release runs.
- `stages` (array of object, required)
  - `stages[].percent` (integer, required): The share of new visitors sent to the new version in this stage, 1 to 99.
  - `stages[].waitMinutes` (integer, required): How long to stay in this stage before the next one (with auto-advance on).
- `autoAdvance` (boolean, required)
- `stageIndex` (integer, required): The current stage, counted from 0.
- `percent` (integer, required): The share of new visitors on the new version now: the stage's, or 100 once completed (0 after an abort or rollback).
- `stageStartedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `nextAdvanceAt` (string (date-time) or null, required)
- `requests` (integer, required): Requests the new version answered in this stage.
- `errors` (integer, required): How many of them were 5xx.
- `errorRate` (number or null, required): `errors / requests`, or null until the stage has at least 20 requests.
- `reason` (string or null, required): Why a release is over (the 5xx rule's numbers, a newer deploy), or the note of the last hold.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `finishedAt` (string (date-time) or null, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/apps/<app>/rollouts/<rollout>/resume" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp rollout settings`. MCP: `resume_rollout`.

#### `POST /v1/projects/{project}/apps/{app}/rollouts/{rollout}/promote`

Move a running or held release to its next stage now, or with `complete` send everyone to the new version: the old version then stops. Needs a project admin and, for a token, the `deploy` scope.

Operation id: `rolloutsPromote`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.
- `rollout` (string, required): The release's id (`rol_...`), from rolloutsList.

Body (JSON):

- `complete` (boolean): Skip the stages left and send everyone to the new version.

Answer (status 200):

- `id` (string, required)
- `status` ("progressing" | "held" | "completed" | "aborted" | "rolled_back", required): `progressing` and `held` are running (both versions serve); `completed` (everyone is on the new version), `aborted` (someone sent everyone back to the old one, or a newer deploy replaced it) and `rolled_back` (the 5xx rule did) are over.
- `deploymentId` (string, required): The new version.
- `previousDeploymentId` (string, required): The version it replaces, which keeps running and serves the rest while the release runs.
- `stages` (array of object, required)
  - `stages[].percent` (integer, required): The share of new visitors sent to the new version in this stage, 1 to 99.
  - `stages[].waitMinutes` (integer, required): How long to stay in this stage before the next one (with auto-advance on).
- `autoAdvance` (boolean, required)
- `stageIndex` (integer, required): The current stage, counted from 0.
- `percent` (integer, required): The share of new visitors on the new version now: the stage's, or 100 once completed (0 after an abort or rollback).
- `stageStartedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `nextAdvanceAt` (string (date-time) or null, required)
- `requests` (integer, required): Requests the new version answered in this stage.
- `errors` (integer, required): How many of them were 5xx.
- `errorRate` (number or null, required): `errors / requests`, or null until the stage has at least 20 requests.
- `reason` (string or null, required): Why a release is over (the 5xx rule's numbers, a newer deploy), or the note of the last hold.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `finishedAt` (string (date-time) or null, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/apps/<app>/rollouts/<rollout>/promote" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
````

CLI: `camp rollout settings`. MCP: `promote_rollout`.

#### `POST /v1/projects/{project}/apps/{app}/rollouts/{rollout}/abort`

Send everyone back to the old version now; the new version stops and is marked superseded. Needs a project admin and, for a token, the `deploy` scope.

Operation id: `rolloutsAbort`.

Access: A session, or a token with the `deploy` scope. Role: `admin` on the project or higher (the owner may always).

Takes `?dryRun=true`: the answer is then status 200 with a plan of what would happen, and nothing changes.

Path parameters:

- `project` (string, required): Project id or slug.
- `app` (string, required): App slug or id.
- `rollout` (string, required): The release's id (`rol_...`), from rolloutsList.

Answer (status 200):

- `id` (string, required)
- `status` ("progressing" | "held" | "completed" | "aborted" | "rolled_back", required): `progressing` and `held` are running (both versions serve); `completed` (everyone is on the new version), `aborted` (someone sent everyone back to the old one, or a newer deploy replaced it) and `rolled_back` (the 5xx rule did) are over.
- `deploymentId` (string, required): The new version.
- `previousDeploymentId` (string, required): The version it replaces, which keeps running and serves the rest while the release runs.
- `stages` (array of object, required)
  - `stages[].percent` (integer, required): The share of new visitors sent to the new version in this stage, 1 to 99.
  - `stages[].waitMinutes` (integer, required): How long to stay in this stage before the next one (with auto-advance on).
- `autoAdvance` (boolean, required)
- `stageIndex` (integer, required): The current stage, counted from 0.
- `percent` (integer, required): The share of new visitors on the new version now: the stage's, or 100 once completed (0 after an abort or rollback).
- `stageStartedAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `nextAdvanceAt` (string (date-time) or null, required)
- `requests` (integer, required): Requests the new version answered in this stage.
- `errors` (integer, required): How many of them were 5xx.
- `errorRate` (number or null, required): `errors / requests`, or null until the stage has at least 20 requests.
- `reason` (string or null, required): Why a release is over (the 5xx rule's numbers, a newer deploy), or the note of the last hold.
- `createdAt` (string (date-time), required): A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.
- `finishedAt` (string (date-time) or null, required)

Errors, each with the HTTP status it comes with:

`auth_required` (401), `session_expired` (401), `token_invalid` (401), `missing_scope` (403), `forbidden` (403), `not_found` (404), `validation_failed` (400), `conflict` (409), `internal` (500)

Example:

````sh
curl -X POST "$SERVER_URL/v1/projects/<project>/apps/<app>/rollouts/<rollout>/abort" \
  -H "Authorization: Bearer $TOKEN"
````

CLI: `camp rollout settings`. MCP: `abort_rollout`.
