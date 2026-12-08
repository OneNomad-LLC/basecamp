# Troubleshooting

What to do when something does not work: a build fails, an app will not start, a domain will not verify, a certificate does not arrive, a command prints an error. Start with "Where to look first", then go to the part that matches.

## Where to look first

Four commands, in this order. They change nothing.

```sh
camp whoami
camp deployments list web --status failed
camp deployments get dep_0123456789abcdefghjkmnpqrs --json
camp server doctor
```

1. `camp whoami` says which server and which person or token you are acting as. Many problems are the wrong server or an expired token.
2. A failed deployment has a **diagnosis**: `camp deployments get <id> --json` shows `failure` with the step, a `kind`, the reason in plain words, the last log lines, what to do (`nextAction`) and, when one command fixes it, that command (`command`). Read it before the log: [A deploy failed](#a-deploy-failed).
3. The full log: `camp logs --deployment <id>`, and for a running app `camp logs web`. See [Observability](observability.md#logs).
4. `camp server doctor` (the owner's) checks the server: disk, memory, Docker, certificates, backups. If the API does not answer, run `sudo camp-admin doctor` on the server. See [Server administration](server-admin.md#is-it-healthy).

An error with a `code` has its own table: [Reading an error](#reading-an-error).

## A deploy failed

A failed deploy **does not change production**: the version that was live still serves traffic, and the diagnosis says which deployment that is (`servingDeploymentId`). So there is time to read.

A deployment has four steps: `build`, `start_container`, `health_check` and `switch_traffic`. `failure.step` says where it stopped and `failure.kind` says why. Every kind below is a value the server can answer. The ones with a **command** give it in `failure.command`, and it is safe to run it from the app's folder.

### The build

| `kind` | What it means | What to do |
|---|---|---|
| `no_build_method` | the folder was not recognised as an app that builds by itself, and has no Dockerfile | add a Dockerfile, or set the app's root directory to the folder that holds the app; then `camp deploy --prod` |
| `package_manager_unavailable` | Corepack could not run the package manager's version (package.json does not say which) | pin it in package.json (`corepack use pnpm@<major>` writes the `packageManager` field), commit, deploy again |
| `lockfile_missing` | the install needs a lockfile and the upload has none | run the package manager's `install` locally, make sure the lockfile is not ignored (check `.gitignore` and `.campignore`), deploy again |
| `lockfile_out_of_step` | the lockfile does not match package.json | run `install` locally to update it, then deploy again |
| `install_network` | the server could not reach the package registry | usually temporary: check the server's internet access and DNS, then `camp deploy --prod` |
| `install_package_missing` | a package name or version does not exist (or is private) | fix it in package.json; a private package needs registry access the server does not have |
| `build_script_missing` | the build runs `build` and package.json has no such script | add a `build` script, or set the app's build command |
| `start_command_missing` | the build finished, but there is no command to start the app | add a `start` script, or set the app's start command |
| `compile_error` | the code did not build | run the same build on your machine, fix the first error shown, deploy again |
| `dockerfile_step_failed` | a Dockerfile instruction failed (it is quoted) | read the output above that line (`failure.command`), reproduce that instruction locally, fix it |
| `build_out_of_memory` | the build ran out of memory. A build has its own limit, 2,048 MB by default, separate from the app's | `camp apps set web --build-memory 4096 && camp deploy --prod`. The server needs that memory free while it builds, so ask the person before going past 2,048 MB on a small server |
| `build_timeout` | the build ran past its time limit (30 minutes by default) and was stopped. Most often it is short of memory and thrashing | read the end of the log; if it stops in a compile step, raise the build memory as above; if it stops at an install or a prompt, fix that; if it is only slow, `camp apps set web --build-timeout 60` |
| `disk_full` | the build was refused before it started because the server's disk has less than 10 GB (or a tenth of a small disk) free | delete apps and old deployments you no longer need, or keep fewer old versions with `camp apps set web --rollback-versions 3`, or add disk space; then `camp deploy --prod` |

### Getting the code

| `kind` | What it means | What to do |
|---|---|---|
| `source_unavailable` | a GitHub deploy: the repository is gone or renamed, the GitHub App lost access, the archive was unsafe, or GitHub could not be reached. The `reason` says which | read `reason` and `nextAction`. For a GitHub that could not be reached, `camp apps sync --force` once. A deleted or renamed repository, or lost access, is for a person to settle: `camp github status` shows where the app is installed |
| `source_too_large` | the code is larger than the server accepts for one deployment | leave build output, downloads and media out of the repository, or have the owner raise `CAMP_MAX_UPLOAD_BYTES`; then `camp apps sync` |

### Starting and the health check

After a build, the platform starts the container and asks the app's **health path** (`/` by default) on the app's **port**, and the app must answer 200 before traffic moves.

| `kind` | What it means | What to do |
|---|---|---|
| `wrong_port` | the app started and prints a port other than the one the platform looks at | `camp apps set web --port 4000 && camp deploy --prod`, or better, make the app read the `PORT` variable it is given |
| `localhost_only` | the app listens on 127.0.0.1 inside its container, so nothing can reach it | make it listen on `0.0.0.0`, deploy again |
| `health_refused` | nothing answered on the port, and the output does not say which port the app uses | make the app listen on `PORT` and on `0.0.0.0`; read `camp logs web --deployment <id>` |
| `health_path_not_found` | the app runs, but the health path answered 404 | `camp apps set web --health-path /` (or your own `/health`), deploy again |
| `health_status_error` | the app answered the health path with an error status | read the app's output in the log: the app itself is failing. The reason says the status |
| `health_timeout` | no answer within the time allowed. The app may still have been starting | check in the log whether it finished starting; make start-up faster, or point the health check at a lighter path with `camp apps set web --health-path <path>` |
| `exited_early` | the app stopped before it was healthy (exit code 0: a script that finished, not a server; or an error, with its last line quoted) | make the start command run a server that keeps listening; for an error, read the last lines |
| `port_in_use` | the app could not listen: the port is taken inside its container | make sure it starts only one server, on `PORT` |
| `missing_env_var` | the app stopped on start-up because a variable is not set (the name is given) | `printf %s "$VALUE" | camp env set NAME --secret` (the value comes from standard input), then `camp deploy --prod`. A variable change reaches the app on the **next** deploy |
| `missing_module` | the app could not load a module (a dependency missing from package.json, or a file of your own that is not there) | the reason says which; fix it and deploy again |
| `start_command_not_found` | the program in the start command is not in the image | check the app's start command and that the program is installed |
| `out_of_memory` | the running app was killed for using more than its memory limit (512 MB by default) | `camp apps set web --memory 1024 && camp deploy --prod`. If it keeps happening, the app is using more than it should |

### Switching traffic

| `kind` | What it means | What to do |
|---|---|---|
| `certificate_not_issued` | the new version is healthy, but the app's new address had no certificate within 120 seconds, so nothing was switched | [Certificates](#certificates). Do not retry in a loop: each failed try counts against Let's Encrypt's limit of 5 failed validations per name per hour |
| `route_not_serving` | a request through the proxy did not reach the new version, so the route was put back | check the proxy is on the project's network: `sudo docker network inspect nomad-prj-<project id>` lists `nomad-caddy` and the app's containers (a missing one is put back within a minute, or restart the server). Then `camp deploy --prod` once. If it fails the same way again, stop and tell the person |
| `proxy_unavailable` | the proxy did not accept the route change | check `nomad-caddy` runs (`sudo docker logs nomad-caddy --tail 50`), then deploy again |
| `address_unavailable` | the server has neither an IP address nor a domain recorded to build an app's address from | the owner runs the installer again with the right `--public-url` ([install guide, section 3](../agents/INSTALL.md#3-the-public-address)) |
| `address_conflict` | the address the app would get is already served by a different app. Nothing was changed | rename this app or its project (the address is built from both): a person decides which |

### Not a fault in the app

| `kind` | What it means | What to do |
|---|---|---|
| `cancelled` | someone cancelled the deployment | nothing is wrong. `camp deploy --prod` to try again |
| `server_restarted` | the server restarted while it was in progress | nothing is wrong with the app. Deploy again |
| `image_missing` | the image of the version to start is no longer on the server | pick another deployment from `camp deployments list`, or build the current code again |
| `unrecognised` | the cause was not recognised | read the last lines and `camp logs --deployment <id>`. If you still cannot say why, give the person the `reason` and the last lines |

A deployment that is stuck rather than failed: `camp deployments cancel <id>`. After a timeout (exit 10) the deployment is **not** cancelled, and its outcome is not known: look at it with `camp deployments get <id>` before running it again.

To go back to the version that worked, `camp rollback web` (look first with `--dry-run`). If a rollback fails, its reason is one of: no earlier deployment with a kept image (`no_previous`), the image was removed by retention (`image_removed`, `image_missing`), the deployment never went live (`never_live`), it is a preview's (`preview`), or the old version started and failed its own check (`did_not_start`, with the diagnosis).

## An app that will not start

If a deployment is `live` but the app does not answer, or answered and stopped:

1. Is it the app? `camp logs web --tail 200` shows its last output. A stack trace or a "cannot connect to database" is the app's.
2. Is it out of memory? `camp usage --range 1h`: memory at its limit means the app was killed and restarted. Raise it: `camp apps set web --memory 1024`, then deploy again (the new limit reaches the app on the next deploy).
3. Did a variable go missing? `camp env list`. A variable set after the live deploy is not in the running app.
4. Is it the health path? `camp apps get web` shows the health path and the port. The server checks every live production app's health path once a minute, and after three failures in a row sends `app.down` to the project's [notification](notifications.md) channels.
5. Was it a change in the last deploy? `camp metrics --range 1h` shows a rise in 5xx or in the 95th percentile after it. Roll back: `camp rollback web --dry-run`, then `camp rollback web --yes`.
6. Does it answer from the server but not from outside? Then it is DNS, a domain or a certificate: below.

A **database** that will not start: `camp db get main` says why (`failed`); `camp db restart main` tries again. See [Databases](databases.md).

## A domain that will not verify

A custom domain is `pending` until the server finds a DNS record that points the name at it. It checks on its own every minute for the first hour, then every 15 minutes for 14 days, then hourly, so most of the time you only have to fix the record and wait. To check now:

```sh
camp domains list
camp domains verify shop.example.com
```

`camp domains list` shows each domain's status and the record it needs. `verify` says what DNS returned and what was expected, and the domain stays pending (the command still exits 0; `check.passed` in `--json` is the answer). Usual causes:

- **The record is not there yet, or is wrong.** An **A record** from the name to the server's public IPv4 address, or for a subdomain a CNAME to the app's automatic address. An apex name (`example.com`) cannot have a CNAME. Check from your own machine, with the DNS tool you have: `nslookup shop.example.com`, or `dig +short shop.example.com`. The old value may still be cached: wait out the record's TTL.
- **The record is proxied** (an "orange cloud" on Cloudflare). The name then resolves to the provider's address, not to the server, and no certificate can be issued. Set the record to "DNS only".
- **A wildcard** needs a wildcard A record (`*` on most providers).
- **The name is refused** when added: an IP address, the server's own names and `sslip.io` names cannot be custom domains; another app already has it (`domain_taken`, exit 11: a person settles which app should have it).
- **A verified domain shows `invalid configuration`:** its DNS no longer points here. It keeps serving, but visitors are probably being sent elsewhere, so fix the record. A `domain.misconfigured` [notification](notifications.md) is sent once, and clears by itself when the record is right.

More: [Custom domains](domains.md) and, for a zone the server manages, [DNS](dns.md).

## Certificates

A certificate is requested from Let's Encrypt by the proxy the first time a name is used. It fails when the name does not reach the server, or when the limits are hit. Check in this order, and stop at the first that is wrong:

1. **DNS.** The name must resolve to the server's address: for the dashboard's name, and for the app's. A missing wildcard record is the usual cause for an app address on a server with a domain.
2. **Ports 80 and 443** must reach the server from the internet. The cloud provider's own firewall is outside the server and is the one you cannot see from it (`ufw` does not apply to Docker's published ports).
3. **Caddy's own account of it**, which names a rate limit when that is the cause:

   ```sh
   sudo docker logs nomad-caddy 2>&1 | grep -i -E "obtain|acme|error|rate" | tail -n 20
   ```

   A line naming `rateLimited` means Let's Encrypt's limits: wait for the window (an hour for failed validations, up to 7 days for the per-domain total) and tell the person; do not retry in a loop.

The full version, including the install itself and a server with an IP address: the install guide's [Certificates](../agents/INSTALL.md#certificates). `camp server doctor` has a `certificates` check, and warns under 14 days left. A server on plain HTTP (an IP address installed without HTTPS) has no certificates and is `ok`.

## Reading an error

Every error from the server has the same shape, and the CLI, the SDK and the MCP tools show it the same way:

```json
{"error":{"code":"missing_scope","message":"The token does not have the scope this action needs.","hint":"Ask the account owner to add the \"domains\" scope to this token, ...","status":403,"detail":{"scope":"domains"}}}
```

- `code` is stable: branch on it. `message` and `hint` say what went wrong and what to do next, and are written for the person or agent reading them.
- `detail` depends on the code. For `forbidden`, `not_found`, `conflict`, `validation_failed`, `rollback_target_unusable` and `upload_unsafe` it has a `reason`, the more exact cause. For `validation_failed`, `detail.issues` lists the fields that are wrong.
- With `--json`, errors are on standard output as `{"error":{...}}` and the exit code is set. Without it they are on standard error.

| `code` | HTTP | CLI exit | What it means and what to do |
|---|---|---|---|
| `auth_required` | 401 | 3 | not signed in. `camp login`, or send a token |
| `session_expired` | 401 | 3 | sign in again |
| `invalid_credentials` | 401 | 3 | the email or password is wrong. See [I cannot sign in](#i-cannot-sign-in) |
| `two_factor_required` | 401 | 3 | the account needs a two-factor code |
| `two_factor_invalid` | 401 | 3 | the code is wrong or was already used: wait for the next one, or use a recovery code |
| `two_factor_locked` | 429 | 9 | too many wrong codes; the lock lasts a while. Wait, or ask the owner to reset it |
| `token_invalid` | 401 | 3 | the token is mistyped, revoked or expired. Make a new one ([Members and access](members-and-access.md#access-tokens)) |
| `setup_link_invalid` | 410 | 6 | the setup link was used or expired. `sudo camp-admin setup-link` makes a new one |
| `invite_invalid` | 410 | 6 | the invite link was used, revoked or expired. Ask for a new one |
| `missing_scope` | 403 | 4 | the token lacks the scope named in `detail.scope`. A person decides: do not retry |
| `forbidden` | 403 | 4 | the role is too low or the action is for someone else. `detail.reason`: `role_too_low`, `owner_only`, `person_only`, `token_only`, `token_project_limit`, `token_needs_all_projects`, `cross_site`, `elevated_scope` |
| `not_found` | 404 | 5 | it does not exist, **or you cannot see it**. List with the matching `list` command. Some have a `reason` (`log_removed`, `github_not_connected`, `repository_not_visible`, `branch_not_found` and others) |
| `validation_failed` | 400 | 6 | the request is wrong. Fix the fields in `detail.issues` and send it again. Reasons include `invalid_request`, `password_policy`, `bad_cursor`, `bad_id` and `bad_state` |
| `conflict` | 409 | 11 | the request clashes with the current state. Read the state, then decide: repeating it will not help. `detail.reason` says which (for example `slug_taken`, `domain_taken`, `already_live`, `too_many_previews`, `smtp_not_configured`, `never_public`). A reason with `limit` says the most allowed |
| `rate_limited` | 429 | 9 | too many requests. Wait `detail.retryAfterSeconds` (or a minute) |
| `upload_too_large` | 413 | 6 | the folder is over the server's limit. Leave out build output and dependencies |
| `upload_unsafe` | 422 | 6 | the archive has paths outside the folder, links or device files. Pack the folder again with `camp deploy` |
| `rollback_target_unusable` | 409 | 7 | that version cannot be rolled back to (`detail.reason`: see above). Pick another from `camp deployments list` |
| `github_needs_https` | 422 | 6 | GitHub needs the server to have an `https://` address. Give it a domain |
| `github_error` | 502 | 7 | GitHub did not accept the request or could not be reached. Try again in a moment, then check the server can reach GitHub and the app is still installed |
| `internal` | 500 | 1 | something went wrong on the server. Try again; if it keeps happening, read `sudo docker logs nomad-server --tail 100` and report it with the time |

A code that a newer server adds, and this table does not have, is told apart by its HTTP status (401 not signed in, 403 refused, 404 not found, 409 conflict, 429 rate limited, 5xx unexpected, any other 4xx a request to fix).

The CLI's exit codes, whatever the error:

| Exit | Meaning |
|---|---|
| 0 | success |
| 1 | unexpected error, including a server this CLI does not understand: compare `camp version` with the server's |
| 2 | usage: unknown command, missing argument or a bad flag. Read the message; with several projects and none named, add `--project <slug>` |
| 3 | not signed in, or the token or session is not accepted |
| 4 | refused: the token lacks a scope or your role does not allow it |
| 5 | not found |
| 6 | validation: the request is not valid |
| 7 | the operation failed: a build, deploy or rollback did not succeed. A failed, cancelled and replaced deploy all exit 7; the last event says which |
| 8 | the server could not be reached: check `$CAMP_SERVER`, then `curl -fsS "$CAMP_SERVER/v1/health"` |
| 9 | rate limited: wait, then try again |
| 10 | timed out. The outcome is **unknown** and the work was not cancelled: look at the state before repeating it |
| 11 | conflict |
| 130 | interrupted (Ctrl-C). Nothing was cancelled |

`camp-admin` has its own codes (0 to 6, and 126 and 127) and so does the installer (10 to 35): they are in the install guide's [section 4](../agents/INSTALL.md#4-verify) and [section 9](../agents/INSTALL.md#9-known-failures-and-their-fixes).

## I cannot sign in

- **`invalid_credentials`.** The email or password is wrong. Sign-in is limited to 8 attempts per email and 20 per address in 15 minutes, so stop trying after a few and wait (`rate_limited`, exit 9).
- **`two_factor_locked`** after 10 wrong codes: wait, or the owner resets it ([Members and access](members-and-access.md#everyone-on-the-server)). If the owner is locked out, run `sudo camp-admin user reset-two-factor <email>` on the server.
- **A forgotten password.** Another person cannot see it, and **no command resets one yet**: `camp-admin` has no such command, and the only path to a new password today is the Account screen of someone who is already signed in. A person who is still signed in somewhere can change their own password there. If the owner has lost both the password and every session, there is no way back in with the tools here; tell whoever supports the server. Do not look for one by editing the database.
- **The setup link** was used or expired: `sudo camp-admin setup-link` makes a new one, if setup is not finished.
- **`camp` says not signed in** (exit 3): the token was revoked or the login file is gone. `camp whoami`, then `camp login` or make a new token.
- **An invite link** says invalid: it works once and for 7 days. Ask for a new one.

## The server is full or slow

- **Disk.** A full disk stops builds, backups and the database. `df -h /var/lib/nomad /var/lib/docker`, and `camp server doctor` (the `disk` check). What uses it: old images and logs (retention removes those of old deployments), backups under `/var/lib/nomad/data/backups`, uploads, and the apps' own data. Deleting data is the person's decision. The server clears unused image layers when it starts, so a restart of the server container can reclaim some space.
- **Memory.** Builds run on the same machine as the apps and the database. Two builds run at once and the rest wait. A big build on a 4 GB server can starve the apps: lower the number of builds by deploying one app at a time, or ask the person about more memory (or swap). `camp usage` and the server's usage show it ([Observability](observability.md#usage-cpu-memory-disk)).
- **Everything is slow.** `sudo docker stats --no-stream`, then `sudo docker logs nomad-server --tail 100`. One app using all the CPU shows in `camp usage`.
- **The dashboard or API does not answer.** `curl -fsS "$PUBLIC_URL/v1/health"` from the server and from another machine. If it answers on the server but not outside, the cloud firewall is closed (ports 80 and 443). If it does not answer at all, `sudo docker ps --filter name=nomad`, `sudo camp-admin doctor`, and [Server administration](server-admin.md).

## Still stuck

Collect, and give the person or whoever supports the server:

- the exact command and its full output (use `--json` and keep `error.code`, `message`, `hint` and `detail`);
- the deployment id and `camp deployments get <id> --json`;
- the output of `camp server doctor --json` and `camp version`;
- the time it happened, because the audit log ([Observability](observability.md#the-audit-log)) and the server's log are searched by time.

Remove secrets first: a token, a variable's value, a connection string or a webhook address. Do not retry a failing action in a loop; every retry of a certificate or a login counts against a limit.

UNVERIFIED: the commands above were checked against the CLI's parser. The failure kinds, their reasons and fixes were read from the server's diagnosis code (`apps/server/src/deploy/diagnose.ts`), the error table from the contract (`packages/schema/src/errors.ts`) and the CLI's exit codes; the certificate and server steps come from the install guide. None of it was reproduced on a live server by this guide's author. The wording of Caddy's log lines was not checked against a real certificate authority, and the sign-in limits are those in the server's code, counted per server process.
