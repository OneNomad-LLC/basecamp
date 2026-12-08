# Server administration

How to look after the server Basecamp runs on once it is installed: check its health, read its logs, upgrade it, know which files matter, and bring it back on another machine. **Installing it is not repeated here**: that is [the install guide](../agents/INSTALL.md), and this guide links to its sections instead of copying them.

You work with the server in two ways:

| | `camp` | `camp-admin` |
|---|---|---|
| Runs | on any machine, over the server's API | **on the server**, with `sudo`, inside the server's container |
| Needs | being signed in as the owner (a token needs the right scope) | root, or the `docker` group, on the server. That is the whole access control |
| Works when the server is down | no | partly: `doctor` and `status` say what the host can see |
| For | everything day to day | what must work with no one signed in: setup link, a token, two-factor reset, doctor, backup, the key, restore, upgrade |

Everything `camp-admin` does is written to the audit log, marked as made from the server.

## `camp-admin`

```sh
sudo camp-admin --help
sudo camp-admin status
sudo camp-admin status --json
sudo camp-admin setup-link --json
sudo camp-admin token create --name my-token --json
sudo camp-admin user reset-two-factor owner@example.com
sudo camp-admin backup
sudo camp-admin doctor
sudo camp-admin upgrade --version 0.2.0 --build-from /usr/local/src/nomad-deploy --dry-run --json
```

| Command | What it does |
|---|---|
| `status` | whether setup is finished, the public address, and whether the database answers (exit 4 when it does not) |
| `setup-link` | prints a new one-time link for the owner to open (the old one stops working). Says so when setup is already finished |
| `token create` | makes a token for the owner with the default scopes only. The secret is printed once: capture it into a variable, never print it. Needs setup finished (exit 3) |
| `user reset-two-factor <email>` | turns off that person's two-factor sign-in and ends their browser sessions. Their tokens keep working. See [Members and access](members-and-access.md#everyone-on-the-server) |
| `backup` | takes a backup of the platform's database now and waits for it |
| `doctor` | the health checks, below |
| `key export` | prints the install key, or writes it to a new file. See [the key](#the-installs-files-and-secrets) |
| `key offsite enable` and `disable` | an optional passphrase-locked copy of the key in the off-server backup |
| `restore` | brings a **new** server back from a backup set: [moving to a new server](#moving-to-a-new-server) |
| `upgrade` | moves to a named version with a rollback built in: [upgrading](#upgrading) |

The exit codes (0 to 6, and 126 and 127 from the wrapper) are in the install guide's [section 4](../agents/INSTALL.md#4-verify). The three you will meet: 3 (setup is not finished), 4 (the database cannot be reached) and 6 (`doctor` found a failed check). **There is no command to reset a forgotten password.** See [Troubleshooting](troubleshooting.md#i-cannot-sign-in).

## Is it healthy

```sh
camp server doctor
camp server doctor --json
sudo camp-admin doctor
```

`camp server doctor` is the owner's, over the API. `camp-admin doctor` is the same checks run on the server, for when the API does not answer. Each check is `ok`, `warn` or `fail`, with what was found and, for anything that is not `ok`, what to do (`fix`). `camp server doctor` exits 7 when any check failed and `camp-admin doctor` exits 6; a warning does not change the exit code, so a scheduled job can run it and alert on the exit code.

The checks: `disk`, `memory`, `docker`, `builder_image`, `certificates`, `backup`, `off_server`, `version`, `migrations`, `services`, `storage` and `compose`. What makes each one warn or fail is in the install guide's [section 13.1](../agents/INSTALL.md#131-the-doctor). In short:

- **Disk and memory** warn under 15% free disk or 10% available memory, and fail under 5% and 3%. A full disk is the usual way a server stops. See [Troubleshooting](troubleshooting.md#the-server-is-full-or-slow).
- **Backups** warn when there has been none, or none for over 26 hours, and fail when the latest failed or its copy off the server failed. `off_server` is `ok` with the message that backups are only on this disk when no target is set: that is a decision to make, see below.
- **Certificates** warn under 14 days left and fail under 3 days, or with none for the server's own name.

Anything that needs a decision (deleting data, giving the server more memory or disk) is the owner's, not an agent's. For an agent: `server_doctor`.

Also useful: the health route needs no sign-in and says whether the server and the proxy answer.

```sh
curl -fsS "$PUBLIC_URL/v1/health"
camp version
```

The answer has a `version`, and `status` must be `ok`, with `database` and `proxy` both `ok` under `checks`. A `degraded` answer is HTTP 200, so read the body, not the exit code of `curl`.

## Logs of the server itself

The platform is three containers: `nomad-server` (the API, the dashboard and the workers), `nomad-postgres` and `nomad-caddy` (the proxy and certificates). An app's own output is not here: see [Observability](observability.md#logs).

```sh
sudo docker ps --filter name=nomad
sudo docker logs nomad-server --tail 100
sudo docker logs nomad-caddy --tail 100
sudo docker logs nomad-postgres --tail 50
```

Read before restarting anything. A restart of `nomad-server` is safe for the apps (their containers are separate) but stops the dashboard and API for a moment, and ends deployments that were in progress (they fail as `server_restarted` and can be run again).

## Updating from the dashboard

The server looks for newer releases itself, and the owner can install one without a terminal. It is the owner's only: no other role sees it.

| Where | |
|---|---|
| Dashboard | **Settings**, the **Updates** card |
| CLI | `camp server update` (what is on offer and how the last update went), `camp server update check`, `camp server update apply` |
| MCP | `get_server_update`, `check_server_update`, `set_server_update_settings`, `start_server_update` |

**The check, and what it sends.** Every 6 hours, and when you press **Check Now**, the server asks GitHub's public API for the releases of `OneNomad-LLC/basecamp`. The request is anonymous: no token and no account, and it says nothing about this server except the product's name and the running version in the `User-Agent` header (`Nomad-Basecamp/0.2.0`). GitHub sees the address the request comes from, as any site does. A server that runs a pre-release is offered pre-releases and full releases; a server on a full release is offered full releases only. A check that fails says why and keeps the list of the last one that worked.

**To turn the check off:** the **Check Automatically** switch on the card, or `camp server update --check-automatically off`. The server then asks GitHub only when you press Check Now (`camp server update check`).

**Breaking changes.** A release is breaking when its notes have a heading `Breaking changes`, or when its major version is above the running one. An update is breaking when any release between the running version and the one you update to is breaking, not only the newest. The card then shows a warning with those releases' notes and asks you to type the version to confirm. The CLI wants `--accept-breaking` and the API `acceptBreaking: true`; without it the update is refused, and the error names the breaking releases. Read their notes and do what they ask first.

**Update Automatically.** Off until you tick it (`camp server update --auto on`). When it is on, a check that finds a newer release starts the update itself, and the server restarts for it. **A release with breaking changes is never installed automatically**: it waits for you, and the server's notification channels get one `update.waiting` message per release (see [Notifications](notifications.md)). A version whose update failed is not tried again automatically.

**What an update does.** The server only asks for it: it writes the version into the `update` folder of its data folder, and the updater on the host does the upgrade (the next section says what an upgrade does and what is put back when it fails) and writes back how it went. The server only ever asks for a release from its own check that is newer than the running version. While it runs, the dashboard and the API are down for a moment; the card keeps asking and shows the new version when the server is back. A failed update shows why, with the last lines of the update's log; so does `camp server update`.

**The update finishes itself.** The installer that runs a dashboard update is the old one already on the host, so host steps of a new release (such as the firewall rules for project networks) wait for a second run with the new installer. The server asks for that run itself, once, for its own version, and restarts again; the card says "finishing the update on the host" meanwhile. Apps move to their project networks only after it. If the run fails or the host has no updater, the card and `camp server doctor` show `sudo camp-admin upgrade --version <running version>`.

- **No updater on the host.** The card, the CLI and the MCP tools show the command to run on the server instead: `sudo camp-admin upgrade --version <version>`.
- **An update that stays `requested` for 10 minutes** was not picked up: check that the updater is running on the server. You can start it again.
- Only one update runs at a time: a second start is refused while one is `requested` or `running`.

## Upgrading

An upgrade replaces the server container: the dashboard and the API are down for a few seconds to a minute. **The apps are not touched**, except that when a release changes the proxy's definition, the proxy restarts and the apps' ports answer nothing for a moment (0.2 seconds in the one measured run, which is not a promise). Ask the people who use the server first.

What happens, in order, and what to run: the install guide's [section 13.2](../agents/INSTALL.md#132-upgrade-to-a-named-version). In outline:

1. Get the source of the new version onto the server (the install guide's [section 1.4](../agents/INSTALL.md#14-get-the-source-onto-the-server)).
2. Look at the plan. It changes nothing:

   ```sh
   sudo camp-admin upgrade --version 0.2.0 --build-from /usr/local/src/nomad-deploy --dry-run --json
   ```

   `plan` says what would be done, and `changed` which containers would be recreated (`["server"]`, or also `postgres` and `caddy`).
3. Run it without `--dry-run`. It builds the new image before touching anything, then saves the platform's database and waits for it, replaces what changed, and waits until the new server is healthy.
4. Check: `camp version` shows the new version, and `camp server doctor` has no failed check.

It refuses a version older than the running one (exit 33), because database changes only go forward. If the new server does not become healthy, the old version, its compose file and the database as it was are put back (exit 34), and the JSON carries the new server's last log lines: tell the person, and do not run the same upgrade again until the cause is fixed. An upgrade that is interrupted after it has begun replacing things (a signal, a dropped SSH session) is put back the same way; if the terminal is gone, what it did is in `/opt/nomad/upgrade-interrupted.log`. Exit 35 means the rollback itself failed: stop, and follow [section 13.3](../agents/INSTALL.md#133-when-an-upgrade-fails). The other exit codes are the installer's: [section 9](../agents/INSTALL.md#9-known-failures-and-their-fixes).

**Keep the backup file the upgrade names** until the person says it can go.

### The updater on the host

The dashboard can run the same upgrade, to a published version. The server cannot replace its own container, so a small part on the host does it: the updater. The installer sets it up at every install and every upgrade, on a server with systemd. The details are in the install guide's [section 13.4](../agents/INSTALL.md#134-updates-from-the-dashboard). In short:

- The server writes a request file in `/var/lib/nomad/data/update/`. The unit `nomad-updater.path` sees it and starts `nomad-updater.service`, which runs `/opt/nomad/updater.sh` as root.
- The runner takes only the version from the request, and runs what `camp-admin upgrade --version <version>` runs: the backup first, the rollback if the new server does not start. It never builds from a checkout, uses another image or forces an older version.
- How it went is in `/var/lib/nomad/data/update/status` (`state` is `running`, `succeeded` or `failed`, with the installer's exit code and a message). The installer's output is in the `log` file beside it. A run that never finished, because the runner was killed or the server lost power, is marked `failed` with `code=interrupted` when the runner next starts (the unit starts it for that, also at the next boot).

```sh
sudo systemctl is-enabled nomad-updater.path
sudo cat /var/lib/nomad/data/update/status
sudo tail -n 40 /var/lib/nomad/data/update/log
```

**A server installed before the updater existed** (from a checkout: every published release has it) gets it at its next upgrade with `--build-from`. Check with the first command above: it prints `enabled`.

**To turn it off:**

```sh
sudo systemctl disable --now nomad-updater.path
sudo rm -f /var/lib/nomad/data/update/updater
```

The first line stops the host from acting on a request. The second tells the server, so the dashboard stops offering the update. Later upgrades leave it off. To turn it on again, enable the unit and put the file back:

```sh
sudo systemctl enable --now nomad-updater.path
printf 'format=1\n' | sudo tee /var/lib/nomad/data/update/updater >/dev/null
```

A server without systemd has no updater: the installer says so in a warning, and `camp-admin upgrade` is the way.

## The install's files and secrets

| What | Where | Why it matters |
|---|---|---|
| The install folder | `/opt/nomad` | `compose.yml` (the platform's three containers), `.env` (settings, **including the database password**), a copy of the installer, the builder's firewall script, the updater's script |
| The data folder | `/var/lib/nomad/data` | uploads, logs, the backups folder (`backups/`), and the updater's folder (`update/`: the dashboard's request, and how the last update went) |
| The updater's units | `/etc/systemd/system/nomad-updater.path` and `nomad-updater.service` | they run an upgrade as root when the dashboard asks: [the updater on the host](#the-updater-on-the-host) |
| **The key file** | `/var/lib/nomad/secrets/secret.key` | opens every secret the server stores. **No backup holds it.** Lose it and every stored secret is lost for good |
| The database | the Docker volume `nomad_pgdata` | the platform's own data |
| Certificates | the Docker volume `nomad_caddy_data` | the certificates and the account with Let's Encrypt |
| The admin command | `/usr/local/bin/camp-admin` | |

Rules, from the install guide's [section 10](../agents/INSTALL.md#10-what-you-must-not-do):

- **Keep a copy of the key off the server.** `sudo camp-admin key export > "$HOME/nomad-install-key.txt"` prints it (and a warning on standard error); move the file to a password manager or another machine you control, then delete it from the server. Do not paste it into a chat or a ticket. Details and the optional locked copy: [section 12.2](../agents/INSTALL.md#122-the-key-file-the-one-thing-you-keep-yourself).
- Do not print `/opt/nomad/.env`, and do not edit it or `compose.yml` unless a guide tells you to.
- Do not delete Docker volumes, containers or networks to "fix" something. `docker compose down -v` deletes the database. Do not delete `nomad_caddy_data`: a new set of certificates counts against Let's Encrypt's weekly limits.
- Do not change the server's firewall (`ufw`, `iptables`). The cloud provider's own firewall is the person's to change, and must allow ports 80 and 443.
- Do not set `CAMP_TRUST_PROXY` to `true`.

The settings in `.env` are written by the installer. A few the guides mention: `CAMP_TLS_ISSUER` (which certificate authority), `CAMP_MAX_UPLOAD_BYTES` (the largest deployment accepted) and `CAMP_ADMIN_NET` (the private admin network). Change one only through the installer where it says so (running it again with the same flags is safe).

There is no uninstall command. [Section 11](../agents/INSTALL.md#11-leaving-it-tidy) lists every container, network, volume, image and file the install makes, so a person who wants to remove it can do it on purpose. Removing the volumes or the key file is permanent.

## Backups that survive the server

The server backs itself up every day, **on its own disk**. A backup on the machine that dies is not a backup. Do these two things once:

1. **A copy off the server.** Give it an S3-compatible bucket, then test it (`camp backups settings`, then `camp backups test-target`). The steps and flags: [Backups](backups.md#a-copy-off-the-server).
2. **The key, off the server.** As above. A backup restores the database but, without the key, every secret in it stays unreadable.

Then restore something to know it works: [Backups, check that it works](backups.md#check-that-it-works). `camp server doctor` has two checks for this (`backup` and `off_server`), and it is worth reading them after a change.

What is backed up and what is not (Redis data, build caches, logs): [Backups](backups.md#what-is-backed-up).

## Moving to a new server

If the server is supported on the new machine (Ubuntu 22.04 or 24.04, or Debian 12, x86-64 or arm64, at least 4 GB of memory), `camp-admin restore` brings the old server back there: the projects, apps, variables, domains, databases with their data and buckets with their files, with every app that was live built again from its kept source (or its GitHub commit). Redis data starts empty.

What you need, and the commands: the install guide's [section 12.5](../agents/INSTALL.md#125-restore-a-whole-server-on-a-new-server). In short:

1. Install the **same version** of the source on the new server (to the end of section 2 of the install guide), and **do not open its setup link**. The restore refuses a server that is set up or has projects.
2. Have the backup set (a copy of the old `/var/lib/nomad/data/backups/`, or the off-server bucket and its keys) and the **key file**.
3. Run `sudo camp-admin restore --from <folder or s3://bucket/prefix> --key-file <path>`. It checks the key first, so a wrong key stops it with nothing changed. The server restarts when it ends.
4. Afterwards, a person points the DNS names of the custom domains and the server's own domain at the new address (certificates are made once they resolve), updates the GitHub App's webhook and callback addresses if the address changed, and deploys by hand anything the report lists under **Needs a person**.

It is safe to repeat with `--force` if it stops part way after the database was replaced, and `--force` on a server that holds anything you want replaces it. Do not use it there.

To change the **address** of the same server (an IP to a domain), see [section 3.3](../agents/INSTALL.md#33-moving-a-server-from-an-ip-address-to-a-domain).

## For agents

- Run `camp server doctor --json` before you change anything, and read each non-`ok` check's `fix`.
- Ask the person before: an upgrade (it restarts the dashboard), anything that deletes data, giving the server more memory or disk, and opening or closing ports.
- Never print the key file, `.env`, a setup link or a token. Put them in variables and say that you did.
- If `camp` cannot reach the server, use `sudo camp-admin doctor` and `sudo docker ps --filter name=nomad` before anything else.

UNVERIFIED: the commands were checked against the CLI's parser and the `camp-admin` help, and the doctor's thresholds and the upgrade's order were read from the install guide and the code. This guide's author did not run an upgrade, a restore or `camp-admin` on a real server. The install guide records what was and was not run (its last section): the upgrade and the restore were exercised only in automated tests on one machine with Docker Desktop, never between two real servers, and nothing is published at `ghcr.io` yet, so an upgrade today is built from a checkout (`--build-from`). Updating from the dashboard was exercised in automated tests with a stand-in for GitHub and for the host's updater, never with a real release on a real server.
