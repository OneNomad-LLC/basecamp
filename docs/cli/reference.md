# camp command reference

<!-- Generated from the commands by `pnpm --filter @onenomad/cli reference`. Do not edit by hand: a test fails when this file is out of date. -->

Nomad Basecamp: deploy and operate apps from the terminal. Every command accepts --json; commands that change something accept --dry-run.

## Contents

- [Global options and environment](#global-options-and-environment)
- [Getting started](#getting-started): `camp login`, `camp logout`, `camp whoami`, `camp version`, `camp agent-guide`
- [Deploying](#deploying): `camp deploy`, `camp deployments`, `camp rollback`, `camp logs`, `camp previews`
- [Projects and apps](#projects-and-apps): `camp projects`, `camp apps`, `camp env`, `camp domains`, `camp cron`, `camp flags`, `camp protection`, `camp firewall`, `camp rollout`
- [Data](#data): `camp db`, `camp buckets`, `camp backups`
- [People and access](#people-and-access): `camp users`, `camp members`, `camp invites`, `camp tokens`, `camp audit`
- [Integrations](#integrations): `camp github`, `camp mcp`, `camp notify`, `camp drains`, `camp dns`
- [Operations](#operations): `camp usage`, `camp metrics`, `camp insights`, `camp analytics`, `camp server`

## Global options and environment

Options before or after any command:

- `--version`: print the CLI version
- `--json`: machine output: one JSON document on stdout, nothing else
- `--dry-run`: for commands that change something: print what would happen and change nothing
- `--server <url>`: server URL (env CAMP_SERVER)
- `--token <token>`: access token (env CAMP_TOKEN; prefer the variable)
- `--project <id-or-slug>`: project to act on (env CAMP_PROJECT)
- `--no-color`: no colour (also off when NO_COLOR is set or stdout is not a terminal)
- `--quiet`: hide progress and hints on stderr

````text
Environment variables:
  CAMP_SERVER        server URL (overridden by --server)
  CAMP_TOKEN         access token; what an agent uses (overridden by --token)
  CAMP_PROJECT       default project id or slug (overridden by --project)
  CAMP_CONFIG_DIR   where saved logins are kept (default: the per-user config folder)
  CAMP_DEBUG         set to 1 to print request lines and stack traces to stderr (tokens are redacted)
  NO_COLOR              set to disable colour

Precedence for server and token: flag, then environment variable, then the saved login.
Prefer the environment variable to --token: command lines show up in process lists.

Output:
  --json prints exactly one JSON document on stdout. Commands that stream print one JSON object per line,
  the last one {"event":"end",...}. Errors in --json mode: {"error":{"code","message","hint","status","detail","requestId"}}.
  Progress, hints and warnings always go to stderr.

Exit codes:
  0  success
  1  unexpected error (including a server that answers in a way this CLI does not understand)
  2  usage error: unknown command, missing argument or bad flag
  3  not signed in, or the token or session is not accepted
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  7  the operation failed: a build, deploy or rollback did not succeed. A deploy that failed, was cancelled or was replaced all exit 7; the final event or `failure` tells which
  8  the server could not be reached
  9  rate limited: wait, then try again
  10  timed out: no answer in time, or a deploy that did not finish in time. The outcome is unknown, the work was not cancelled and may still be running: look at the state before repeating it
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
````

## Getting started

### `camp login`

Sign in to a server and save the login on this machine

Usage: `camp login [options] [server-url]`

Arguments:

- `[server-url]`: the server, for example https://deploy.example.com (a bare IP address or localhost means http)

Options:

- `--no-browser`: do not try to open a browser; print the link and code instead
- `--token-stdin`: read an access token from standard input and sign in with it (recommended for agents and CI)

````text
Which server: the argument, else --server, else the CAMP_SERVER variable, else the server last signed in to.

Two ways to sign in:
  Browser (a person is there):
    camp login https://deploy.example.com
    Prints a link and a short code, opens the browser when it can (not when --no-browser is given, there is no display,
    or output is not a terminal), then waits for someone signed in to the server to approve. The link works on any
    machine. Waits as long as the server allows (10 minutes), then exits 3. Denied exits 4. Ctrl-C exits 130 and saves nothing.
  Token (an agent, CI, or no browser anywhere): signs in with a token that already exists, with no person involved.
    camp login https://deploy.example.com --token-stdin < token-file       (recommended: the token never shows in a process list)
    CAMP_TOKEN=... camp login https://deploy.example.com                     (the environment variable is the next best)
    camp login https://deploy.example.com --token <token>                  (the token shows in process lists and shell history; avoid)
    Make a token on the server itself with `camp-admin token create --name <name>`.

--json: success is one JSON document on stdout with the server, the user and the token's scopes (never the token).
In the browser path, stdout is JSON lines instead, so the link can reach whoever is watching before the wait ends:
  {"event":"verification","data":{"verificationUrl","userCode","expiresInSeconds","intervalSeconds"}}   first, pass this to a person
  {"event":"signed_in","data":{"server","user","scopes"}}, then {"event":"end","data":{"reason":"finished","ok":true}}
On failure the last line is an end event carrying the error. Exit codes: 0 signed in; 2 bad arguments; 3 expired, timed out or token not
accepted; 4 denied by the person; 8 server not reachable or not this product; 9 rate limited; 130 interrupted.
````

### `camp logout`

Revoke the saved token on the server, then forget it on this machine. If the server cannot be reached the token is still forgotten, and you are told it was NOT revoked

Usage: `camp logout [options] [server-url]`

Arguments:

- `[server-url]`: the server to sign out of (default: the current one)

### `camp whoami`

Show the server, the user and how this CLI is signed in (never the token)

Usage: `camp whoami [options]`

### `camp version`

Print the CLI version and, if a server is configured, the server's version

Usage: `camp version [options]`

### `camp agent-guide`

Print a short guide written for an AI agent: sign in, the deploy loop, output and exit codes, scopes, and where the full guides are

Usage: `camp agent-guide [options]`

````text
Examples:
  camp agent-guide
  camp agent-guide --json

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

## Deploying

### `camp deploy`

Deploy a folder: pack it, upload it, build it, and print the live URL

Usage: `camp deploy [options] [dir]`

Arguments:

- `[dir]`: the folder to deploy (default: the current folder)

Options:

- `--app <app>`: the app to deploy to, by slug or id (default: the folder's saved link, else the project's only app)
- `--create`: with --app: create the app if it does not exist (never created otherwise)
- `--prod`: deploy to production: the default (accepted so the command printed after a failure works as written)
- `--preview <branch>`: deploy to this branch's preview instead of production: its own address, the preview variables, production untouched (made on the first deploy)
- `--no-wait`: return as soon as the deployment is created; print its id and how to check on it
- `--timeout <duration>`: stop waiting for the deployment after this long: 90s, 15m, 2h; the deployment itself carries on (default: `15m`)
- `--include-secrets`: also upload the files that may hold secrets: .env files, .npmrc with a login, private keys and the like (left out by default; --dry-run lists them)
- `--verbose`: with --dry-run: list every file that was left out and the rule that left it out

````text
Examples:
  camp deploy                        # deploy the current folder (the app is remembered after the first time)
  camp deploy ./site --app web       # deploy another folder to the app "web"
  camp deploy --app web --create     # create the app "web" if it is missing, then deploy
  camp deploy --dry-run              # list what would be sent and what the server would do; send nothing
  camp deploy --preview feature/x    # deploy the folder to the preview of a branch; prints that preview's URL
  camp deploy --no-wait --json       # start it and return the deployment id at once
  # An agent with no person present (token in CAMP_TOKEN, server in CAMP_SERVER):
  camp deploy ./site --app web --create --json   # exit 0: the last line is {"event":"end","data":{"ok":true}}

WHAT IT DOES
  Packs the folder into a .tar.gz, uploads it, creates a deployment, follows the build log to the end, and prints the URL.
  Text mode: the RESULT is the URL, alone on stdout, so `url=$(camp deploy)` works. The build log (one line each, as it arrives), "Deployed <id> ...",
  progress and hints all go to stderr. A deploy that fails, is cancelled or times out prints no URL: stdout stays empty.
  (`camp logs` is the other way round: there the log IS the result and is on stdout.)
  Needs a token with the `deploy` scope (and `logs:read` to follow the build; without it use --no-wait).

WHICH APP
  1. --app <slug or id>.  2. The link saved in <folder>/.camp/link.json by an earlier deploy.  3. The project's only app.
  Otherwise exit 2 with the apps listed. The project comes from --project, CAMP_PROJECT, the link, or the only project you can see.
  An app that does not exist is NEVER created unless you pass --create together with --app <name>; with --create an existing app is just used.
  The link is written once, after the first deploy: {"version":1,"server","project","projectSlug","app","appSlug"} (ids and the server address, no secrets).
  It is ignored when it is for another server. Add .camp/ to .gitignore if you do not want it in git.

WHAT IS SENT
  Every regular file in the folder except: .git, node_modules and .camp at any depth; files that may hold secrets unless --include-secrets (below);
  this tool's own saved login, never (the config folder wherever it is, and any small .json file shaped like the config file); anything matched by .gitignore or .campignore files in the folder and its
  sub-folders (git's rules: deeper files override, .campignore overrides .gitignore, `!pattern` re-includes; .git/info/exclude and the
  global git ignore are not read). Symbolic links, sockets and devices are skipped with a warning (links are never followed out of the folder).
  Inside a repository, the ignore files of the folders above (up to the repository root) apply too, as in git: deploying ./apps/web honours the root .gitignore.
  Patterns are case-sensitive on Linux and not on Windows and macOS, as in git. An ignore file that cannot be read (a symbolic link, say) stops the deploy (exit 6).
  Files sent from Windows have no executable bit (Windows has none): start the app with a command that does not rely on it, for example `sh ./start.sh`.
  Possible secrets, left out by default because an uploaded secret is a leaked secret (the dry run and the deploy list which ones and why): .env and .env.* (but .env.example, .env.sample,
  .env.template, .env.dist are sent), .envrc, .pypirc, .netrc, .pgpass, .git-credentials, .dockercfg, .htpasswd, *.key, *.p12, *.pfx, *.jks, *.keystore, *.ppk,
  id_rsa*, id_dsa*, id_ecdsa*, id_ed25519* (not *.pub), credentials.json, secrets.json/.yml/.yaml, service-account*.json, client_secret*.json, terraform.tfstate,
  the folders .aws, .ssh, .gnupg, .kube, .docker and .azure, a .npmrc that holds a registry login (one with only settings is sent), and a .pem unless it is a plain certificate.
  --include-secrets sends all of them: a build that needs a private registry login in .npmrc needs it. Environment variables and secrets management arrive in a later version.
  Limits the server enforces, checked here first (exit 6): 50,000 files, 256 MB per file, 2 GB unpacked. The upload size limit is a server
  setting; if it is exceeded the server's own error is shown.

ENVIRONMENTS
  Production by default (--prod says so). --preview <branch> deploys to that branch's preview: an environment of its own, made on the first deploy,
  with its own stable address, the preview variables (`env set --preview`) and no effect on production. The last line of stdout is the preview's URL.
  `camp previews list` shows them and `camp previews rm <branch>` removes one. A preview is deployed again rather than rolled back. There is no --message: the deployment record has no place for one.

WAITING
  Follows until the deployment is live, failed, cancelled or replaced, for at most --timeout (default 15m: enough for an install and
  build of most apps, short enough that a stuck CI job ends). A dropped log connection is resumed. Ctrl-C stops watching only: the
  deployment is NOT cancelled (`camp deployments cancel <id>` does that). After a timeout (exit 10) it is not cancelled either.

WHEN IT FAILS
  Exit 7. Text: the reason, the last log lines, the next action and which deployment is still serving, on stderr. The old version keeps serving.
  A cancelled deployment is reported as cancelled (exit 7, not an error to fix). A replaced one is reported as superseded (exit 7).

--json: build lines and results are JSON lines on stdout, one object per line, the last one {"event":"end","data":{"reason","ok"}}:
  {"event":"created","data":{deployment:{id,status,url},app:{id,slug,createdByThisCommand},project,upload:{id,fileCount,sizeBytes,uncompressedBytes},link:{path,written},next:{state,cancel}}}
  {"event":"log","data":{timestamp,stream:"stdout|stderr|system",line}}   once per build line
  then exactly one of:
  {"event":"deployed","data":{deployment:<the whole deployment>,url}}                  end: finished, ok true, exit 0
  {"event":"failed","data":{deployment,failure:<the whole failure>,servingDeploymentId}}  end: failed, with `error` whose detail repeats it, exit 7
  {"event":"cancelled","data":{deployment,failure,servingDeploymentId}}               end: cancelled, exit 7
  {"event":"superseded","data":{deployment,wasLive,newer}}                          end: failed, exit 7
  {"event":"timeout","data":{deployment,why:"time|connection",cancelled:false,next}}   end: failed, exit 10
  {"event":"interrupted",...}  after Ctrl-C, no end line, exit 130
  --no-wait prints ONE document (the `created` data). --dry-run prints ONE document: {dryRun,summary,wouldDo,warnings,files:{count,totalBytes,list,
  leftOutCount,leftOut (with --verbose),skipped,ignoreFilesRead,problems},server:{checked,app,plans,note}}; if the server could not be asked,
  the client-side part is still printed and the exit code is that of the server error.

Exit codes here: 0 live; 2 bad folder, flag or app choice; 4 token lacks a scope; 5 app not found; 6 folder too big for the server or empty;
  7 failed, cancelled or superseded; 10 stopped waiting (not cancelled); 130 Ctrl-C.
Environment: CAMP_SERVER, CAMP_TOKEN, CAMP_PROJECT.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  7  the operation failed: a build, deploy or rollback did not succeed. A deploy that failed, was cancelled or was replaced all exit 7; the final event or `failure` tells which
  10  timed out: no answer in time, or a deploy that did not finish in time. The outcome is unknown, the work was not cancelled and may still be running: look at the state before repeating it
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

### `camp deployments`

List deployments, show one (with why it failed), build one again, or cancel one that is still running

Usage: `camp deployments [options] [command]`

#### `camp deployments list`

List an app's deployments, newest first: status, age, who made it, ref and the address of the live one

Usage: `camp deployments list [options] [app]`

Arguments:

- `[app]`: app slug or id (or give --app)

Options:

- `--app <app>`: app slug or id
- `--status <status>`: only deployments in this state: queued, building, starting, checking, live, failed, superseded, cancelled
- `--limit <n>`: how many to show per page (1 to 100, default 50)
- `--cursor <cursor>`: continue after the `nextCursor` of an earlier page
- `--all`: follow the pages to the end and show everything

````text
Examples:
  camp deployments list
  camp deployments list web --status failed
  camp deployments list --app web --all --json

KIND is "rollback" for a deployment made by `camp rollback` (its build was skipped) and "build" otherwise. The one marked "live (serving)" is what visitors get now.
--json prints the API's page: { "items": [...], "nextCursor": ... }.
The project comes from --project, then CAMP_PROJECT; with neither, the only project you can see is used. With no app named, the only app in the project is used.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp deployments get`

Show one deployment: status, the four steps and how long each took, its address, who made it and, if it failed, why and what to do

Usage: `camp deployments get [options] <id>`

Arguments:

- `<id>`: deployment id (dep_...)

````text
Examples:
  camp deployments get dep_...
  camp deployments get dep_... --json

A failed deployment carries its diagnosis: the failing step, a stable `kind`, the reason, the last lines of output, the next action, one command that fixes it when there is one, and which deployment is still serving. In --json it is the API's `failure` object.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  5  not found
  6  validation: the request is not valid; fix the input and run it again
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp deployments redeploy`

Build an earlier deployment's source again with the app's current settings, without uploading anything

Usage: `camp deployments redeploy [options] <id>`

Arguments:

- `<id>`: the earlier deployment (dep_...), whose source the server still keeps

Options:

- `--no-wait`: return as soon as the deployment is created; print its id and how to check on it
- `--timeout <duration>`: stop waiting for the deployment after this long: 90s, 15m, 2h; the deployment itself carries on (default: `15m`)

````text
Examples:
  camp deployments redeploy dep_...
  camp deployments redeploy dep_... --no-wait --json
  camp deployments redeploy dep_... --dry-run

Needs the `deploy` scope. It builds the source the server kept for that deployment (the live version, the ones that can be rolled back to and recent failures) again, so a changed setting or a fixed environment takes effect without sending the folder. The old image is not reused: for that, `camp rollback`. When the source has been removed the server answers 409 and the command exits 11: deploy the folder again with `camp deploy --prod`. Follows the build as `camp deploy` does and prints the same events with --json.
The project comes from --project, then CAMP_PROJECT; with neither, the only project you can see is used. With no app named, the only app in the project is used.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  7  the operation failed: a build, deploy or rollback did not succeed. A deploy that failed, was cancelled or was replaced all exit 7; the final event or `failure` tells which
  10  timed out: no answer in time, or a deploy that did not finish in time. The outcome is unknown, the work was not cancelled and may still be running: look at the state before repeating it
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp deployments cancel`

Cancel a deployment that is still queued, building or starting. Traffic stays on the current version

Usage: `camp deployments cancel [options] <id>`

Arguments:

- `<id>`: deployment id (dep_...)

````text
Examples:
  camp deployments cancel dep_...
  camp deployments cancel dep_... --dry-run

Needs the `deploy` scope. A deployment that already ended (live, failed, superseded or cancelled) cannot be cancelled: the server answers with its state and the command exits 11.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

### `camp rollback`

Make the previous version live again, without rebuilding. Traffic switches once the old version passes its health check

Usage: `camp rollback [options] [app]`

Arguments:

- `[app]`: app slug or id

Options:

- `--to <deployment-id>`: roll back to this deployment instead of the one that was live before the current one (see `deployments list`)
- `--yes`: do not ask first (a terminal asks; with no terminal it never asks)

````text
Examples:
  camp rollback
  camp rollback web --to dep_... --yes
  camp rollback web --dry-run

Goes back to the deployment that was live before the current one, or to --to <id>. Which app: the one named, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal, or with --json, it never guesses: with no app named and no link it is a usage error (exit 2) that lists the apps. Only a deployment that went live and still has its image can be chosen (the last 10 are kept); `deployments list` shows them.
Asking: at a terminal it shows the target's id, ref and age and asks you to type yes; --yes skips that. With no terminal, or with --json, it never asks and does not need --yes: an agent with the default `rollback` scope can do it on its own. --dry-run prints the plan and changes nothing.
On success it prints the deployment now live, its ref and its address. Nothing is rebuilt; it normally takes about a second, and the command waits up to 120 seconds (the server's own limit is 90).
Outcomes and exit codes:
  11  conflict, the server's message and hint are shown as they come: the target is already live or runs the image that is, a newer deployment went live first, or the rollback was cancelled. "Still running" (the answer carries the deployment and its status) means do not retry: it carries on by itself, check it with `deployments get <id>`.
  7  rollback_target_unusable, with `detail.reason`: not_in_this_app (the id is not this app's), never_live (it never served traffic), image_removed (retention deleted its image), image_missing (the image is gone from the server), no_previous (nothing earlier to go back to), no_environment (the app was never deployed), did_not_start (the old version failed its health check: traffic did not move, and the reason, last lines, next action and the deployment still serving are shown).   10  the server does not answer in 120 seconds: the outcome is unknown, so run `deployments list` before trying again.
  4  the token lacks the `rollback` scope; 5  app or deployment not found.
Press Ctrl-C to stop waiting (exit 130); a rollback that has started still finishes on the server.
The project comes from --project, then CAMP_PROJECT; with neither, the only project you can see is used.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  7  the operation failed: a build, deploy or rollback did not succeed. A deploy that failed, was cancelled or was replaced all exit 7; the final event or `failure` tells which
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
  10  timed out: no answer in time, or a deploy that did not finish in time. The outcome is unknown, the work was not cancelled and may still be running: look at the state before repeating it
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

### `camp logs`

Read an app's logs. With --deployment: the build and deploy log of that deployment. Without: the running app's output

Usage: `camp logs [options] [app]`

Arguments:

- `[app]`: app slug or id; not needed with --deployment

Options:

- `--deployment <id>`: read the build and deploy log of this deployment (dep_...), for example the one that failed
- `--follow`: keep reading as lines arrive: a deployment until it ends, the running app until you press Ctrl-C
- `--since <time>`: only lines from then on: a duration back from now (90s, 10m, 2h, 1d) or a timestamp (2026-01-01T12:00:00Z; with no zone it is UTC)
- `--tail <n>`: how many of the most recent lines to start with (1 to 1000; 200 when not following)
- `--raw`: print the lines only, with no time and source in front (text mode)

````text
Examples:
  camp logs web --deployment dep_...
  camp logs --deployment dep_... --follow
  camp logs web --follow --since 10m
  camp logs web --tail 50 --json

The log IS the result here, so the lines are on stdout (pipe them into `grep` or a file); progress and hints are on stderr. `deploy` is the other way round: its result is the URL on stdout and its build log goes to stderr.
Each line shows its time and source: build (a deployment's log), runtime (the running app), or system (the platform's own, such as why a deployment failed). --raw prints the lines alone.
--deployment reads that deployment's log whether or not the app is running, so it works on a deployment that failed. Without it you get the app's live version; with nothing running the server answers 409 (exit 11) and says what to do.
--follow on a deployment ends by itself with the deployment: exit 0 if it did not fail, exit 7 if it failed or was cancelled. Following the running app ends on Ctrl-C (exit 130) or when the app is replaced or stops (exit 0). A stream that drops is reopened from the last line seen, up to 5 times in a row.
--json prints one JSON object per line: {"event":"log","data":{"timestamp","stream","line"}} for each line, then a last {"event":"end","data":{"reason","ok"}}.
Needs the `logs:read` scope. The project comes from --project, then CAMP_PROJECT; with neither, the only project you can see is used. With no app named, the only app in the project is used.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  7  the operation failed: a build, deploy or rollback did not succeed. A deploy that failed, was cancelled or was replaced all exit 7; the final event or `failure` tells which
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
  10  timed out: no answer in time, or a deploy that did not finish in time. The outcome is unknown, the work was not cancelled and may still be running: look at the state before repeating it
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

### `camp previews`

Previews of an app: one environment per branch, each with its own address

Usage: `camp previews [options] [command]`

#### `camp previews list`

List the app's previews with their address and live deployment

Usage: `camp previews list [options]`

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)

````text
Examples:
  camp previews list
  camp previews list --app web --json

One row per branch that was deployed: its address while a deployment is live, that deployment, and when the environment last changed. Production is not listed (see `apps get`). --json: {items:[{id,kind,branch,url,liveDeploymentId,updatedAt,createdAt,...}]}.
Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal it never guesses for a change. The project comes from --project, then CAMP_PROJECT.
A developer may list and remove previews; a token needs the `deploy` scope to remove one.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp previews rm`

Remove a preview: it stops answering at once

Usage: `camp previews rm [options] <branch>`

Arguments:

- `<branch>`: the branch, as it was given to `deploy --preview`

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)
- `--yes`: do not ask first (a terminal asks you to type the branch; with no terminal it never asks)

````text
Examples:
  camp previews rm feature/login
  camp previews rm feature/login --yes
  camp previews rm feature/login --dry-run

Stops the preview's containers and removes its route, images, logs, sources and deployments. Its variables are shared by every preview and stay. A terminal asks you to type the branch; with no terminal, or with --json, it never asks and needs --yes (without it: usage error, exit 2). Removing is the same as never having deployed that branch: deploy it again and it comes back at the same address.
Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal it never guesses for a change. The project comes from --project, then CAMP_PROJECT.
A developer may list and remove previews; a token needs the `deploy` scope to remove one.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

## Projects and apps

### `camp projects`

Create, list, rename and delete projects (a project holds apps)

Usage: `camp projects [options] [command]`

#### `camp projects list`

List the projects you can reach

Usage: `camp projects list [options]`

Options:

- `--limit <n>`: how many to show per page (1 to 100, default 50)
- `--cursor <cursor>`: continue after the `nextCursor` of an earlier page
- `--all`: follow the pages to the end and show everything

````text
Examples:
  camp projects list
  camp projects list --all --json

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp projects create`

Create a project; its slug comes from the name unless you give one

Usage: `camp projects create [options] <name>`

Arguments:

- `<name>`: the project's name

Options:

- `--slug <slug>`: the short name used in addresses and commands (lowercase letters, digits, dashes)

````text
Examples:
  camp projects create "My site" --slug my-site

A slug that is taken is a conflict (exit 11): pick another with --slug.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp projects get`

Show one project (default: the project --project, CAMP_PROJECT or the only one chooses)

Usage: `camp projects get [options] [project]`

Arguments:

- `[project]`: project slug or id

````text
Examples:
  camp projects get my-site --json

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp projects update`

Rename a project (its slug does not change)

Usage: `camp projects update [options] <project>`

Arguments:

- `<project>`: project slug or id

Options:

- `--name <name>`: the new name (required)

````text
Examples:
  camp projects update my-site --name "My new site" --dry-run

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp projects delete`

Delete a project and everything in it: its apps, deployments and logs. Cannot be undone

Usage: `camp projects delete [options] <project>`

Arguments:

- `<project>`: project slug or id

Options:

- `--yes`: do not ask; required when there is no terminal (an agent, CI)

````text
Examples:
  camp projects delete my-site --dry-run
  camp projects delete my-site --yes

Needs the `delete` scope. Without a terminal it refuses unless --yes is given (exit 2); --dry-run lists what would be removed and never asks.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

### `camp apps`

Create, list, configure and delete the apps in a project

Usage: `camp apps [options] [command]`

#### `camp apps list`

List the apps in a project

Usage: `camp apps list [options]`

Options:

- `--limit <n>`: how many to show per page (1 to 100, default 50)
- `--cursor <cursor>`: continue after the `nextCursor` of an earlier page
- `--all`: follow the pages to the end and show everything

````text
Examples:
  camp apps list
  camp apps list --project my-site --all --json

The project comes from --project, then CAMP_PROJECT; with neither, the only project you can see is used.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp apps create`

Create an app in a project; its slug comes from the name and never changes

Usage: `camp apps create [options] <name>`

Arguments:

- `<name>`: the app's name

Options:

- `--port <n>`: the port the app listens on (1 to 65535, default 3000). The app is given it as PORT
- `--health-path <path>`: the path the health check requests; it must answer 200 (starts with /, at most 2048 characters, default /)
- `--cpu <cores>`: CPU limit in cores, for example 0.5 or 2 (0.01 to 256, default 1)
- `--memory <mb>`: memory limit in MB (64 to 1048576, default 512)
- `--builder <auto|dockerfile>`: how to build: detect the project, or use its Dockerfile
- `--root-dir <path>`: the folder, inside what you deploy, that holds the app: relative, with / between folders, no .. (default .)
- `--install-command <cmd>`: install command, at most 4096 characters; an empty string goes back to the detected one
- `--build-command <cmd>`: build command, at most 4096 characters; an empty string goes back to the detected one
- `--start-command <cmd>`: start command, at most 4096 characters; an empty string goes back to the detected one
- `--build-memory <mb>`: memory limit for building, in MB (256 to 65536, default 2048); separate from --memory. An empty string goes back to the default
- `--build-timeout <minutes>`: a build still running after this many minutes is stopped (1 to 240, default 30). An empty string goes back to the default

````text
Examples:
  camp apps create web --port 8080
  camp apps create api --project my-site --memory 1024 --dry-run

The project comes from --project, then CAMP_PROJECT; with neither, the only project you can see is used.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp apps get`

Show one app and its settings

Usage: `camp apps get [options] <app>`

Arguments:

- `<app>`: app slug or id

````text
Examples:
  camp apps get web --json

The project comes from --project, then CAMP_PROJECT; with neither, the only project you can see is used.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp apps set`

Change an app's settings. Port, health check path, CPU, memory and build settings take effect on the next deploy; the production branch and previews at once

Usage: `camp apps set [options] <app>`

Arguments:

- `<app>`: app slug or id

Options:

- `--name <name>`: rename the app (its slug does not change)
- `--skew-window <minutes>`: Next.js apps: keep the previous version running this long after a deploy so open browser tabs keep working (0 to 1440, default 60; 0 turns it off)
- `--rollback-versions <count>`: how many earlier versions that were live keep their image so you can roll back to them (1 to 50, default 10). Older ones are removed to save disk space
- `--fork-previews <on|off>`: whether a pull request from a fork gets a preview (default off: a fork's code is built with the preview variables, so only a project admin can turn it on). Applies at once
- `--deploy-on-push <on|off>`: GitHub apps: whether a push to the production branch deploys it (default on). Off: deploy with `apps sync`. Owner or project admin; applies at once
- `--production-branch <branch>`: GitHub apps: the branch that deploys to production. Deploys nothing now: the next push to it, or `apps sync`, does. Owner or project admin
- `--previews <on|off>`: whether a push to another branch, or a pull request, deploys a preview (default on). Off: only a branch with a domain gets one. Owner or project admin; applies at once
- `--preview-branches <patterns>`: which branches get a preview, comma-separated: * matches anything, including /; !pattern leaves branches out, for example "*,!dependabot/*". "" means every branch
- `--port <n>`: the port the app listens on (1 to 65535, default 3000). The app is given it as PORT
- `--health-path <path>`: the path the health check requests; it must answer 200 (starts with /, at most 2048 characters, default /)
- `--cpu <cores>`: CPU limit in cores, for example 0.5 or 2 (0.01 to 256, default 1)
- `--memory <mb>`: memory limit in MB (64 to 1048576, default 512)
- `--builder <auto|dockerfile>`: how to build: detect the project, or use its Dockerfile
- `--root-dir <path>`: the folder, inside what you deploy, that holds the app: relative, with / between folders, no .. (default .)
- `--install-command <cmd>`: install command, at most 4096 characters; an empty string goes back to the detected one
- `--build-command <cmd>`: build command, at most 4096 characters; an empty string goes back to the detected one
- `--start-command <cmd>`: start command, at most 4096 characters; an empty string goes back to the detected one
- `--build-memory <mb>`: memory limit for building, in MB (256 to 65536, default 2048); separate from --memory. An empty string goes back to the default
- `--build-timeout <minutes>`: a build still running after this many minutes is stopped (1 to 240, default 30). An empty string goes back to the default

````text
Examples:
  camp apps set web --port 8080
  camp apps set web --memory 1024
  camp apps set web --build-memory 2048 --build-timeout 45
  camp apps set web --health-path /health --dry-run
  camp apps set web --production-branch release
  camp apps set web --preview-branches "*,!dependabot/*"

Only the settings you give are sent; the rest are kept. A change does not touch the running app: it applies on the next deploy. The production branch and the preview settings apply at once, and changing the production branch deploys nothing.
The project comes from --project, then CAMP_PROJECT; with neither, the only project you can see is used.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp apps import`

Create an app from a GitHub repository the server's GitHub app can see, and deploy its production branch

Usage: `camp apps import [options] <repository>`

Arguments:

- `<repository>`: owner/name, or GitHub's numeric repository id

Options:

- `--app <name>`: the app's name (default: the repository's name); its slug comes from it
- `--branch <branch>`: the production branch (default: main when the repository has it, else the repository's default branch)
- `--root <dir>`: the folder of the repository to build: relative, with / between folders, no .. (default .)
- `--port <n>`: the port the app listens on (1 to 65535, default 3000)
- `--install-command <cmd>`: install command (default: what the automatic build detects)
- `--build-command <cmd>`: build command (default: what the automatic build detects)
- `--start-command <cmd>`: start command (default: what the automatic build detects)
- `--env-file <file>`: a .env file: its variables are set for production and preview before the first build, so the build uses them
- `--secret`: with --env-file: mark every variable secret
- `--detect`: read the repository first and create what it needs: its databases and buckets, generated secrets, the app's address and the framework's defaults; the variables you must give are listed
- `--service <kind>`: create and attach a database or bucket: postgres, postgres+vector, redis or bucket, with =NAME for the variable (a bucket: the prefix). Repeat for more
- `--no-wait`: return as soon as the deployment is created; print its id and how to check on it
- `--timeout <duration>`: stop waiting for the deployment after this long: 90s, 15m, 2h; the deployment itself carries on (default: `15m`)

````text
Examples:
  camp apps import acme/web
  camp apps import acme/monorepo --app admin --root apps/admin --branch release --no-wait --json
  camp apps import acme/web --env-file .env.production --secret --dry-run
  camp apps import acme/web --build-command "npm run build:prod"
  camp apps import acme/web --detect --dry-run
  camp apps import acme/web --service postgres+vector --service bucket

Needs a project admin (or the owner) and the `deploy` scope. The repository must be one the server's GitHub app can see (`camp github repos` lists them); one it cannot see is exit 5 (not found), with the reason in --json. `camp github status` says whether GitHub is connected.
It creates the app and deploys the latest commit of the production branch to production, then follows the build as `deploy` does. The deployment records the commit (see `deployments get`). Later, `apps sync` deploys the branch's newest commit.
--env-file sets the file's variables (production and preview) in the same step, before the first build is queued, so the first build uses them; values are read from the file and never printed. Without --secret they are plain.
The project comes from --project, then CAMP_PROJECT; with neither, the only project you can see is used.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  7  the operation failed: a build, deploy or rollback did not succeed. A deploy that failed, was cancelled or was replaced all exit 7; the final event or `failure` tells which
  10  timed out: no answer in time, or a deploy that did not finish in time. The outcome is unknown, the work was not cancelled and may still be running: look at the state before repeating it
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp apps sync`

Deploy the latest commit of an app's production branch from GitHub

Usage: `camp apps sync [options]`

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)
- `--force`: deploy even when that commit is already live
- `--no-wait`: return as soon as the deployment is created; print its id and how to check on it
- `--timeout <duration>`: stop waiting for the deployment after this long: 90s, 15m, 2h; the deployment itself carries on (default: `15m`)

````text
Examples:
  camp apps sync
  camp apps sync --app web --force
  camp apps sync --app web --dry-run --json

For an app made with `apps import`. Needs the `deploy` scope. Asks GitHub for the newest commit of the production branch and deploys it. When that commit is already live it exits 11 (conflict, reason already_live) and changes nothing; --force deploys it again.
An app of uploaded folders is exit 11 too (reason not_github_source): use `deploy`. Which app: --app, else the one linked to this folder; at a terminal, else the project's only app.
The project comes from --project, then CAMP_PROJECT; with neither, the only project you can see is used.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  7  the operation failed: a build, deploy or rollback did not succeed. A deploy that failed, was cancelled or was replaced all exit 7; the final event or `failure` tells which
  10  timed out: no answer in time, or a deploy that did not finish in time. The outcome is unknown, the work was not cancelled and may still be running: look at the state before repeating it
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp apps delete`

Delete an app: stop it and remove its deployments and logs. Cannot be undone

Usage: `camp apps delete [options] <app>`

Arguments:

- `<app>`: app slug or id

Options:

- `--yes`: do not ask; required when there is no terminal (an agent, CI)

````text
Examples:
  camp apps delete web --dry-run
  camp apps delete web --yes

Needs the `delete` scope. Without a terminal it refuses unless --yes is given (exit 2); --dry-run lists what would be removed and never asks.
The project comes from --project, then CAMP_PROJECT; with neither, the only project you can see is used.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

### `camp env`

Environment variables of an app: list, set, import from a .env file, remove

Usage: `camp env [options] [command]`

#### `camp env list`

List the app's variables, by name

Usage: `camp env list [options]`

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)
- `--preview`: the preview environment (shared by all previews) instead of production
- `--shared`: an account-level shared variable instead of an app's own (the owner's; see below)
- `--projects <slugs>`: with --shared: the projects it is linked to, comma separated (replaces the current links)
- `--environments <list>`: with --shared: where it applies, production and/or preview, comma separated (default production)

````text
Examples:
  camp env list
  camp env list --preview --json

Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal it never guesses for a change. The project comes from --project, then CAMP_PROJECT.
Which environment: production, or --preview (every preview of the app shares one set).
A change takes effect on the next deploy; the running version is not touched.
With --shared the variable is account-level (the owner's): set once, linked to the projects named by --projects (comma separated slugs; it replaces the current links) and applied to production, preview or both (--environments production,preview; default production). Every app of a linked project gets it at its next deploy; an app's own variable of the same name wins. A shared secret's value is never shown again. --app, --project and --preview do not apply to it.
Needs at least the developer role. A plain value is shown. A secret shows `(secret, hidden)` unless the caller is an owner, a project admin, or holds the `secrets:read` scope, in which case its value is shown (and is in --json as `value`; hidden is `null`). Treat that output as secret.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp env set`

Set one variable: create it, or replace the one with that name. The value comes from standard input or --from-file

Usage: `camp env set [options] <key> [extra...]`

Arguments:

- `<key>`: the variable's name, for example DATABASE_URL
- `[extra...]`: not accepted: a value is never given on the command line

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)
- `--preview`: the preview environment (shared by all previews) instead of production
- `--shared`: an account-level shared variable instead of an app's own (the owner's; see below)
- `--projects <slugs>`: with --shared: the projects it is linked to, comma separated (replaces the current links)
- `--environments <list>`: with --shared: where it applies, production and/or preview, comma separated (default production)
- `--secret`: mark it secret: encrypted at rest, and its value shown only to those who may read secrets
- `--from-file <path>`: read the value from this file instead of standard input
- `--branch <name>`: with --preview: make it the value for the preview of this git branch only

````text
Examples:
  printf %s "$VALUE" | camp env set KEY --secret
  printf %s "$VALUE" | camp env set LOG_LEVEL --preview
  printf %s "$VALUE" | camp env set API_URL --preview --branch feature/x
  camp env set TLS_KEY --secret --from-file ./key.pem --dry-run

Values come in one way for every variable, secret or not: from standard input or from --from-file, never from the command line (a value on the command line lands in shell history and in the logs of anything that copies the command). Example: `printf %s "$VALUE" | camp env set KEY --secret`. Values are never printed back, and are hidden from errors and --debug output.
One line break at the end of the input is dropped (so `echo` works); use `printf %s` to be exact. `KEY=value` or a second argument is refused with a usage error (exit 2).
Leave --secret out to keep what the variable is now (a new one is plain). Replacing a secret needs no right to read it: the old value is never shown. Needs the `deploy` scope.
Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal it never guesses for a change. The project comes from --project, then CAMP_PROJECT.
Which environment: production, or --preview (every preview of the app shares one set).
A change takes effect on the next deploy; the running version is not touched.
With --shared the variable is account-level (the owner's): set once, linked to the projects named by --projects (comma separated slugs; it replaces the current links) and applied to production, preview or both (--environments production,preview; default production). Every app of a linked project gets it at its next deploy; an app's own variable of the same name wins. A shared secret's value is never shown again. --app, --project and --preview do not apply to it.
--branch <name> (with --preview): the variable is for the preview of that git branch only. A preview of the branch gets this value; other previews get the general preview value of the same name. The branch's own value wins when both exist.
--dry-run checks the value and shows what would change; nothing is saved.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp env import`

Set every variable in a .env file in one call: all are set, or none

Usage: `camp env import [options] <file>`

Arguments:

- `<file>`: a .env file: KEY=value lines, # comments, an `export ` prefix, quoted values

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)
- `--preview`: the preview environment (shared by all previews) instead of production
- `--shared`: an account-level shared variable instead of an app's own (the owner's; see below)
- `--projects <slugs>`: with --shared: the projects it is linked to, comma separated (replaces the current links)
- `--environments <list>`: with --shared: where it applies, production and/or preview, comma separated (default production)
- `--secret`: mark every variable in the file secret
- `--branch <name>`: with --preview: make them the values for the preview of this git branch only

````text
Examples:
  camp env import .env.production
  camp env import .env --secret --preview --dry-run

Reads KEY=value lines, blank lines, # comments, an `export ` prefix, "double quoted" values (with \n \" \\ escapes, possibly over several lines), 'single quoted' values (literal), and a trailing ` # comment` on an unquoted value. A name that appears twice keeps its last value. Sent as one call: if any variable is refused, none is set. Variables not in the file are kept. At most 500.
Without --secret the variables are plain, or keep what they are now if they exist. With --secret every one is a secret. Replacing a secret needs no right to read it. Needs the `deploy` scope.
The file's values are never printed, and a bad line is reported by its number only.
--branch <name> (with --preview): the variable is for the preview of that git branch only. A preview of the branch gets this value; other previews get the general preview value of the same name. The branch's own value wins when both exist.
Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal it never guesses for a change. The project comes from --project, then CAMP_PROJECT.
Which environment: production, or --preview (every preview of the app shares one set).
A change takes effect on the next deploy; the running version is not touched.
With --shared the variable is account-level (the owner's): set once, linked to the projects named by --projects (comma separated slugs; it replaces the current links) and applied to production, preview or both (--environments production,preview; default production). Every app of a linked project gets it at its next deploy; an app's own variable of the same name wins. A shared secret's value is never shown again. --app, --project and --preview do not apply to it.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp env rm`

Remove a variable (one that does not exist is not found, exit 5)

Usage: `camp env rm [options] <key>`

Arguments:

- `<key>`: the variable's name

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)
- `--preview`: the preview environment (shared by all previews) instead of production
- `--shared`: an account-level shared variable instead of an app's own (the owner's; see below)
- `--projects <slugs>`: with --shared: the projects it is linked to, comma separated (replaces the current links)
- `--environments <list>`: with --shared: where it applies, production and/or preview, comma separated (default production)
- `--yes`: do not ask first (a terminal asks you to type the name; with no terminal it never asks)
- `--branch <name>`: with --preview: remove the variable for this git branch (without it, the general one)

````text
Examples:
  camp env rm OLD_KEY
  camp env rm OLD_KEY --preview --yes
  camp env rm API_URL --preview --branch feature/x --yes
  camp env rm OLD_KEY --dry-run

Removing a variable cannot be undone (its value is gone). A terminal asks you to type the name; with no terminal, or with --json, it never asks and needs --yes (without it: usage error, exit 2). Removing a secret needs a project admin, the owner, or a token with `secrets:read`. Needs the `deploy` scope.
Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal it never guesses for a change. The project comes from --project, then CAMP_PROJECT.
Which environment: production, or --preview (every preview of the app shares one set).
A change takes effect on the next deploy; the running version is not touched.
With --shared the variable is account-level (the owner's): set once, linked to the projects named by --projects (comma separated slugs; it replaces the current links) and applied to production, preview or both (--environments production,preview; default production). Every app of a linked project gets it at its next deploy; an app's own variable of the same name wins. A shared secret's value is never shown again. --app, --project and --preview do not apply to it.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

### `camp domains`

Custom domains of an app: add one and see the DNS record to create, verify it, list, remove

Usage: `camp domains [options] [command]`

#### `camp domains add`

Add a custom domain to the app: shows the DNS record to create

Usage: `camp domains add [options] <name>`

Arguments:

- `<name>`: the domain, for example shop.example.com, or a wildcard such as *.example.com

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)
- `--redirect-to <name>`: redirect this name to another domain of the app instead of serving the app
- `--status <code>`: the redirect's status: 301, 302, 307, 308 (default 308)
- `--branch <name>`: serve this git branch's preview instead of production
- `--www <mode>`: for an apex or its www, add the other half too: apex-to-www, www-to-apex, both
- `--dns-record`: create the DNS record at the provider (the default when the name's zone is managed in Basecamp)
- `--no-dns-record`: do not create the DNS record
- `--replace-dns-record`: replace what the name already has at the provider (another A or AAAA, a CNAME) instead of leaving it

````text
Examples:
  camp domains add shop.example.com
  camp domains add shop.example.com --app web --dry-run
  camp domains add example.com --www apex-to-www
  camp domains add beta.example.com --branch develop
  camp domains add old.example.com --redirect-to example.com --status 301
  camp domains add "*.example.com"

Adds the name to the app's production environment (or, with --branch, to the preview of that git branch: it shows the branch's live version, follows each deploy of it and has no route while the branch has nothing live), as `pending`, and prints the DNS record to create at your DNS provider (an A record to the server's IPv4 address; for a subdomain on a server with a domain, a CNAME to the app's automatic address also works). Nothing is routed until `domains verify` finds the record.
For an app imported from GitHub, a --branch the repository does not have (and with no preview yet) is added all the same, with a warning: the branch may be created later.
A name serves one app on this server: adding one that another app has is refused (exit 11). An IP address and the server's own names (and a wildcard that would cover them) are refused (exit 6).
A wildcard such as "*.example.com" (quote it, so the shell leaves the star alone) serves the app on every name one label below example.com. It needs a wildcard DNS record (`*` at the DNS provider), each name gets a certificate on its first visit, and a domain added on its own wins over it. A wildcard can redirect (--redirect-to) but cannot be a redirect target, and has no www pair.
--redirect-to makes the name redirect (308 unless --status says otherwise, keeping the path and query) to another domain of the same app that serves it. The proxy answers it, the app is never reached. A domain of another app, the name itself, a redirecting domain and an unknown name are refused (exit 6).
When the name's zone is managed in Basecamp (a DNS connection holds it, `dns connect`), the DNS record is created at the provider as well: A to this server's IPv4 address, `*` for a wildcard, both names for --www. A record the zone already has with the right value is kept and left out when the domain is removed; one with another value, or a CNAME at the name, is reported and left unless --replace-dns-record (at a terminal it asks first, showing what is there). --no-dns-record skips it. A zone added at the provider since it was connected is found: the providers are asked again when the name is in none of the zones Basecamp knows. If the provider refuses, the domain is still added and the answer says so. Only the account owner changes DNS records.
--www adds an apex and its www together: apex-to-www makes the apex redirect to www (Vercel's default), www-to-apex the reverse, both serves the app on both. At a terminal, adding an apex or a www alone asks which; with no terminal it adds just the name.
Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal it never guesses for a change. The project comes from --project, then CAMP_PROJECT.
Needs a project admin (or the owner) and, for a token, the `domains` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp domains update`

Change what a domain does: redirect to another domain of the app, or serve the app again

Usage: `camp domains update [options] <name>`

Arguments:

- `<name>`: the domain

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)
- `--redirect-to <name>`: redirect to this other domain of the app
- `--serve`: stop redirecting: serve the app again
- `--branch <name>`: serve this git branch's preview
- `--production`: serve production again
- `--status <code>`: the redirect's status: 301, 302, 307, 308 (a new redirect gets 308)

````text
Examples:
  camp domains update www.example.com --redirect-to example.com
  camp domains update www.example.com --status 301
  camp domains update www.example.com --serve
  camp domains update beta.example.com --branch develop
  camp domains update beta.example.com --production

--branch serves a git branch's preview (its live version, followed on every deploy of the branch; protected as a preview address) and --production goes back to production. A redirect stays in the environment of its target, so a domain others redirect to cannot move without them (exit 6).
Makes the domain redirect to another domain of the same app (308 by default, keeping the path and query), or serve the app again with --serve. The target must serve the app: not the domain itself, not a redirecting domain, not another app's (exit 6). A domain that other domains redirect to cannot become a redirect: point them elsewhere first (exit 6). A verified domain changes at once.
Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal it never guesses for a change. The project comes from --project, then CAMP_PROJECT.
Needs a project admin (or the owner) and, for a token, the `domains` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp domains dns-check`

Show whether a connected DNS provider holds the name's zone and what is at the name now

Usage: `camp domains dns-check [options] <name>`

Arguments:

- `<name>`: the domain, added or not yet

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)
- `--www`: also check its apex or www half

````text
Examples:
  camp domains dns-check shop.example.com
  camp domains dns-check example.com --www

Reads the connected DNS providers (`dns connect`) and changes nothing. Each name is: managed here with no record (Basecamp can create it), managed with the record already right, managed with other records at the name (they are only replaced when asked), not managed (and why, for example a zone whose nameservers are elsewhere), or a provider that could not be asked.
When the name is in none of the zones Basecamp knows, the providers are asked again, so a zone added there since it was connected is found. Only the account owner reads DNS connections (exit 3 for anyone else).
Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal it never guesses for a change. The project comes from --project, then CAMP_PROJECT.
Needs a project admin (or the owner) and, for a token, the `domains` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp domains dns-record`

Create an added domain's DNS record at the connected provider that holds its zone

Usage: `camp domains dns-record [options] <name>`

Arguments:

- `<name>`: the domain

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)
- `--replace`: delete the other A, AAAA, CNAME or ALIAS records at the name first

````text
Examples:
  camp domains dns-record shop.example.com
  camp domains dns-record shop.example.com --replace --dry-run

For a domain added before its zone was connected, or one whose name had other records: creates its A record to this server at the provider and checks the domain right after. Other records at the name are reported and left unless --replace, which deletes them after the new record is made. A name no connected zone can change is refused (exit 11), with the record to create by hand. Only the account owner changes DNS.
Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal it never guesses for a change. The project comes from --project, then CAMP_PROJECT.
Needs a project admin (or the owner) and, for a token, the `domains` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp domains verify`

Check from the server that the name points at it, and start serving it

Usage: `camp domains verify [options] <name>`

Arguments:

- `<name>`: the domain

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)

````text
Examples:
  camp domains verify shop.example.com
  camp domains verify shop.example.com --json

Looks the name up from the server. If it points at the server, the domain becomes `verified`, serves the app's live version (and follows each deploy and rollback), and, on a server with a domain, gets its own certificate. The server also checks on its own (every minute for the first hour after a domain is added, then every 15 minutes for 14 days, then hourly; a verified domain hourly), so a pending domain verifies itself once its record is in place, and a verified one whose DNS moves shows as invalid configuration (it keeps serving) and is notified once (`domain.misconfigured`). If not, it stays pending and the answer says what DNS returned and what was expected: exit 0 either way, so look at `check.passed` in --json. Safe to repeat.
Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal it never guesses for a change. The project comes from --project, then CAMP_PROJECT.
Needs a project admin (or the owner) and, for a token, the `domains` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp domains list`

List custom domains: the app's, or every project's when no app is chosen

Usage: `camp domains list [options]`

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)

````text
Examples:
  camp domains list
  camp domains ls --project shop
  camp domains list --app web --json

With --app, or in a folder linked to an app, it lists that app's domains with the DNS record each needs. With neither it lists every domain on the projects you can see (--project narrows it to one): project, app, environment, DNS status, certificate state, where it redirects and the day it was added.
Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal it never guesses for a change. The project comes from --project, then CAMP_PROJECT.
Needs a project admin (or the owner) and, for a token, the `domains` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp domains rm`

Remove a custom domain: it stops answering at once

Usage: `camp domains rm [options] <name>`

Arguments:

- `<name>`: the domain

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)
- `--yes`: do not ask first (a terminal asks you to type the name; with no terminal it never asks)
- `--keep-dns-records`: leave the DNS records Basecamp made for the domain at the provider

````text
Examples:
  camp domains rm shop.example.com
  camp domains rm shop.example.com --yes
  camp domains rm shop.example.com --dry-run

Drops the route and the record of the domain. A terminal asks you to type the name; with no terminal, or with --json, it never asks and needs --yes (without it: usage error, exit 2). The DNS records Basecamp made for it at the provider (when its zone is managed here) are deleted too, and no others; one changed at the provider since is left, with a note. --keep-dns-records leaves them all. The certificate stays in the proxy's storage; that is harmless. A domain that other domains redirect to is refused with their names (exit 11): remove them, or change their redirect with `domains update`, first.
Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal it never guesses for a change. The project comes from --project, then CAMP_PROJECT.
Needs a project admin (or the owner) and, for a token, the `domains` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

### `camp cron`

Cron jobs of an app: the server calls a path of the live app on a schedule

Usage: `camp cron [options] [command]`

#### `camp cron list`

List the app's cron jobs with the next run and the latest outcome

Usage: `camp cron list [options]`

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)

````text
Examples:
  camp cron list
  camp cron list --app web --json

Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal it never guesses for a change. The project comes from --project, then CAMP_PROJECT.
Changing jobs needs the developer role and, for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp cron add`

Add a cron job: the schedule, then the path to call

Usage: `camp cron add [options] <schedule> <path>`

Arguments:

- `<schedule>`: five fields: minute hour day-of-month month day-of-week, for example "*/15 * * * *"
- `<path>`: the path to call with GET, for example /api/cron/cleanup

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)
- `--tz <zone>`: IANA time zone the schedule is read in (default UTC)
- `--timeout <seconds>`: how long a call may take, 1 to 300 (default 60)
- `--disabled`: create it turned off

````text
Examples:
  camp cron add "*/15 * * * *" /api/cron/cleanup
  camp cron add "0 9 * * 1-5" /api/report --tz Europe/London --timeout 120
  camp cron add "@daily" /api/daily --dry-run

On the schedule the server calls the path with GET on the app's live production version, with `Authorization: Bearer <CRON_SECRET>`. The app's first job makes its secret; it reaches the app with the next deploy. At most 20 jobs per app (exit 11 past that); a schedule or zone that cannot work is exit 6.
Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal it never guesses for a change. The project comes from --project, then CAMP_PROJECT.
Changing jobs needs the developer role and, for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp cron update`

Change a cron job's schedule, time zone, path or timeout, or turn it on or off

Usage: `camp cron update [options] <id>`

Arguments:

- `<id>`: the job id, crn_...

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)
- `--schedule <schedule>`: new schedule
- `--path <path>`: new path
- `--tz <zone>`: new time zone
- `--timeout <seconds>`: new timeout, 1 to 300
- `--enable`: turn it on
- `--disable`: turn it off

````text
Examples:
  camp cron update crn_... --schedule "0 * * * *"
  camp cron update crn_... --disable

Fields not given are kept. Changing the timing works out the next run from now. A job that comes from `vercel.json` is put back in step with the file by the next production deploy.
Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal it never guesses for a change. The project comes from --project, then CAMP_PROJECT.
Changing jobs needs the developer role and, for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp cron rm`

Delete a cron job and its run history

Usage: `camp cron rm [options] <id>`

Arguments:

- `<id>`: the job id, crn_...

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)
- `--yes`: do not ask first (a terminal asks you to type the id; with no terminal it never asks)

````text
Examples:
  camp cron rm crn_...
  camp cron rm crn_... --yes
  camp cron rm crn_... --dry-run

A terminal asks you to type the id; with no terminal, or with --json, it never asks and needs --yes (without it: usage error, exit 2).
Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal it never guesses for a change. The project comes from --project, then CAMP_PROJECT.
Changing jobs needs the developer role and, for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp cron run`

Call the job's path now, once, whether or not it is on

Usage: `camp cron run [options] <id>`

Arguments:

- `<id>`: the job id, crn_...

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)

````text
Examples:
  camp cron run crn_...
  camp cron run crn_... --dry-run

Answers at once with the run, `running` until the app answers. If the previous run is still going or the app has no live version, the run is recorded as `skipped` and says why.
Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal it never guesses for a change. The project comes from --project, then CAMP_PROJECT.
Changing jobs needs the developer role and, for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp cron runs`

A job's runs, newest first: time, outcome, status, duration

Usage: `camp cron runs [options] <id>`

Arguments:

- `<id>`: the job id, crn_...

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)
- `--limit <n>`: how many to show per page (1 to 100, default 50)
- `--cursor <cursor>`: continue after the `nextCursor` of an earlier page
- `--all`: follow the pages to the end and show everything

````text
Examples:
  camp cron runs crn_...
  camp cron runs crn_... --all --json

Runs are kept 30 days. `missed` means the server was not running when it was due; nothing is made up afterwards.
Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal it never guesses for a change. The project comes from --project, then CAMP_PROJECT.
Changing jobs needs the developer role and, for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp cron secret`

The app's CRON_SECRET: how it is used, and its value with --reveal

Usage: `camp cron secret [options]`

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)
- `--reveal`: print the value (needs a project admin, the owner, or a token with `secrets:read`; the view is recorded in the audit log)
- `--rotate`: make a new secret; it reaches the app with the next deploy

````text
Examples:
  camp cron secret
  camp cron secret --reveal
  camp cron secret --rotate --dry-run

Without --reveal the value is not printed. It is the same value the app reads from `CRON_SECRET`; a new one reaches the app with its next deploy, and until then the platform keeps sending the old one. Not found until the app has had a cron job. Needs a project admin, the owner, or `secrets:read`.
Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal it never guesses for a change. The project comes from --project, then CAMP_PROJECT.
Changing jobs needs the developer role and, for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

### `camp flags`

Feature flags: change what an app does without a deploy, for everyone, for some rules, or for a share of users

Usage: `camp flags [options] [command]`

#### `camp flags ls`

List the project's flags and what each does in production and preview

Usage: `camp flags ls [options]`

Options:

- `--archived`: include archived flags

````text
Examples:
  camp flags ls
  camp flags ls --archived --json

The project comes from --project, then CAMP_PROJECT. Reading needs a token with the `flags:read` scope; changing needs the developer role and `flags:write` (which also reads). Both are elevated scopes, off by default.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp flags create`

Create a flag, off in production and preview

Usage: `camp flags create [options] <slug>`

Arguments:

- `<slug>`: what the app asks for, for example new-checkout (lowercase letters, digits, dashes, underscores)

Options:

- `--type <type>`: one of boolean, string, number, json (default boolean)
- `--description <text>`: what the flag is for
- `--variant <name=value>`: a variant, repeatable; a boolean flag has off=false and on=true already
- `--off-variant <name>`: what it serves while off (default: the first variant)
- `--fallthrough <name>`: what it serves when on and no rule applies (default: the second variant)

````text
Examples:
  camp flags create new-checkout
  camp flags create plan-limit --type number --variant small=10 --variant large=100
  camp flags create banner --type string --variant none= --variant sale="50% off" --dry-run

A boolean flag gets the variants off (false) and on (true). A slug stays taken even after the flag is archived. At most 200 flags per project (exit 11 past that).
The project comes from --project, then CAMP_PROJECT. Reading needs a token with the `flags:read` scope; changing needs the developer role and `flags:write` (which also reads). Both are elevated scopes, off by default.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp flags get`

Show a flag: its variants and its settings in each environment

Usage: `camp flags get [options] <slug>`

Arguments:

- `<slug>`: the flag's slug or id

````text
Examples:
  camp flags get new-checkout
  camp flags get new-checkout --json

The project comes from --project, then CAMP_PROJECT. Reading needs a token with the `flags:read` scope; changing needs the developer role and `flags:write` (which also reads). Both are elevated scopes, off by default.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp flags set`

Turn a flag on or off in an environment, and choose what it serves while off and by default

Usage: `camp flags set [options] <slug>`

Arguments:

- `<slug>`: the flag's slug or id

Options:

- `--env <environment>`: the environment: production or preview
- `--on`: turn it on: apply its rules and rollout, else serve the fallthrough
- `--off`: turn it off: everyone gets the off variant
- `--off-variant <name>`: the variant served while off
- `--fallthrough <name>`: the variant served when on and no rule or rollout decides

````text
Examples:
  camp flags set new-checkout --env production --on
  camp flags set new-checkout --env preview --off
  camp flags set banner --env production --fallthrough sale

Fields not given are kept. An archived flag cannot be changed (exit 11).
The project comes from --project, then CAMP_PROJECT. Reading needs a token with the `flags:read` scope; changing needs the developer role and `flags:write` (which also reads). Both are elevated scopes, off by default.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp flags rule`

Targeting rules, tried in order: the first that matches decides what the caller gets

Usage: `camp flags rule [options] [command]`

##### `camp flags rule add`

Add a rule: when an attribute of the context matches, serve a variant

Usage: `camp flags rule add [options] <slug>`

Arguments:

- `<slug>`: the flag's slug or id

Options:

- `--env <environment>`: the environment: production or preview
- `--attribute <name>`: the context attribute to look at, for example plan (required)
- `--operator <operator>`: one of is, is_not, one_of, contains, starts_with, greater_than, less_than, semver_equal, semver_greater, semver_less (required)
- `--value <value>`: a value to compare with; repeat for one_of, contains and starts_with
- `--variant <name>`: the variant served when it matches (required)
- `--id <id>`: a name for the rule (default: made up)
- `--position <n>`: where in the order, 1 is first (default: last)

````text
Examples:
  camp flags rule add new-checkout --env production --attribute plan --operator one_of --value pro --value team --variant on
  camp flags rule add new-checkout --env production --attribute appVersion --operator semver_greater --value 2.0.0 --variant on --position 1

Values are compared as text; greater_than and less_than read numbers; semver_* read versions such as 1.4.0. A context that lacks the attribute matches nothing (except is_not). Rules are tried in order, then the rollout, then the fallthrough.
The project comes from --project, then CAMP_PROJECT. Reading needs a token with the `flags:read` scope; changing needs the developer role and `flags:write` (which also reads). Both are elevated scopes, off by default.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

##### `camp flags rule rm`

Remove a rule

Usage: `camp flags rule rm [options] <slug> <rule>`

Arguments:

- `<slug>`: the flag's slug or id
- `<rule>`: the rule's id, as `flags get` shows it

Options:

- `--env <environment>`: the environment: production or preview

````text
Examples:
  camp flags rule rm new-checkout r_1a2b3c4d --env production

The project comes from --project, then CAMP_PROJECT. Reading needs a token with the `flags:read` scope; changing needs the developer role and `flags:write` (which also reads). Both are elevated scopes, off by default.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp flags rollout`

Serve variants to a percentage of callers: the same caller always lands in the same share

Usage: `camp flags rollout [options] <slug>`

Arguments:

- `<slug>`: the flag's slug or id

Options:

- `--env <environment>`: the environment: production or preview
- `--split <variant=percent,...>`: for example on=30,off=70; the percentages add up to 100
- `--by <attribute>`: the context attribute that picks a caller's share (default userId)
- `--clear`: remove the rollout

````text
Examples:
  camp flags rollout new-checkout --env production --split on=10,off=90
  camp flags rollout new-checkout --env production --split on=50,off=50 --by orgId
  camp flags rollout new-checkout --env production --clear

A caller's share comes from a hash of the flag's slug and the value of the --by attribute (default userId), so it is stable, and a different flag shuffles callers differently. A context without that attribute gets the fallthrough.
The project comes from --project, then CAMP_PROJECT. Reading needs a token with the `flags:read` scope; changing needs the developer role and `flags:write` (which also reads). Both are elevated scopes, off by default.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp flags archive`

Archive a flag: apps stop receiving it and it can no longer be changed

Usage: `camp flags archive [options] <slug>`

Arguments:

- `<slug>`: the flag's slug or id

Options:

- `--undo`: bring an archived flag back, with the settings it had

````text
Examples:
  camp flags archive old-experiment
  camp flags archive old-experiment --undo
  camp flags archive old-experiment --dry-run

The slug stays taken.
The project comes from --project, then CAMP_PROJECT. Reading needs a token with the `flags:read` scope; changing needs the developer role and `flags:write` (which also reads). Both are elevated scopes, off by default.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp flags eval`

Say what flags serve for a context, and why

Usage: `camp flags eval [options] [slugs...]`

Arguments:

- `[slugs...]`: only these flags (default: all)

Options:

- `--env <environment>`: the environment: production or preview (default production)
- `--context <name=value>`: an attribute of the caller, repeatable, for example --context userId=u_1 --context plan=pro

````text
Examples:
  camp flags eval --env production --context userId=u_1 --context plan=pro
  camp flags eval new-checkout --context userId=u_2 --json

Runs the same evaluator an app's SDK runs on the same definitions, on the server. Changes nothing.
The project comes from --project, then CAMP_PROJECT. Reading needs a token with the `flags:read` scope; changing needs the developer role and `flags:write` (which also reads). Both are elevated scopes, off by default.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  2  usage error: unknown command, missing argument or bad flag
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

### `camp protection`

Deployment protection: ask visitors to sign in (members of the project) or type a shared password before previews, or previews and production, answer

Usage: `camp protection [options] [command]`

#### `camp protection show`

Show how the project is protected

Usage: `camp protection show [options]`

````text
Examples:
  camp protection show --project shop
  camp protection show --json

Showing it needs membership of the project. Changing it needs a project admin and, for a token, the `deploy` scope. The project comes from --project, then CAMP_PROJECT.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp protection set`

Change the project's protection

Usage: `camp protection set [options]`

Options:

- `--mode <mode>`: off, previews, all: nothing, every preview address, or previews and production (custom domains included)
- `--method <method>`: signin or password: a member of the project signs in to Basecamp, or one shared password
- `--password-stdin`: read the shared password (8 to 128 characters) from standard input, so it stays out of the shell history and the process list

````text
Examples:
  camp protection set --mode previews --method signin
  camp protection set --mode all --method signin --dry-run
  printf '%s' "$PASSWORD" | camp protection set --mode previews --method password --password-stdin
  camp protection set --mode off

New projects start with previews protected by sign-in; projects from before it are off. `all` also covers production and its custom domains, so anything that calls the app without a browser (a webhook, an outside health check) is turned away.
Changing the method or the password signs everyone out of the protected addresses. Refused (exit 11) when the server was installed before protection existed: upgrade it first.
Showing it needs membership of the project. Changing it needs a project admin and, for a token, the `deploy` scope. The project comes from --project, then CAMP_PROJECT.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

### `camp firewall`

A project's firewall: ordered rules, an IP block list and attack challenge mode, in front of every address of its apps

Usage: `camp firewall [options] [command]`

#### `camp firewall show`

Show the rules in the order they run, the block list and whether attack challenge mode is on

Usage: `camp firewall show [options]`

````text
Examples:
  camp firewall show
  camp firewall show --json

The project comes from --project, then CAMP_PROJECT. Reading needs a token with the `deploy` scope; changing needs the project admin role. A server installed before the edge gate cannot switch anything on until it is upgraded (exit 11).

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp firewall rules`

The rules: the first whose conditions all hold decides

Usage: `camp firewall rules [options] [command]`

##### `camp firewall rules add`

Add a rule

Usage: `camp firewall rules add [options] <name>`

Arguments:

- `<name>`: what the rule is for

Options:

- `--action <action>`: deny, allow, challenge, rate_limit (required)
- `--when <condition>`: a condition, repeatable (all must hold): "<field> <operator> <values>" such as "country is NL,DE"; none: every request
- `--position <n>`: where in the order, 1 is first (default: last)
- `--off`: add it switched off
- `--requests <n>`: rate limit: requests one address may make in a window
- `--window <seconds>`: rate limit: the window, in seconds

````text
Examples:
  camp firewall rules add "block Germany" --action deny --when "country is DE"
  camp firewall rules add "slow the API" --action rate_limit --when "path starts_with /api" --requests 100 --window 60
  camp firewall rules add "office" --action allow --when "ip is 203.0.113.0/24" --position 1
  camp firewall rules add "check logins" --action challenge --when "path is /login" --when "method is POST"

Fields: ip, country, path, method, host, user_agent. Operators: is, is not (none of the values), starts_with, ends_with, contains (not every field takes every one; the error says). Several values after the operator are any-of, comma separated. An ip value is an address or a range such as 203.0.113.0/24; a country is a two-letter code.
Actions: deny (403), allow (let through and skip the rest, attack challenge mode included), challenge (a proof-of-work page; a pass lasts an hour), rate_limit (past --requests per --window seconds from one address: 429 with Retry-After). At most 100 rules.
The project comes from --project, then CAMP_PROJECT. Reading needs a token with the `deploy` scope; changing needs the project admin role. A server installed before the edge gate cannot switch anything on until it is upgraded (exit 11).

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

##### `camp firewall rules set`

Change a rule: its name, action, conditions or limit, or switch it off or on

Usage: `camp firewall rules set [options] <rule>`

Arguments:

- `<rule>`: the rule's id, name or position

Options:

- `--rename <name>`: a new name
- `--action <action>`: deny, allow, challenge, rate_limit
- `--when <condition>`: replace the conditions with these (repeatable)
- `--enable`: switch it on
- `--disable`: switch it off
- `--requests <n>`: rate limit: requests one address may make in a window
- `--window <seconds>`: rate limit: the window, in seconds

````text
Examples:
  camp firewall rules set "block Germany" --disable
  camp firewall rules set 2 --when "country is DE,FR"
  camp firewall rules set "slow the API" --requests 50 --window 60

Fields not given are kept; --when replaces all the conditions. Changing a rule to another action drops its limit; changing one to rate_limit needs --requests and --window. The project comes from --project, then CAMP_PROJECT. Reading needs a token with the `deploy` scope; changing needs the project admin role. A server installed before the edge gate cannot switch anything on until it is upgraded (exit 11).

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

##### `camp firewall rules move`

Move a rule to another position (1 runs first)

Usage: `camp firewall rules move [options] <rule>`

Arguments:

- `<rule>`: the rule's id, name or position

Options:

- `--to <position>`: the new position, 1 is first (required)

````text
Examples:
  camp firewall rules move "office" --to 1

The project comes from --project, then CAMP_PROJECT. Reading needs a token with the `deploy` scope; changing needs the project admin role. A server installed before the edge gate cannot switch anything on until it is upgraded (exit 11).

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

##### `camp firewall rules rm`

Delete a rule

Usage: `camp firewall rules rm [options] <rule>`

Arguments:

- `<rule>`: the rule's id, name or position

Options:

- `--yes`: do not ask first (with no terminal it never asks)

````text
Examples:
  camp firewall rules rm "block Germany" --yes
  camp firewall rules rm 3 --dry-run

The project comes from --project, then CAMP_PROJECT. Reading needs a token with the `deploy` scope; changing needs the project admin role. A server installed before the edge gate cannot switch anything on until it is upgraded (exit 11).

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp firewall block`

The IP block list: addresses and ranges that are always answered 403, before any rule

Usage: `camp firewall block [options] [command]`

##### `camp firewall block add`

Block an IP address or a range

Usage: `camp firewall block add [options] <ip>`

Arguments:

- `<ip>`: an address or a range in CIDR form, for example 203.0.113.0/24 or 2001:db8::/32

Options:

- `--note <text>`: why

````text
Examples:
  camp firewall block add 203.0.113.9
  camp firewall block add 198.51.100.0/24 --note "scanner"

At most 1000 entries. The project comes from --project, then CAMP_PROJECT. Reading needs a token with the `deploy` scope; changing needs the project admin role. A server installed before the edge gate cannot switch anything on until it is upgraded (exit 11).

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

##### `camp firewall block rm`

Take an address or a range off the block list

Usage: `camp firewall block rm [options] <ip>`

Arguments:

- `<ip>`: the address or range, or the entry's id

````text
Examples:
  camp firewall block rm 203.0.113.9

The project comes from --project, then CAMP_PROJECT. Reading needs a token with the `deploy` scope; changing needs the project admin role. A server installed before the edge gate cannot switch anything on until it is upgraded (exit 11).

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp firewall attack`

Attack challenge mode: every visitor answers a proof-of-work page first (a pass lasts an hour)

Usage: `camp firewall attack [options] <state>`

Arguments:

- `<state>`: on or off

````text
Examples:
  camp firewall attack on
  camp firewall attack off

The project comes from --project, then CAMP_PROJECT. Reading needs a token with the `deploy` scope; changing needs the project admin role. A server installed before the edge gate cannot switch anything on until it is upgraded (exit 11).

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp firewall traffic`

What the firewall did: counts of denied, allowed, challenged and rate-limited requests, and by what decided

Usage: `camp firewall traffic [options]`

Options:

- `--range <range>`: 1h, 24h, 7d (default 24h)

````text
Examples:
  camp firewall traffic
  camp firewall traffic --range 7d --json

Counted by the minute and kept 7 days; the last few seconds may not be in yet. Requests that pass with nothing deciding are not counted (see `camp metrics`). The project comes from --project, then CAMP_PROJECT. Reading needs a token with the `deploy` scope; changing needs the project admin role. A server installed before the edge gate cannot switch anything on until it is upgraded (exit 11).

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

### `camp rollout`

Rolling releases: send a production deploy out in stages, hold, promote or abort it

Usage: `camp rollout [options] [command]`

#### `camp rollout list`

List the app's releases, newest first

Usage: `camp rollout list [options]`

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)

````text
Examples:
  camp rollout list
  camp rollout list --app web --json

Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal a change never guesses. The project comes from --project, then CAMP_PROJECT.
Reading needs any role. Changing settings and holding, resuming, promoting or aborting need the admin role and, for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp rollout settings`

Show the app's rolling release settings, or change them

Usage: `camp rollout settings [options]`

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)
- `--enable`: release production deploys in stages
- `--disable`: switch all traffic at once, as before
- `--auto`: each stage moves on by itself after its wait
- `--manual`: a release waits at its first stage until promoted
- `--stages <stages>`: the stages as <percent>:<minutes>, comma separated, rising; the release completes after the last (for example 10:5,50:5)

````text
Examples:
  camp rollout settings
  camp rollout settings --enable --stages 10:5,50:10
  camp rollout settings --manual --dry-run

Applies to the next production deploy. While a release runs, both versions serve: each visitor stays on one (a cookie). If the new version's 5xx rate is over 5% with at least 20 requests in a stage, it rolls back by itself; that needs the access log (request metrics) on.
Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal a change never guesses. The project comes from --project, then CAMP_PROJECT.
Reading needs any role. Changing settings and holding, resuming, promoting or aborting need the admin role and, for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp rollout hold`

Hold the release where it is: both versions keep their share and the stage stops advancing (the 5xx rule still applies)

Usage: `camp rollout hold [options] [id]`

Arguments:

- `[id]`: the release id, rol_... (default: the app's running release)

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)

````text
Examples:
  camp rollout hold
  camp rollout hold rol_... --dry-run

Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal a change never guesses. The project comes from --project, then CAMP_PROJECT.
Reading needs any role. Changing settings and holding, resuming, promoting or aborting need the admin role and, for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp rollout resume`

Resume a held release: the current stage's wait starts again

Usage: `camp rollout resume [options] [id]`

Arguments:

- `[id]`: the release id, rol_... (default: the app's running release)

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)

````text
Examples:
  camp rollout resume

Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal a change never guesses. The project comes from --project, then CAMP_PROJECT.
Reading needs any role. Changing settings and holding, resuming, promoting or aborting need the admin role and, for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp rollout promote`

Move the release to its next stage (the last one ends it), or send everyone to the new version now with --complete

Usage: `camp rollout promote [options] [id]`

Arguments:

- `[id]`: the release id, rol_... (default: the app's running release)

Options:

- `--complete`: skip the stages left: everyone goes to the new version and the old one stops
- `--app <app>`: app slug or id (default: the app linked to this folder)

````text
Examples:
  camp rollout promote
  camp rollout promote --complete

Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal a change never guesses. The project comes from --project, then CAMP_PROJECT.
Reading needs any role. Changing settings and holding, resuming, promoting or aborting need the admin role and, for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp rollout abort`

Abort the release: everyone goes back to the old version and the new one stops

Usage: `camp rollout abort [options] [id]`

Arguments:

- `[id]`: the release id, rol_... (default: the app's running release)

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)

````text
Examples:
  camp rollout abort
  camp rollout abort --dry-run

Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal a change never guesses. The project comes from --project, then CAMP_PROJECT.
Reading needs any role. Changing settings and holding, resuming, promoting or aborting need the admin role and, for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

## Data

### `camp db`

Databases of the account: create a Postgres or a Redis, connect it to apps in any project, see how to connect

Usage: `camp db [options] [command]`

#### `camp db list`

List the account's databases with their status and the projects and apps they are connected to (you see those connected to your projects)

Usage: `camp db list [options]`

````text
Examples:
  camp db list
  camp db list --json

Databases belong to the account, so no project is needed; --project (or CAMP_PROJECT) only names the project of an app given by its slug, or narrows `list` to one project.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp db create`

Create a database in the account: its own container and volume on a private network, not reachable from the internet

Usage: `camp db create [options] <name>`

Arguments:

- `<name>`: what to call it; the slug made from it is also the host name apps use

Options:

- `--kind <kind>`: postgres or redis (default: `postgres`)
- `--major <n>`: the major: Postgres 16, 17, 18 (default 18), Redis 9 (default 9, runs Valkey)
- `--memory <mib>`: memory limit in MiB, 128 to 16384 (default 256, Redis 128)
- `--extension <name>`: Postgres only: create it with an extension, vector (pgvector). Cannot be added or removed later

````text
Examples:
  camp db create main
  camp db create analytics --major 17 --memory 512
  camp db create sessions --kind redis
  camp db create embeddings --extension vector
  camp db create main --dry-run

It is created in the background (`creating`, then `running`; `failed` says why). Nothing can reach it from outside the server unless the owner turns on public access.
Databases belong to the account, so no project is needed; --project (or CAMP_PROJECT) only names the project of an app given by its slug, or narrows `list` to one project. Creating, changing, restarting and deleting need the owner; connecting and disconnecting need a developer of the app's project. For a token: the `deploy` scope, and `delete` to delete.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp db get`

One database: status, the apps it is connected to and, if you may read secrets, the connection string

Usage: `camp db get [options] <name>`

Arguments:

- `<name>`: the database's slug or id

````text
Examples:
  camp db get main
  camp db get main --json

Without the right to read secrets, `connection` is null. Databases belong to the account, so no project is needed; --project (or CAMP_PROJECT) only names the project of an app given by its slug, or narrows `list` to one project.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp db update`

Change a database's memory limit (it restarts)

Usage: `camp db update [options] <name>`

Arguments:

- `<name>`: the database's slug or id

Options:

- `--memory <mib>`: the new limit in MiB (required)

````text
Examples:
  camp db update main --memory 512

Databases belong to the account, so no project is needed; --project (or CAMP_PROJECT) only names the project of an app given by its slug, or narrows `list` to one project. Creating, changing, restarting and deleting need the owner; connecting and disconnecting need a developer of the app's project. For a token: the `deploy` scope, and `delete` to delete.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp db restart`

Restart a database: its container is recreated on the same volume

Usage: `camp db restart [options] <name>`

Arguments:

- `<name>`: the database's slug or id

````text
Examples:
  camp db restart main

Also takes a database that `failed` back to creating. Databases belong to the account, so no project is needed; --project (or CAMP_PROJECT) only names the project of an app given by its slug, or narrows `list` to one project. Creating, changing, restarting and deleting need the owner; connecting and disconnecting need a developer of the app's project. For a token: the `deploy` scope, and `delete` to delete.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp db rm`

Delete a database and all its data

Usage: `camp db rm [options] <name>`

Arguments:

- `<name>`: the database's slug or id

Options:

- `--yes`: do not ask first (a terminal asks you to type the name; with no terminal it never asks)

````text
Examples:
  camp db rm main
  camp db rm main --yes
  camp db rm main --dry-run

Cannot be undone, and there is no backup unless one was made. A terminal asks you to type the name; with no terminal, or with --json, it never asks and needs --yes (without it: usage error, exit 2). The dry run names what would be lost.
Databases belong to the account, so no project is needed; --project (or CAMP_PROJECT) only names the project of an app given by its slug, or narrows `list` to one project. Creating, changing, restarting and deleting need the owner; connecting and disconnecting need a developer of the app's project. For a token: the `deploy` scope, and `delete` to delete.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp db attach`

Connect a database to an app in any project: it gets the connection string (as DATABASE_URL, or --as), from its next deploy

Usage: `camp db attach [options] <name>`

Arguments:

- `<name>`: the database's slug or id

Options:

- `--app <app>`: the app's id, or its slug with --project (required)
- `--as <variable>`: the variable to inject (default DATABASE_URL)
- `--environments <list>`: production, preview or both, separated by a comma (default both)
- `--not-secret`: inject the connection string as a plain variable instead of a secret

````text
Examples:
  camp db attach main --app web --project shop
  camp db attach analytics --app app_... --as ANALYTICS_URL --environments production

The connection string is a secret variable of the app (--not-secret makes it plain): the environments named get it (both unless --environments), the app's builds do not. A variable you set yourself with the same name wins. One database may be attached to several apps, and an app may have several databases under different names.
Databases belong to the account, so no project is needed; --project (or CAMP_PROJECT) only names the project of an app given by its slug, or narrows `list` to one project. Creating, changing, restarting and deleting need the owner; connecting and disconnecting need a developer of the app's project. For a token: the `deploy` scope, and `delete` to delete.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp db detach`

Take the connection string away from an app, from its next deploy; the data stays

Usage: `camp db detach [options] <name>`

Arguments:

- `<name>`: the database's slug or id

Options:

- `--app <app>`: the app's id, or its slug with --project (required)

````text
Examples:
  camp db detach main --app web --project shop

Databases belong to the account, so no project is needed; --project (or CAMP_PROJECT) only names the project of an app given by its slug, or narrows `list` to one project. Creating, changing, restarting and deleting need the owner; connecting and disconnecting need a developer of the app's project. For a token: the `deploy` scope, and `delete` to delete.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp db public`

Turn public access on or off (owner only): publish the port on the server, TLS required

Usage: `camp db public [options] <name>`

Arguments:

- `<name>`: the database's slug or id

Options:

- `--on`: publish the port
- `--off`: unpublish it

````text
Examples:
  camp db public main --on
  camp db public main --off

On: the port is published at a random high port of the server; from outside only TLS connections are accepted (the string says sslmode=require, the certificate is self-signed). Only the owner may turn it on (a token needs `secrets:read` too).
Databases belong to the account, so no project is needed; --project (or CAMP_PROJECT) only names the project of an app given by its slug, or narrows `list` to one project.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp db restore`

Restore a database from one of its backups: the dump replaces what the database holds (one transaction)

Usage: `camp db restore [options] <name>`

Arguments:

- `<name>`: the database's slug or id

Options:

- `--backup <id>`: the backup to restore (bak_...): `camp backups list --service <svc_id>` lists a database's own (required)
- `--yes`: do not ask first (with no terminal it never asks)

````text
Examples:
  camp db restore main --backup bak_...
  camp db restore main --backup bak_... --dry-run
  camp db restore main --backup bak_... --yes

Data written since the backup is lost for the tables the backup has; the dry run says so. If the restore fails, nothing changes. Connected apps keep running. A terminal asks you to type the name; with no terminal it needs --yes. Needs the owner or a project admin of a connected project (a token: the `deploy` scope).
Databases belong to the account, so no project is needed; --project (or CAMP_PROJECT) only names the project of an app given by its slug, or narrows `list` to one project.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp db psql`

How to open a psql session on a Postgres database from your machine (not for Redis)

Usage: `camp db psql [options] <name>`

Arguments:

- `<name>`: the database's slug or id

````text
Examples:
  camp db psql main

Prints the command; it does not run it, because the server has no way to open a session for you. Only a database with public access on has an address outside the server.
Databases belong to the account, so no project is needed; --project (or CAMP_PROJECT) only names the project of an app given by its slug, or narrows `list` to one project.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

### `camp buckets`

Buckets of the account: file storage with an S3 API, connected to apps in any project

Usage: `camp buckets [options] [command]`

#### `camp buckets list`

List the account's buckets with their status and the projects and apps they are connected to (you see those connected to your projects)

Usage: `camp buckets list [options]`

````text
Examples:
  camp buckets list
  camp buckets list --json

Buckets belong to the account, so no project is needed; --project (or CAMP_PROJECT) only names the project of an app given by its slug, or narrows `list` to one project.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp buckets create`

Create a bucket: private unless --public, reachable with access keys or signed URLs

Usage: `camp buckets create [options] <name>`

Arguments:

- `<name>`: lowercase letters, digits and dashes; unique in the account

Options:

- `--public`: make every object readable by anyone at its public address
- `--max-size <mib>`: the most it may hold, in MiB (default: no limit)

````text
Examples:
  camp buckets create uploads
  camp buckets create assets --public --max-size 500
  camp buckets create uploads --dry-run

It is created in the background (`creating`, then `running`; `failed` says why). A public bucket's objects can be read by anyone who knows their address.
Buckets belong to the account, so no project is needed; --project (or CAMP_PROJECT) only names the project of an app given by its slug, or narrows `list` to one project. Creating, changing and deleting need the owner; connecting and disconnecting need a developer of the app's project. For a token: the `deploy` scope, and `delete` to delete.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp buckets get`

One bucket: status, endpoint, region, what it holds, the apps it is connected to and, if you may read secrets, their access keys

Usage: `camp buckets get [options] <name>`

Arguments:

- `<name>`: the bucket's name or id

````text
Examples:
  camp buckets get uploads
  camp buckets get uploads --json

Without the right to read secrets, `credentials` is null. Buckets belong to the account, so no project is needed; --project (or CAMP_PROJECT) only names the project of an app given by its slug, or narrows `list` to one project.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp buckets update`

Make a bucket public or private, or change its size limit

Usage: `camp buckets update [options] <name>`

Arguments:

- `<name>`: the bucket's name or id

Options:

- `--public`: make every object readable by anyone
- `--private`: close it again
- `--max-size <mib>`: the new limit in MiB
- `--no-limit`: remove the size limit

````text
Examples:
  camp buckets update uploads --public
  camp buckets update uploads --max-size 2000
  camp buckets update uploads --no-limit

Public is all or nothing for the whole bucket, there is no listing, and private again closes it at once.
Buckets belong to the account, so no project is needed; --project (or CAMP_PROJECT) only names the project of an app given by its slug, or narrows `list` to one project. Creating, changing and deleting need the owner; connecting and disconnecting need a developer of the app's project. For a token: the `deploy` scope, and `delete` to delete.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp buckets rm`

Delete a bucket and every object in it

Usage: `camp buckets rm [options] <name>`

Arguments:

- `<name>`: the bucket's name or id

Options:

- `--force`: delete even though apps are connected (their keys stop working at once)
- `--yes`: do not ask first (a terminal asks you to type the name; with no terminal it never asks)

````text
Examples:
  camp buckets rm uploads
  camp buckets rm uploads --force --yes
  camp buckets rm uploads --dry-run

Cannot be undone, and there is no copy unless a backup was made. Refused while apps are connected unless --force. A terminal asks you to type the name; with no terminal, or with --json, it never asks and needs --yes (without it: usage error, exit 2). The dry run names how many objects and how much data would be lost.
Buckets belong to the account, so no project is needed; --project (or CAMP_PROJECT) only names the project of an app given by its slug, or narrows `list` to one project. Creating, changing and deleting need the owner; connecting and disconnecting need a developer of the app's project. For a token: the `deploy` scope, and `delete` to delete.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp buckets attach`

Connect a bucket to an app in any project: an access key and the S3_* variables, from its next deploy

Usage: `camp buckets attach [options] <name>`

Arguments:

- `<name>`: the bucket's name or id

Options:

- `--app <app>`: the app's id, or its slug with --project (required)
- `--as <prefix>`: what the variables start with (default S3, giving S3_ENDPOINT, S3_BUCKET, ...)
- `--environments <list>`: production, preview or both, separated by a comma (default both)
- `--not-secret`: inject the endpoint, region and bucket name as plain variables instead of secrets (the keys always are secrets)

````text
Examples:
  camp buckets attach uploads --app web --project shop
  camp buckets attach media --app app_... --as MEDIA --environments production

The endpoint is the public one (https://s3.<your domain>), path style, region garage, so a URL the app signs works in a browser too. The `AWS_*` variables are added only with the default prefix and only when the app sets none of its own. A variable you set yourself wins. The bucket's CORS rule is set to the app's addresses. An app may have several buckets under different prefixes.
Buckets belong to the account, so no project is needed; --project (or CAMP_PROJECT) only names the project of an app given by its slug, or narrows `list` to one project. Creating, changing and deleting need the owner; connecting and disconnecting need a developer of the app's project. For a token: the `deploy` scope, and `delete` to delete.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp buckets detach`

Delete the app's access key and take the variables away from its next deploy; the objects stay

Usage: `camp buckets detach [options] <name>`

Arguments:

- `<name>`: the bucket's name or id

Options:

- `--app <app>`: the app's id, or its slug with --project (required)

````text
Examples:
  camp buckets detach uploads --app web --project shop

The running version of the app loses access at once, because its key is deleted. Buckets belong to the account, so no project is needed; --project (or CAMP_PROJECT) only names the project of an app given by its slug, or narrows `list` to one project. Creating, changing and deleting need the owner; connecting and disconnecting need a developer of the app's project. For a token: the `deploy` scope, and `delete` to delete.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

### `camp backups`

Backups of the platform's database and every Postgres database: list, run, delete, schedule, off-server copy (owner only)

Usage: `camp backups [options] [command]`

#### `camp backups list`

List backups, newest first

Usage: `camp backups list [options]`

Options:

- `--kind <kind>`: platform, service, buckets or sources
- `--service <id>`: only this database's (svc_...)
- `--status <status>`: running, succeeded or failed
- `--limit <n>`: how many to show per page (1 to 100, default 50)
- `--cursor <cursor>`: continue after the `nextCursor` of an earlier page
- `--all`: follow the pages to the end and show everything

````text
Examples:
  camp backups list
  camp backups list --kind service --status failed

Only the owner may use backups. For a token: the `deploy` scope, and `delete` to delete a backup.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  6  validation: the request is not valid; fix the input and run it again
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp backups run`

Back up now: the platform's database and every Postgres database, or one

Usage: `camp backups run [options] [target]`

Arguments:

- `[target]`: `platform`, `buckets`, `sources`, or a database as project/database; leave out for all

````text
Examples:
  camp backups run
  camp backups run platform
  camp backups run shop/main

The platform's database and each Postgres database are also backed up every day at the time in `backups settings` (03:00 by default), without being asked. Redis services are not backed up.
Only the owner may use backups. For a token: the `deploy` scope, and `delete` to delete a backup.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp backups get`

One backup: when, how big, where the file is, and whether the off-server copy worked

Usage: `camp backups get [options] <id>`

Arguments:

- `<id>`: the backup's id (bak_...)

````text
Examples:
  camp backups get bak_...

Only the owner may use backups. For a token: the `deploy` scope, and `delete` to delete a backup.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp backups rm`

Delete a backup's file and record (the off-server copy stays)

Usage: `camp backups rm [options] <id>`

Arguments:

- `<id>`: the backup's id (bak_...)

Options:

- `--yes`: do not ask first (with no terminal it never asks)

````text
Examples:
  camp backups rm bak_... --yes
  camp backups rm bak_... --dry-run

Only the owner may use backups. For a token: the `deploy` scope, and `delete` to delete a backup.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp backups settings`

Show or change when backups run, how many are kept, and the off-server S3 copy

Usage: `camp backups settings [options]`

Options:

- `--daily-at <HH:MM>`: time of day, server time (default 03:00)
- `--keep-daily <n>`: daily backups kept per target (default 7)
- `--keep-weekly <n>`: weekly backups kept per target, from the ones older than the dailies (default 4)
- `--s3-endpoint <url>`: an S3-compatible endpoint, for example https://s3.eu-central-1.amazonaws.com
- `--s3-region <region>`: its region (default us-east-1)
- `--s3-bucket <name>`: the bucket
- `--s3-access-key <id>`: the access key id
- `--s3-secret-stdin`: read the secret access key from standard input (it is never a flag, so it stays out of shell history and process lists)
- `--s3-prefix <prefix>`: put every object under this prefix, for example nomad/server-one
- `--no-s3`: remove the off-server copy

````text
Examples:
  camp backups settings
  camp backups settings --daily-at 04:30 --keep-daily 14
  printf '%s' "$SECRET" | camp backups settings --s3-endpoint https://s3.example.com --s3-bucket my-backups --s3-access-key AKIA... --s3-secret-stdin
  camp backups settings --no-s3

With no flags it shows the settings. The secret key is saved encrypted and never shown again; leave --s3-secret-stdin out to keep the saved one.
Only the owner may use backups. For a token: the `deploy` scope, and `delete` to delete a backup.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  6  validation: the request is not valid; fix the input and run it again
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp backups test-target`

Write a small object to the off-server bucket and delete it again, to check the settings work

Usage: `camp backups test-target [options]`

````text
Examples:
  camp backups test-target

Only the owner may use backups. For a token: the `deploy` scope, and `delete` to delete a backup.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
  7  the operation failed: a build, deploy or rollback did not succeed. A deploy that failed, was cancelled or was replaced all exit 7; the final event or `failure` tells which
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

## People and access

### `camp users`

Everyone with a login (owner only): list them, remove one

Usage: `camp users [options] [command]`

#### `camp users list`

List everyone with a login, with their projects and roles

Usage: `camp users list [options]`

````text
Examples:
  camp users list
  camp users list --json

Owner only. A token needs the elevated scope members:manage and must not be limited to projects.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp users rm`

Remove a user: their sessions and tokens stop working at once and their memberships go

Usage: `camp users rm [options] <user>`

Arguments:

- `<user>`: their email or user id

Options:

- `--yes`: do not ask first (a terminal asks you to type the email; with no terminal it never asks)

````text
Examples:
  camp users rm alice@example.com --yes
  camp users rm alice@example.com --dry-run

The owner cannot be removed (exit 11). With no terminal, or with --json, it never asks and needs --yes.
Owner only. A token needs the elevated scope members:manage and must not be limited to projects.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

### `camp members`

A project's members: list who is in it, change a role, remove someone

Usage: `camp members [options] [command]`

#### `camp members list`

List the project's members with their role

Usage: `camp members list [options]`

````text
Examples:
  camp members list --project shop
  camp members list --json

Any member may list. Changing a role or removing someone needs a project admin or the owner, and an admin manages developers and viewers only (making, changing or removing an admin is the owner's). A token needs the elevated scope members:manage. The change applies from the person's next request; their sessions and other projects are not touched.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp members set`

Change a member's role on the project

Usage: `camp members set [options] <user> <role>`

Arguments:

- `<user>`: the member's email or user id
- `<role>`: admin, developer, viewer

````text
Examples:
  camp members set alice@example.com viewer --project shop
  camp members set alice@example.com admin --project shop --dry-run

Any member may list. Changing a role or removing someone needs a project admin or the owner, and an admin manages developers and viewers only (making, changing or removing an admin is the owner's). A token needs the elevated scope members:manage. The change applies from the person's next request; their sessions and other projects are not touched.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp members rm`

Remove a member from the project: they lose it from their next request

Usage: `camp members rm [options] <user>`

Arguments:

- `<user>`: the member's email or user id

Options:

- `--yes`: do not ask first (a terminal asks you to type the email; with no terminal it never asks)

````text
Examples:
  camp members rm alice@example.com --project shop --yes
  camp members rm alice@example.com --project shop --dry-run

With no terminal, or with --json, it never asks and needs --yes (without it: usage error, exit 2).
Any member may list. Changing a role or removing someone needs a project admin or the owner, and an admin manages developers and viewers only (making, changing or removing an admin is the owner's). A token needs the elevated scope members:manage. The change applies from the person's next request; their sessions and other projects are not touched.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

### `camp invites`

Invite people: make an invite link, list the ones waiting, revoke one

Usage: `camp invites [options] [command]`

#### `camp invites create`

Invite someone by email, with a role on one or more projects. Prints the link once

Usage: `camp invites create [options] <email>`

Arguments:

- `<email>`: who to invite

Options:

- `--role <role>`: their role on the --project project: admin, developer, viewer
- `--on <project=role>`: a project and the role on it, for example shop=developer; repeat for several projects

````text
Examples:
  camp invites create alice@example.com --project shop --role developer
  camp invites create bob@example.com --on shop=viewer --on blog=developer --json

The owner may invite to any project as any role; a project admin only to their own projects, as developer or viewer. A token needs the elevated scope members:manage (off by default). A link works once and expires in 7 days.
The link is in the output once (in --json, the `link` field). If the email already has a login here, opening the link asks for that login's password and adds the projects to it.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp invites list`

List the invites still waiting that you may manage. Their links are not shown again

Usage: `camp invites list [options]`

````text
Examples:
  camp invites list
  camp invites list --json

The owner sees every invite; a project admin sees those that name only projects they administer. The owner may invite to any project as any role; a project admin only to their own projects, as developer or viewer. A token needs the elevated scope members:manage (off by default). A link works once and expires in 7 days.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp invites revoke`

Revoke an invite that has not been used: its link stops working at once

Usage: `camp invites revoke [options] <invite-id>`

Arguments:

- `<invite-id>`: the invite's id (starts with inv_); `camp invites list` shows them

````text
Examples:
  camp invites revoke inv_0123456789abcdefghjkmnpqrs --dry-run

The owner may invite to any project as any role; a project admin only to their own projects, as developer or viewer. A token needs the elevated scope members:manage (off by default). A link works once and expires in 7 days.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

### `camp tokens`

Create, list and revoke access tokens for agents and scripts

Usage: `camp tokens [options] [command]`

#### `camp tokens create`

Create an access token. Its secret is printed once and cannot be shown again

Usage: `camp tokens create [options]`

Options:

- `--name <name>`: what the token is for, for example ci or my-agent (required)
- `--scope <scope>`: a scope to grant; repeat it or separate with commas (default: deploy, logs:read, rollback)
- `--for-project <id>`: limit the token to this project; repeat for several (the global --project flag also works, once)
- `--expires <when>`: when it stops working: a duration such as 30d, or a date such as 2027-03-01 (default: never)

````text
Examples:
  camp tokens create --name ci --scope deploy --scope logs:read --expires 30d
  camp tokens create --name agent --for-project my-site --json

A browser session may always do this. A CLI token needs the elevated scope tokens:manage (off by default; the owner grants it when approving a login, or when creating the token in the dashboard); without it the server answers `missing_scope`. A token can create only tokens that hold no more than it does (its scopes, projects and expiry), and can list and revoke only its own user's tokens.
The secret is in the output once (in --json, the `secret` field of the one document). Nothing else ever prints it.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  6  validation: the request is not valid; fix the input and run it again
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp tokens list`

List your tokens, without their secrets

Usage: `camp tokens list [options]`

Options:

- `--everyone`: owner only, from a browser session (not a token): every token in the organisation, with whose it is (--all means every page, not every person)
- `--limit <n>`: how many to show per page (1 to 100, default 50)
- `--cursor <cursor>`: continue after the `nextCursor` of an earlier page
- `--all`: follow the pages to the end and show everything

````text
Examples:
  camp tokens list
  camp tokens list --all --json
  camp tokens list --everyone

A browser session may always do this. A CLI token needs the elevated scope tokens:manage (off by default; the owner grants it when approving a login, or when creating the token in the dashboard); without it the server answers `missing_scope`. A token can create only tokens that hold no more than it does (its scopes, projects and expiry), and can list and revoke only its own user's tokens.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp tokens revoke`

Revoke a token: it stops working at once. Safe to repeat

Usage: `camp tokens revoke [options] <token-id>`

Arguments:

- `<token-id>`: the token's id (starts with tok_); `camp tokens list` shows them

````text
Examples:
  camp tokens revoke tok_0123456789abcdefghjkmnpqrs --dry-run

A browser session may always do this. A CLI token needs the elevated scope tokens:manage (off by default; the owner grants it when approving a login, or when creating the token in the dashboard); without it the server answers `missing_scope`. A token can create only tokens that hold no more than it does (its scopes, projects and expiry), and can list and revoke only its own user's tokens.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

### `camp audit`

Show the audit log: who changed what, and when, newest first

Usage: `camp audit [options]`

Options:

- `--action <action>`: one action such as deployment.create, or a prefix ending in a dot such as deployment.
- `--actor-type <type>`: who acted: user, token or server
- `--actor-user <id>`: only this person (usr_...), including through their tokens
- `--actor-token <id>`: only this token (tok_...)
- `--target-type <type>`: only events about this kind of thing, for example app
- `--target-id <id>`: only events about this id
- `--since <when>`: only events from then on: 2d, 12h, 90m (that long ago) or a date
- `--until <when>`: only events before then, in the same forms
- `--limit <n>`: how many to show per page (1 to 100, default 50)
- `--cursor <cursor>`: continue after the `nextCursor` of an earlier page
- `--all`: follow the pages to the end and show everything

````text
Examples:
  camp audit
  camp audit --project my-site --action deployment. --since 7d
  camp audit --actor-type token --all --json

The owner sees every event, with the caller's address (in --json); a project admin sees the events of their projects. Anyone else is refused. A token needs the elevated scope audit:read, and sees no more than its person and its project list allow.
--project (or CAMP_PROJECT) limits the log to one project. Events about no project (setup, tokens, GitHub) are the owner's alone.
The log cannot be changed: there is no command to edit or remove an event.
--json prints the API's page: { "items": [...], "nextCursor": ... }.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  5  not found
  6  validation: the request is not valid; fix the input and run it again
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

## Integrations

### `camp github`

See whether GitHub is connected and which repositories this server can import

Usage: `camp github [options] [command]`

#### `camp github status`

Whether GitHub is connected, and where its app is installed

Usage: `camp github status [options]`

````text
Examples:
  camp github status
  camp github status --json

Never shows a key or secret. Any signed-in person or token can read it.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp github install`

Install the GitHub app on another account or organisation: prints GitHub's install page and opens it in a browser

Usage: `camp github install [options]`

Options:

- `--no-browser`: do not try to open a browser; print the address only
- `--next <path>`: a path on the server to return to after GitHub's install screen (default /)

````text
Examples:
  camp github install
  camp github install --no-browser --json
  camp github install --dry-run

Needs the owner or a project admin and, for a token, the `deploy` scope (exit 4 otherwise), and a GitHub connection (exit 5 when there is none). The address carries a single-use state: open it in a browser signed in to the server as the same person. An organisation can install the app only when it is public on GitHub.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp github repos`

List the repositories this server's GitHub app can see, newest push first: the ones `apps import` accepts

Usage: `camp github repos [options]`

Options:

- `--limit <n>`: how many to show per page (1 to 100, default 50)
- `--cursor <cursor>`: continue after the `nextCursor` of an earlier page
- `--all`: follow the pages to the end and show everything
- `--search <text>`: only repositories whose name contains this text (any case)
- `--account <login>`: only the repositories of this GitHub account (see `github status`)

````text
Examples:
  camp github repos
  camp github repos --search shop --account acme
  camp github repos --all --json

Needs the owner or a project admin (exit 4 otherwise), and a GitHub connection (exit 5 when there is none). The newest push is first. --json is the API's page: `items` (each with `owner`, `pushedAt`, `installationId`) and `nextCursor`.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

### `camp mcp`

Run an MCP server on stdio so an agent on this machine (Claude Code, Claude Desktop, Cursor, VS Code) can deploy and operate apps

Usage: `camp mcp [options]`

````text
Examples:
  camp mcp                          # what an MCP client runs; it speaks the protocol on stdin and stdout
  camp --server https://camp.example.com mcp   # use the saved login for that server

WHAT IT IS FOR
  An agent client starts this command itself and talks MCP to it. It has the same tools as the server's own /mcp endpoint (status, deploy,
  logs, settings, env vars, domains, previews, audit) and one more: deploy_folder, which packs a folder on THIS machine and deploys it, as
  `camp deploy` does (no .env files or other possible secrets, no saved login, .gitignore and .campignore honoured). Use it when the server
  is not reachable from the internet (Claude Desktop cannot use a remote connector then) or you would rather not paste a token into a client.

LOGIN
  The saved login (`camp login`), or CAMP_SERVER and CAMP_TOKEN (a token made on the server, with the scopes the agent needs).
  --server picks which saved server. Nothing is asked: with no login it exits with the CLI's "not signed in" error (exit 3) and serves nothing.

OUTPUT
  stdout is the protocol and nothing else. Logs go to stderr, never the token. deploy_folder's `path` is relative to the folder the client started
  this command in, and must stay inside it (nothing outside can be sent); its `dry_run` packs nothing and uploads nothing: it lists the files that would be sent and what the server would do (.camp is never sent).

CLIENT CONFIGURATION (command `camp`, args ["mcp"]; the env block is optional when you are logged in)
  Claude Code:     claude mcp add basecamp -- camp mcp
                   claude mcp add basecamp -e CAMP_SERVER=https://camp.example.com -e CAMP_TOKEN=... -- camp mcp
  Claude Desktop (claude_desktop_config.json), Cursor (.cursor/mcp.json):
                   { "mcpServers": { "basecamp": { "command": "camp", "args": ["mcp"],
                       "env": { "CAMP_SERVER": "https://camp.example.com", "CAMP_TOKEN": "..." } } } }
  VS Code (.vscode/mcp.json):
                   { "servers": { "basecamp": { "type": "stdio", "command": "camp", "args": ["mcp"],
                       "env": { "CAMP_SERVER": "https://camp.example.com", "CAMP_TOKEN": "..." } } } }
  Leave "env" out to use the login saved by `camp login`.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

### `camp notify`

Notifications: where deploy failures, apps going down, failed cron jobs and failed backups are sent (webhooks and email)

Usage: `camp notify [options] [command]`

#### `camp notify channels`

The channels of a project (or of the server): list, add, change, remove, test

Usage: `camp notify channels [options] [command]`

##### `camp notify channels list`

List channels with the events each hears about (a webhook's address is shown masked)

Usage: `camp notify channels list [options]`

Options:

- `--platform`: the server's own channels, which hear the server's events (such as a platform backup failure) and every project's (owner only)

````text
Examples:
  camp notify channels list
  camp notify channels list --platform --json

The project comes from --project, then CAMP_PROJECT; with --platform it is the server's own channels (owner only). Needs a project admin (or the owner) and, for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

##### `camp notify channels add`

Add a channel: a webhook (Slack, Discord or plain JSON) or an email list

Usage: `camp notify channels add [options] <name>`

Arguments:

- `<name>`: a name for the channel, unique in the project

Options:

- `--platform`: the server's own channels, which hear the server's events (such as a platform backup failure) and every project's (owner only)
- `--webhook <url>`: the webhook's address (it carries a token: prefer --webhook-stdin)
- `--webhook-stdin`: read the webhook's address from standard input, so it stays out of shell history
- `--format <format>`: slack, discord or json (default json)
- `--email <addresses>`: email these addresses (comma separated); needs the owner's SMTP settings
- `--events <events>`: only these events, comma separated (default all)

````text
Examples:
  camp notify channels add ops --webhook https://hooks.slack.com/services/... --format slack
  printf '%s' "$URL" | camp notify channels add chat --webhook-stdin --format discord --events deploy.failed,app.down
  camp notify channels add team --email dev@example.com,ops@example.com

Events: deploy.failed, app.down, cron.failed, backup.failed, domain.misconfigured, update.waiting, disk.high. `app.down` also sends the recovery message. Each channel hears about every event unless --events says otherwise.
At most 20 channels per project. Email is refused (exit 11) until the owner has saved SMTP settings.
The project comes from --project, then CAMP_PROJECT; with --platform it is the server's own channels (owner only). Needs a project admin (or the owner) and, for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

##### `camp notify channels update`

Change a channel's name, address, format, recipients or events

Usage: `camp notify channels update [options] <name>`

Arguments:

- `<name>`: the channel's name or id

Options:

- `--platform`: the server's own channels, which hear the server's events (such as a platform backup failure) and every project's (owner only)
- `--rename <name>`: a new name
- `--webhook <url>`: a new webhook address
- `--webhook-stdin`: read the new address from standard input
- `--format <format>`: slack, discord or json
- `--email <addresses>`: new recipients (comma separated)
- `--events <events>`: the events it hears about, comma separated; replaces the list (an empty list silences it)

````text
Examples:
  camp notify channels update ops --events deploy.failed
  camp notify channels update ops --events ""
  camp notify channels update ops --rename pager

Events: deploy.failed, app.down, cron.failed, backup.failed, domain.misconfigured, update.waiting, disk.high. `app.down` also sends the recovery message. Each channel hears about every event unless --events says otherwise.
The project comes from --project, then CAMP_PROJECT; with --platform it is the server's own channels (owner only). Needs a project admin (or the owner) and, for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

##### `camp notify channels rm`

Delete a channel and its delivery history

Usage: `camp notify channels rm [options] <name>`

Arguments:

- `<name>`: the channel's name or id

Options:

- `--platform`: the server's own channels, which hear the server's events (such as a platform backup failure) and every project's (owner only)
- `--yes`: do not ask first (with no terminal it never asks)

````text
Examples:
  camp notify channels rm ops --yes
  camp notify channels rm ops --dry-run

The project comes from --project, then CAMP_PROJECT; with --platform it is the server's own channels (owner only). Needs a project admin (or the owner) and, for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

##### `camp notify channels test`

Send a test message to a channel now and say whether it arrived

Usage: `camp notify channels test [options] <name>`

Arguments:

- `<name>`: the channel's name or id

Options:

- `--platform`: the server's own channels, which hear the server's events (such as a platform backup failure) and every project's (owner only)

````text
Examples:
  camp notify channels test ops

The project comes from --project, then CAMP_PROJECT; with --platform it is the server's own channels (owner only). Needs a project admin (or the owner) and, for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  7  the operation failed: a build, deploy or rollback did not succeed. A deploy that failed, was cancelled or was replaced all exit 7; the final event or `failure` tells which
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp notify deliveries`

The most recent deliveries: which event went to which channel, whether it arrived and why not

Usage: `camp notify deliveries [options]`

Options:

- `--platform`: the server's own channels, which hear the server's events (such as a platform backup failure) and every project's (owner only)

````text
Examples:
  camp notify deliveries
  camp notify deliveries --platform

A failed send is tried again after 30 seconds and after 5 minutes; `failed` means all three tries failed. The project comes from --project, then CAMP_PROJECT; with --platform it is the server's own channels (owner only). Needs a project admin (or the owner) and, for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp notify settings`

Whether webhooks may go to private network addresses (owner only; default no)

Usage: `camp notify settings [options]`

Options:

- `--allow-private-targets`: allow webhooks to private, loopback and link-local addresses (a receiver on your own network)
- `--refuse-private-targets`: refuse them again (the default)

````text
Examples:
  camp notify settings
  camp notify settings --allow-private-targets

Without this, a webhook to a loopback, private (10.x, 172.16-31.x, 192.168.x), link-local or CGNAT address is refused when it is saved and again when it is sent, so a project admin cannot aim one at the server's internal services.
Owner only; for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp notify smtp`

The SMTP settings email channels send through: show or change (owner only)

Usage: `camp notify smtp [options] [command]`

Options:

- `--host <host>`: the mail server
- `--port <port>`: its port (465 for tls, 587 for starttls, 25 for none)
- `--tls <mode>`: tls (encrypted from the start), starttls (upgraded after hello) or none (plain text)
- `--user <name>`: sign in as this user
- `--no-user`: do not sign in
- `--password-stdin`: read the password from standard input (it is never a flag)
- `--from <address>`: the sender address of every email

````text
Examples:
  camp notify smtp
  printf '%s' "$PW" | camp notify smtp --host mail.example.com --port 587 --tls starttls --user me --password-stdin --from basecamp@example.com

With no flags it shows the settings. The password is saved encrypted and never shown again; leave --password-stdin out to keep it.
Owner only; for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  6  validation: the request is not valid; fix the input and run it again
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

##### `camp notify smtp test`

Send a test email through the saved settings

Usage: `camp notify smtp test [options]`

Options:

- `--to <address>`: where to send it (default: your own address)

````text
Examples:
  camp notify smtp test
  camp notify smtp test --to me@example.com

Owner only; for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
  7  the operation failed: a build, deploy or rollback did not succeed. A deploy that failed, was cancelled or was replaced all exit 7; the final event or `failure` tells which
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

##### `camp notify smtp rm`

Remove the SMTP settings (email channels stay but cannot send)

Usage: `camp notify smtp rm [options]`

````text
Examples:
  camp notify smtp rm

Owner only; for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

### `camp drains`

Log drains: send the runtime and build logs and the request log to HTTPS, Datadog, Axiom, Better Stack or a syslog server

Usage: `camp drains [options] [command]`

#### `camp drains list`

List the drains: where each sends, what it carries and its delivery status

Usage: `camp drains list [options]`

````text
Examples:
  camp drains list
  camp drains list --json

Keys and header values are never shown. DROPPED counts lines thrown away, oldest first, because the receiver was down or slow and the buffer was full. Needs the owner or a project admin (an admin works only with drains set for their projects) and, for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp drains add`

Add a drain

Usage: `camp drains add [options] <name>`

Arguments:

- `<name>`: a name for the drain, unique in the account

Options:

- `--type <type>`: https, datadog, axiom, betterstack, syslog (datadog, axiom and betterstack are not verified against live accounts yet: test the drain) (required)
- `--url <url>`: https: the address to POST to
- `--format <format>`: https: ndjson (default) or json (one array per delivery)
- `--header <header>`: https: an extra header, "Name: value" (repeat for more)
- `--site <site>`: datadog: datadoghq.com, us3.datadoghq.com, us5.datadoghq.com, datadoghq.eu, ap1.datadoghq.com, ddog-gov.com
- `--dataset <name>`: axiom: the dataset
- `--host <host>`: axiom: the API host (default api.axiom.co); betterstack: the source's ingesting host; syslog: the server
- `--port <port>`: syslog: its TLS port (default 6514)
- `--key-stdin`: datadog, axiom, betterstack: read the API key or token from standard input
- `--projects <slugs>`: only these projects, comma separated (default all; only the owner may leave it out)
- `--sources <sources>`: runtime, build, request (default all three)
- `--environments <kinds>`: production, preview (default both)

````text
Examples:
  camp drains add logs --type https --url https://logs.example.com/ingest --header "Authorization: Bearer abc"
  printf '%s' "$DD_API_KEY" | camp drains add dd --type datadog --site datadoghq.eu --key-stdin --sources runtime,request
  printf '%s' "$AXIOM_TOKEN" | camp drains add axiom --type axiom --dataset basecamp --key-stdin --environments production
  printf '%s' "$SOURCE_TOKEN" | camp drains add bs --type betterstack --host s1234.eu-nbg-2.betterstackdata.com --key-stdin
  camp drains add syslog --type syslog --host logs.example.com --port 6514 --projects shop

At most 10 drains. A private network address is refused unless the owner allowed it (`camp notify settings --allow-private-targets`).
An https drain is signed: its secret is printed once. Presets fill in the address, headers and body their service documents. Syslog is RFC 5424 over TLS and needs a certificate the system trusts.
Needs the owner or a project admin (an admin works only with drains set for their projects) and, for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp drains update`

Change a drain: its name, destination, projects, sources, environments, or switch it off and on

Usage: `camp drains update [options] <name>`

Arguments:

- `<name>`: the drain's name or id

Options:

- `--rename <name>`: a new name
- `--type <type>`: a new destination (replaces the old one, keys included); then give its flags as for `add`
- `--url <url>`: https: the address
- `--format <format>`: https: ndjson or json
- `--header <header>`: https: an extra header, "Name: value" (repeat)
- `--site <site>`: datadog
- `--dataset <name>`: axiom
- `--host <host>`: axiom, betterstack, syslog
- `--port <port>`: syslog
- `--key-stdin`: read the API key or token from standard input
- `--projects <slugs>`: replace the projects, comma separated
- `--sources <sources>`: replace the sources
- `--environments <kinds>`: replace the environments
- `--enable`: switch it on
- `--disable`: switch it off, keeping its settings

````text
Examples:
  camp drains update logs --disable
  camp drains update logs --sources runtime,build --environments production
  camp drains update logs --type https --url https://logs.example.com/v2/ingest

A new destination keeps an https drain's signing secret. A drain of another kind cannot become an https one: add a new drain. Needs the owner or a project admin (an admin works only with drains set for their projects) and, for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp drains rm`

Delete a drain (lines still waiting in its buffer are lost)

Usage: `camp drains rm [options] <name>`

Arguments:

- `<name>`: the drain's name or id

Options:

- `--yes`: do not ask first (with no terminal it never asks)

````text
Examples:
  camp drains rm logs --yes
  camp drains rm logs --dry-run

Needs the owner or a project admin (an admin works only with drains set for their projects) and, for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp drains test`

Send one sample line to a drain now and say whether it arrived

Usage: `camp drains test [options] <name>`

Arguments:

- `<name>`: the drain's name or id

````text
Examples:
  camp drains test logs

Needs the owner or a project admin (an admin works only with drains set for their projects) and, for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  7  the operation failed: a build, deploy or rollback did not succeed. A deploy that failed, was cancelled or was replaced all exit 7; the final event or `failure` tells which
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

### `camp dns`

DNS: connect DigitalOcean, Porkbun or Cloudflare so the zones can be managed from here (optional)

Usage: `camp dns [options] [command]`

#### `camp dns connect`

Connect a DNS provider with an API token

Usage: `camp dns connect [options] <name>`

Arguments:

- `<name>`: a name for the connection, unique in the account

Options:

- `--provider <provider>`: digitalocean, porkbun, cloudflare (required)
- `--token-stdin`: read the token from standard input (Porkbun: the API key on the first line, the secret key on the second)
- `--token-file <path>`: read the token from this file instead

````text
Examples:
  printf '%s' "$DO_TOKEN" | camp dns connect droplet --provider digitalocean --token-stdin
  printf '%s\n%s' "$PORKBUN_KEY" "$PORKBUN_SECRET" | camp dns connect porkbun --provider porkbun --token-stdin
  camp dns connect cf --provider cloudflare --token-file ./cloudflare-token.txt --dry-run

The token is checked with the provider first and stored encrypted; it is never shown again. A refused token is answered with the provider's reason.
Tokens: DigitalOcean, a personal access token with read and write on domains. Cloudflare, an API token with Zone: Read and DNS: Edit. Porkbun, an API key and secret, with API Access switched on for the account or for each domain (a domain without it is listed as read-only). Porkbun keeps TTLs at 600 seconds or more.
Basecamp only calls the provider's API; it never answers DNS. A zone can be in one connection only.
Needs the owner and, for a token, the `domains` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp dns connections`

List the DNS connections and the zones each reached when last checked

Usage: `camp dns connections [options]`

````text
Examples:
  camp dns connections
  camp dns connections --json

Tokens are never shown. STATE is the last check's failure, or ok. Needs the owner and, for a token, the `domains` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp dns zones`

List the zones of every connection, as each reached them when last checked

Usage: `camp dns zones [options] [command]`

Options:

- `--refresh`: ask every provider now and keep what it says

````text
Examples:
  camp dns zones
  camp dns zones --refresh

The list is what each connection reached when it was last checked (connect, test, a new token, or --refresh). A connection whose last check failed or that cannot be asked is named below the table, and its zones are not listed. Needs the owner and, for a token, the `domains` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

##### `camp dns zones create`

Make an empty zone at a DigitalOcean connection

Usage: `camp dns zones create [options] <zone>`

Arguments:

- `<zone>`: the domain, for example example.com

Options:

- `--connection <name>`: the connection to make it at, by name or id (required)

````text
Examples:
  camp dns zones create example.com --connection droplet --dry-run
  camp dns zones create example.com --connection droplet

DigitalOcean only: a Porkbun zone is a domain registered at Porkbun, and Cloudflare zones are not made from here. `dns copy` and `dns move` make the zone themselves when needed. Needs the owner and, for a token, the `domains` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp dns test`

Check a connection's token with its provider now and list its zones

Usage: `camp dns test [options] <name>`

Arguments:

- `<name>`: the connection's name or id

````text
Examples:
  camp dns test droplet

Needs the owner and, for a token, the `domains` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  7  the operation failed: a build, deploy or rollback did not succeed. A deploy that failed, was cancelled or was replaced all exit 7; the final event or `failure` tells which
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp dns update`

Rename a connection or replace its token

Usage: `camp dns update [options] <name>`

Arguments:

- `<name>`: the connection's name or id

Options:

- `--rename <name>`: a new name
- `--token-stdin`: read the new token from standard input (Porkbun: the API key, then the secret key)
- `--token-file <path>`: read the new token from this file

````text
Examples:
  camp dns update droplet --rename main-do
  printf '%s' "$NEW_TOKEN" | camp dns update droplet --token-stdin

A new token is checked first and must be for the same provider. Needs the owner and, for a token, the `domains` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp dns disconnect`

Disconnect a provider: forget its token (every record stays at the provider)

Usage: `camp dns disconnect [options] <name>`

Arguments:

- `<name>`: the connection's name or id

Options:

- `--yes`: do not ask first (with no terminal it never asks)

````text
Examples:
  camp dns disconnect droplet --yes
  camp dns disconnect droplet --dry-run

Basecamp changes nothing at the provider. Needs the owner and, for a token, the `domains` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp dns records`

List a zone's DNS records, read from the provider now

Usage: `camp dns records [options] <zone>`

Arguments:

- `<zone>`: the zone's name, for example example.com (see `dns zones`)

````text
Examples:
  camp dns records example.com
  camp dns records example.com --json

USED BY is the app domain Basecamp serves on that name. The apex NS, SOA and types other than A, AAAA, CNAME, MX, TXT, CAA, SRV, NS and ALIAS (Porkbun's) are read only. Needs the owner and, for a token, the `domains` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp dns add`

Add a DNS record to a zone

Usage: `camp dns add [options] <zone> <name> <type> <value>`

Arguments:

- `<zone>`: the zone's name
- `<name>`: relative to the zone: @, www, *
- `<type>`: A, AAAA, CNAME, MX, TXT, CAA, SRV, NS, or ALIAS (Porkbun only)
- `<value>`: the record's value

Options:

- `--ttl <seconds>`: seconds, or `auto` to let the provider choose
- `--priority <n>`: MX and SRV only

````text
Examples:
  camp dns add example.com www A 203.0.113.10
  camp dns add example.com @ MX mail.example.com --priority 10 --ttl 3600
  camp dns add example.com _dmarc TXT "v=DMARC1; p=none" --dry-run
  camp dns add example.com @ ALIAS site.example.net

Name is relative to the zone: `@` for the apex, `www`, `*`. A hostname value has no trailing dot. The value is checked here first and then applied at the provider at once. A CNAME cannot sit beside another record of its name. An ALIAS (Porkbun only) points a name, the apex included, at a hostname; no A, AAAA, CNAME or second ALIAS can sit beside it. When other nameservers answer for the zone, the change is not seen until they move: at a terminal you are asked whether to switch them to the zone's provider (no unless you type y); elsewhere the command to switch is printed. Needs the owner and, for a token, the `domains` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp dns change`

Change a DNS record (fields left out keep their value)

Usage: `camp dns change [options] <zone> <record>`

Arguments:

- `<zone>`: the zone's name
- `<record>`: the record's id, from `dns records`

Options:

- `--name <name>`: a new name
- `--type <type>`: a new type
- `--value <value>`: a new value
- `--ttl <seconds>`: seconds, or `auto` to let the provider choose
- `--priority <n>`: MX and SRV only

````text
Examples:
  camp dns change example.com 1001 --value 203.0.113.11
  camp dns change example.com 1001 --ttl 300 --dry-run

Name is relative to the zone: `@` for the apex, `www`, `*`. A hostname value has no trailing dot. The value is checked here first and then applied at the provider at once. The apex NS and SOA cannot be changed. When other nameservers answer for the zone, the change is not seen until they move: at a terminal you are asked whether to switch them to the zone's provider (no unless you type y); elsewhere the command to switch is printed. Needs the owner and, for a token, the `domains` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp dns remove`

Delete a DNS record at the provider

Usage: `camp dns remove [options] <zone> <record>`

Arguments:

- `<zone>`: the zone's name
- `<record>`: the record's id, from `dns records`

Options:

- `--yes`: do not ask first (with no terminal it never asks)

````text
Examples:
  camp dns remove example.com 1001 --yes
  camp dns remove example.com 1001 --dry-run

The plan names the app domain that uses the name, if one does. The apex NS and SOA cannot be deleted. Needs the owner and, for a token, the `domains` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp dns import`

Import a BIND zone file (a Vercel, Cloudflare or other export) into a managed zone

Usage: `camp dns import [options] <zone> <file>`

Arguments:

- `<zone>`: the zone's name, for example example.com
- `<file>`: the zone file, or - to read standard input

````text
Examples:
  camp dns import example.com ./example.com.zone --dry-run
  camp dns import example.com ./example.com.zone
  cat export.txt | camp dns import example.com -

Read the plan first with --dry-run: it lists what would be added, changed (one A, AAAA, CNAME or ALIAS value for another) and left alone, and the skipped lines (the apex SOA and NS, unsupported types, and an ALIAS anywhere but Porkbun or one that clashes with the zone).
Every record is checked before anything is sent, against the zone as it will be after the import; a bad line is refused with its line number and nothing is imported. TTLs below the provider's lowest are raised to it.
Applied record by record: a provider failure on one is reported (exit code operation failed) and the rest go on. Every change is an audit event.
When other nameservers answer for the zone, the change is not seen until they move: at a terminal you are asked whether to switch them to the zone's provider (no unless you type y); elsewhere the command to switch is printed.
Needs the owner and, for a token, the `domains` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
  7  the operation failed: a build, deploy or rollback did not succeed. A deploy that failed, was cancelled or was replaced all exit 7; the final event or `failure` tells which
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp dns export`

Export a zone's records as a BIND zone file, read from the provider now

Usage: `camp dns export [options] <zone>`

Arguments:

- `<zone>`: the zone's name, for example example.com

Options:

- `--output <file>`: write the zone file here instead of printing it

````text
Examples:
  camp dns export example.com
  camp dns export example.com --output ./example.com.zone
  camp dns export example.com --json

Every record the provider lists is written, the apex NS, SOA and types Basecamp does not edit included, with names relative to the zone and hostnames ending in a dot. A record whose TTL the provider chooses takes the file's $TTL.
`camp dns import` reads the file back: into another zone, its editable records come back as they were.
Needs the owner and, for a token, the `domains` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp dns copy`

Copy a zone's records to another connection, making the zone there first when needed

Usage: `camp dns copy [options] <zone>`

Arguments:

- `<zone>`: the zone's name, for example example.com

Options:

- `--to <connection>`: the connection to copy into (required)
- `--from <connection>`: the connection to copy from (default: the one whose provider answers for the zone now; name one that does not answer to copy its records anyway)

````text
Examples:
  camp dns copy example.com --to droplet --dry-run
  camp dns copy example.com --to droplet --from porkbun

Records are added, changed or left alone at the target, never deleted. The apex NS and SOA (each provider keeps its own), types Basecamp does not copy, and records the target refuses are skipped with the reason.
An ALIAS is copied as it is into Porkbun. For another target it (or Cloudflare's CNAME at the apex) is resolved now to the A and AAAA records it answers with: those do not follow later changes to the target's addresses. A record Cloudflare proxied is copied with its address.
Without --from, a zone that only a provider not answering for it has is refused: its records are not the live ones. Connect the provider that answers and copy from it, or name the source with --from.
The copy is not seen until the domain's nameservers point to the target: `dns move` copies and switches in one go.
Needs the owner and, for a token, the `domains` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
  7  the operation failed: a build, deploy or rollback did not succeed. A deploy that failed, was cancelled or was replaced all exit 7; the final event or `failure` tells which
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp dns nameservers`

Show a domain's nameservers at its registrar and the ones answering, or switch them

Usage: `camp dns nameservers [options] <zone>`

Arguments:

- `<zone>`: the zone's name, for example example.com

Options:

- `--to <connection>`: switch them to this connection's provider (it must have the zone)
- `--set <names>`: switch them to these nameservers, comma-separated
- `--force`: switch even when the new provider lacks records that answer now, or what answers now is not a connected provider's (read the plan first)
- `--yes`: do not ask first (with no terminal it never asks)

````text
Examples:
  camp dns nameservers example.com
  camp dns nameservers example.com --to droplet --dry-run
  camp dns nameservers example.com --set ns1.example.net,ns2.example.net --yes

Nameservers are switched at the registrar: a connected Porkbun that lists the domain. Refused when the target does not have the zone (copy it first), when DNSSEC is on at the registry (turn it off first), and when no connected registrar lists the domain. Also refused, unless --force, when the target lacks records that answer now (copy them first) or the nameservers answering now are not a connected provider's, so Basecamp cannot check what they serve.
The plan lists the records the provider answering now has and the new one lacks. Resolvers follow within hours; some keep the old nameservers for up to two days, so leave the old zone as it is until then.
Needs the owner and, for a token, the `domains` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp dns move`

Move a domain's DNS to another connection: copy the zone there, then switch the nameservers

Usage: `camp dns move [options] <zone>`

Arguments:

- `<zone>`: the zone's name, for example example.com

Options:

- `--to <connection>`: the connection to move to (required)
- `--from <connection>`: the connection to copy from (default: the one whose provider answers for the zone now; name one that does not answer to copy its records anyway)
- `--yes`: switch without asking (with no terminal it never asks)
- `--force`: switch even when the target lacks records that answer now (read the plan first)

````text
Examples:
  camp dns move example.com --to droplet --dry-run
  camp dns move example.com --to droplet
  camp dns move example.com --to droplet --yes

Copies the zone to the target (making it there when needed, as `dns copy` does), lists what the target will answer with and what it lacks, asks, then switches the nameservers at the registrar (as `dns nameservers --to`).
Stops before copying anything when no connected registrar lists the domain, DNSSEC is on there, or only a provider that does not answer has the zone (its records are not the live ones). Stops before switching when a record could not be copied, or when the target lacks a record that answers now (--force switches anyway). --dry-run shows the whole plan and changes nothing.
The old zone is left as it is: keep it for two days while resolvers follow the change.
Needs the owner and, for a token, the `domains` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
  7  the operation failed: a build, deploy or rollback did not succeed. A deploy that failed, was cancelled or was replaced all exit 7; the final event or `failure` tells which
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

## Operations

### `camp usage`

An app's CPU, memory, network and disk: now and the peak over the last hour, day or 7 days

Usage: `camp usage [options]`

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)
- `--range <range>`: how far back: 1h, 24h, 7d (default 1h) (default: `1h`)
- `--environment <environment>`: production (the default), all (previews and kept older versions too) or an environment id

````text
Examples:
  camp usage
  camp usage --range 24h --app web
  camp usage --range 7d --json

Sampled once a minute, kept by the minute for a day and by the hour for 7 days. The default is production's containers; --environment all adds previews and the older version kept for skew protection. --json: the whole series ({points, latest, peak, ...}).
Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). The project comes from --project, then CAMP_PROJECT. A viewer may read.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  2  usage error: unknown command, missing argument or bad flag
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

### `camp metrics`

An app's requests: how many, how they went, how long they took and the busiest routes (or every project's with --account)

Usage: `camp metrics [options]`

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)
- `--account`: every project you can see, busiest first, instead of one app
- `--range <range>`: how far back: 1h, 6h, 24h, 7d, 30d (default 1h) (default: `1h`)
- `--environment <environment>`: production (the default), preview, all, or an environment id
- `--routes <n>`: how many routes to list (default 10) (default: `10`)

````text
Examples:
  camp metrics
  camp metrics --range 24h --app web --routes 20
  camp metrics --account --range 7d
  camp metrics --range 6h --json

Counted from the proxy's access log: kept by the minute for 7 days and by the hour for 30. No address, user agent or query string is kept. The proxy's log file keeps paths as visitors sent them (without query strings) until it rolls off, in about two days, so an app should not put secrets or personal data in its paths. Routes show the path with ids and numbers replaced (`/users/:id`). Times are how long the proxy took to answer, within about 12%. --json: the whole series ({points, totals, routes, ...}).
Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). The project comes from --project, then CAMP_PROJECT. --account covers every project you can see. A viewer may read.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  2  usage error: unknown command, missing argument or bad flag
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

### `camp insights`

An app's Speed Insights: Core Web Vitals from real visitors and the Real Experience Score; `on` and `off` switch it

Usage: `camp insights [options] [command]`

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)
- `--account`: every project you can see, busiest first, instead of one app
- `--range <range>`: how far back: 1d, 7d, 30d, 90d (default 7d) (default: `7d`)
- `--environment <environment>`: production (the default), preview, all, or an environment id
- `--device <device>`: mobile, desktop or all (default all) (default: `all`)
- `--routes <n>`: how many routes to list (default 10) (default: `10`)

````text
Examples:
  camp insights
  camp insights --range 30d --device mobile --app web
  camp insights --account
  camp insights --routes 20 --json

The 75th percentile of LCP, INP, CLS, FCP and TTFB from real visitors' browsers, and the Real Experience Score (0 to 100: 90 and up good, 50 to 89 needs work, below 50 poor; the formula is in docs/guides/speed-insights.md). The 75th percentile is exact for each day, route, device and deployment; a range is the mean of its days' figures weighted by page views. Nothing about the visitor is kept. --json: the whole answer ({totals, devices, days, routes, deployments, ...}).
Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). The project comes from --project, then CAMP_PROJECT. --account covers every project you can see. A viewer may read.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  2  usage error: unknown command, missing argument or bad flag
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp insights on`

Turn Speed Insights on for the app: its addresses send /_basecamp/insights/* to the server

Usage: `camp insights on [options]`

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)

````text
Examples:
  camp insights on
  camp insights on --app web --dry-run

Caddy sends /_basecamp/insights/* on every address of the app (its own, previews, custom domains) to the server, which serves the script and takes the reports. Nothing is collected until the app's pages carry the script tag. Needs the developer role and, for a token, the `deploy` scope. Safe to repeat.
Which app: --app <slug>, else the one linked to this folder by `deploy`. With no terminal it never guesses for a change.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp insights off`

Turn Speed Insights off: the route is removed and reports are refused

Usage: `camp insights off [options]`

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)

````text
Examples:
  camp insights off
  camp insights off --app web --dry-run

Removes the route from every address of the app and refuses reports. What was kept stays until it expires. Needs the developer role and, for a token, the `deploy` scope. Safe to repeat.
Which app: --app <slug>, else the one linked to this folder by `deploy`. With no terminal it never guesses for a change.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

### `camp analytics`

An app's Web Analytics: visitors, page views, bounce rate and the top pages, referrers, countries, devices, browsers and systems; `on` and `off` switch it

Usage: `camp analytics [options] [command]`

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)
- `--account`: every project you can see, busiest first, instead of one app
- `--range <range>`: how far back: 1d, 7d, 30d, 90d, all (default 7d; 1d is today, by hour; all is everything since the first view) (default: `7d`)
- `--environment <environment>`: production (the default), preview, all, or an environment id
- `--limit <n>`: how many entries in each list (default 10) (default: `10`)
- `--page <value>`: only views of this path
- `--referrer <value>`: only views from this referrer host ("" for direct)
- `--utm-source <value>`: only views with this utm_source
- `--utm-medium <value>`: only views with this utm_medium
- `--utm-campaign <value>`: only views with this utm_campaign
- `--country <value>`: only views from this country (two letters; "" for not known)
- `--device <value>`: only desktop, mobile or tablet
- `--browser <value>`: only this browser
- `--os <value>`: only this operating system

````text
Examples:
  camp analytics
  camp analytics --range 30d --app web
  camp analytics --country DE --page /pricing
  camp analytics --account
  camp analytics --json

Visitors, page views and bounce rate over the range, and the top pages, referrers, UTM values, countries, devices, browsers and systems. No cookie is set and no address or user agent is kept: a visitor is a hash that changes every day, so over several days the visitors of each day add up. Bounce rate is the share of visitors who saw one page. Each --page, --referrer, --country ... option keeps only the views with that value, in the totals and in every list. Raw views are kept 2 days, hourly and daily figures for as long as the app exists. --json: the whole answer. Guide: docs/guides/web-analytics.md.
Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). The project comes from --project, then CAMP_PROJECT. --account covers every project you can see. A viewer may read.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  2  usage error: unknown command, missing argument or bad flag
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp analytics on`

Turn Web Analytics on for the app: the server takes page views from its pages

Usage: `camp analytics on [options]`

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)

````text
Examples:
  camp analytics on
  camp analytics on --app web --dry-run

The server takes page views on every address of the app (its own, previews, custom domains). Nothing is collected until the app's pages carry the script tag, which is the one of Speed Insights; Speed Insights itself stays off unless you turn it on. Needs the developer role and, for a token, the `deploy` scope. Safe to repeat.
Which app: --app <slug>, else the one linked to this folder by `deploy`. With no terminal it never guesses for a change.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp analytics off`

Turn Web Analytics off: page views are refused

Usage: `camp analytics off [options]`

Options:

- `--app <app>`: app slug or id (default: the app linked to this folder)

````text
Examples:
  camp analytics off
  camp analytics off --app web --dry-run

Page views are refused. What was kept stays. Needs the developer role and, for a token, the `deploy` scope. Safe to repeat.
Which app: --app <slug>, else the one linked to this folder by `deploy`. With no terminal it never guesses for a change.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
  5  not found
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

### `camp server`

The server itself: check its health and update it (owner only)

Usage: `camp server [options] [command]`

#### `camp server doctor`

Check disk, memory, Docker, the builder image, certificates, the latest backup and its off-server copy, the version, migrations, databases and object storage

Usage: `camp server doctor [options]`

````text
Examples:
  camp server doctor
  camp server doctor --json

Each check is ok, warn or fail, with what was found and what to do. Exits 7 when any check failed (warnings do not). Only the owner may run it. When the API is down, run `camp-admin doctor` on the server.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  7  the operation failed: a build, deploy or rollback did not succeed. A deploy that failed, was cancelled or was replaced all exit 7; the final event or `failure` tells which
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

#### `camp server update`

The server's own updates: show the version, the newer releases and how the last update went, or change the two switches

Usage: `camp server update [options] [command]`

Options:

- `--auto <on|off>`: install a newer release by itself when a check finds one (default off; a release with breaking changes is never installed automatically)
- `--check-automatically <on|off>`: ask GitHub for new releases every 6 hours (default on)

````text
Examples:
  camp server update
  camp server update --json
  camp server update --auto on
  camp server update --check-automatically off

With no flags it shows the state: `releases` are the ones newer than the server, newest first, and `update.state` is none, requested, running, succeeded or failed. The notes of releases with breaking changes are printed in full.
The check is one anonymous request to GitHub's public API; it says nothing about the server. With --auto on, a release with breaking changes still waits for a person.
Owner only; for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  2  usage error: unknown command, missing argument or bad flag
  4  refused: the token lacks a scope or your role does not allow it
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

##### `camp server update check`

Ask GitHub for new releases now, instead of waiting for the 6-hourly check

Usage: `camp server update check [options]`

````text
Examples:
  camp server update check
  camp server update check --json

Exits 7 when GitHub could not be asked. With --auto on, a newer release without breaking changes is started by this check. Owner only; for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  7  the operation failed: a build, deploy or rollback did not succeed. A deploy that failed, was cancelled or was replaced all exit 7; the final event or `failure` tells which
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````

##### `camp server update apply`

Update the server to the newest release, or to one of the releases on offer

Usage: `camp server update apply [options]`

Options:

- `--to <version>`: one of the versions `server update` lists (default: the newest)
- `--accept-breaking`: go ahead although a release on the way has breaking changes (read its notes first)

````text
Examples:
  camp server update apply
  camp server update apply --dry-run
  camp server update apply --to 0.2.1
  camp server update apply --accept-breaking

The updater on the server does the work; this only asks for it and returns at once. Poll `server update --json` until `update.state` is `succeeded` or `failed` (a failed update puts the old version back and shows the end of its log).
Exits 11 when an update is already requested or running, when the version is not on offer, when a release on the way has breaking changes and --accept-breaking is not given, and when the server has no updater: then the hint has the command to run on the server (`sudo camp-admin upgrade --version <version>`).
Owner only; for a token, the `deploy` scope.

Exit codes: 0 success; 3 not signed in; 8 server unreachable; also:
  4  refused: the token lacks a scope or your role does not allow it
  6  validation: the request is not valid; fix the input and run it again
  11  conflict: the request clashes with the current state (already live, a newer deployment won, nothing running). Read the state, then decide; repeating it unchanged will not help
Add --json for one JSON document on stdout; errors are `{"error":{code,message,hint,...}}` there too.
````
