# Install Nomad Deploy: a guide for an AI agent

You are an AI agent with a shell on a fresh Linux server, or SSH access to one. A person asked you to install Nomad Deploy on it. Follow this file from top to bottom. It is complete: you need no other source. Every command below was run, and the output shown is real unless the text says UNVERIFIED.

## What you will have done at the end

1. Checked the server and run the installer's dry run, which changes nothing.
2. Installed Nomad Deploy: Docker if it is missing, then the server, Postgres and Caddy as containers.
3. Handed the person one setup link. They open it and choose the owner's email and password. That is the only step that needs a person.
4. Made your own access token on the server and signed the `nd` command line in with it.
5. Deployed a small sample app, broken it on purpose, seen the old version keep serving, and rolled back.

## What you need before you start

- Root, or `sudo` without a password prompt, on the server.
- A server that passes the installer's own checks. They are exactly these (read from `install/install.sh`):
  - Ubuntu 22.04, Ubuntu 24.04 or Debian 12. Nothing else is supported.
  - x86-64 or arm64.
  - At least 2 GB of memory (the installer's limit is 1800 MB as the server reports it).
  - At least 10 GB free where Docker keeps images, and 1 GB free for the data directory.
  - Ports 80 and 443 free on the server, and reachable from the internet. If the provider has a cloud firewall, ports 80 and 443 must be open in it.
- The server's public IPv4 address. Ask the person if you do not know it. Do not guess.
- The person, available once, a few minutes after the install finishes.

## How this file is marked

| Mark | Meaning |
|---|---|
| a `sh` code block | commands you run, exactly as written. A test parses every `nd` command in them with the real CLI. |
| a `text` or `json` code block | output you should see. Numbers, ids and times differ on your run. |
| a `sh-future` code block | a command that does not work yet. Do not run it. |
| `UNVERIFIED:` | not run by the author. Run it, but do not rely on its output being exactly as shown. |
| an upper-case word in angle brackets | a value that does not exist yet and is listed in the placeholder table below. |
| `$NAME` | a shell variable you set in a block above it. |

Lines that start with `# on the server` run on the server. Lines that start with `# on the CLI machine` run where `nd` runs. They can be the same machine. If you reach the server over SSH, run the server blocks there, for example `ssh "$SSH_TARGET" 'sudo sh -s' < block.sh`, or one command at a time with `ssh "$SSH_TARGET" sudo ...`.

If your shell forgets variables between commands, set the variables again at the top of every command you run.

## Placeholders

Nothing is published yet, so some values do not exist. Where one is needed, this file uses a placeholder. When publishing is decided, fill these in and replace the one section named "Published install". Every placeholder in this file is in this table, and a test checks it.

| Placeholder | What goes there |
|---|---|
| `<REPO-URL>` | the address the source repository is cloned from. Today: the address you were given for this repository, which is where you got this file |
| `<INSTALL-URL>` | the address of the install script for a one-line install. It must also deliver `compose.yml` and `nd-admin`; how is undecided (Q-13) |
| `<IMAGE-REF>` | the published server image, for `--image` |
| `<NPM-PACKAGE>` | the published command-line package, for `npm install -g` |

These names are stand-ins today and will change with the final name (Q-1). Use them exactly as written now.

| Stand-in | Today |
|---|---|
| product name | `Nomad Deploy` |
| command line | `nd` |
| server admin command | `nd-admin` |
| name prefix of containers, networks and volumes | `nomad` |
| install directory and data directory | `/opt/nomad` and `/var/lib/nomad` |
| package scope | `@nomad-deploy` |

## The state of things today

Nothing is published. There is no server image to pull and no package on npm. So this file uses the path that works today:

- You put a copy of the repository on the server and the installer builds the server image there (`--build-from`).
- You run the command line from a copy of the repository too. Section 6.1 installs Node 24 and pnpm for it under your home folder, from a pinned download.

The path that will work once publishing is decided is in the section "Published install (not available yet)". It is one `curl | sh` line and one `npm install -g`.

The public address has limits today. The only address that works for deploying apps is `http://` plus the server's IPv4 address, with no port and no domain name. Section 3 says why and what happens otherwise.

## 1. Checks first

These commands only read. Run all of them. Stop at the first one that fails and follow its row in section 9.

### 1.1 Who you are, and the tools you need

```sh
# on the server
id -u
sudo -n true && echo sudo-ok
command -v git tar curl sed awk sha256sum
```

```text
0
sudo-ok
/usr/bin/git
/usr/bin/tar
/usr/bin/curl
/usr/bin/sed
/usr/bin/awk
/usr/bin/sha256sum
```

- `id -u` prints `0` when you are root. If it does, leave `sudo` off every command in this file. If it prints anything else, `sudo-ok` must follow. If it does not, stop and tell the person you need root or passwordless sudo.
- If `git` is missing and you want to clone, run `sudo apt-get install -y git`. If `tar`, `sed`, `awk`, `curl` or `sha256sum` (package `coreutils`) is missing, install it the same way.
- On a fresh server the first lines print before `sudo-ok`: `sudo -n true` asks for nothing when it is allowed. (The output above is shown as it looks on a normal server. UNVERIFIED on a real server: this container had no sudo, so only `id -u` and the `command -v` line were run there.)

### 1.2 A new server's first minutes

A new cloud server runs first-boot setup (`cloud-init`) and then automatic updates for the first few minutes. Both hold apt's locks, and Docker cannot be installed while they do. You only need this step if Docker is not installed (`command -v docker` prints nothing).

The installer waits for apt by itself: every apt command it runs waits up to 10 minutes for the lock (and says `waiting for another apt process to finish` on stderr while it does). This was run for real: an installer started while another apt process held both of apt's locks waited, and then installed Docker. So you do not need a wait loop of your own. If you want to see first-boot setup finish before you begin, this waits for it:

```sh
# on the server
command -v cloud-init >/dev/null && cloud-init status --wait
```

```text
status: done
```

UNVERIFIED on a real server: the output above is from the cloud-init documentation. `cloud-init` may exit with 2 (done, with recoverable errors) on a healthy droplet: that is not a failure. If it is not installed, nothing is printed and nothing needs waiting for. Do not kill any process that holds the apt lock. If the installer exits 16 after its 10 minutes, find out what holds apt (`ps aux | grep -E 'apt|dpkg'`), tell the person, and run the installer again later.

### 1.3 The firewall

Look at the server's firewall, so you know what you are dealing with. This only reads:

```sh
# on the server
sudo ufw status
```

```text
Status: inactive
```

- `Status: inactive`, or the command is not found: nothing to do.
- `Status: active`: change nothing. Do not run `ufw allow`, `ufw enable` or `ufw reset`.

`ufw` does not decide who can reach Nomad Deploy. Docker publishes ports 80 and 443 for Caddy with its own firewall rules, which are applied before `ufw`'s, so those two ports are reachable from the internet whether or not `ufw` allows them (and a `ufw allow` for them changes nothing). UNVERIFIED on a real server: this is Docker's documented behaviour, and it was not run here, nor was the `ufw` output above (it is from the ufw documentation).

What can block ports 80 and 443 is a cloud firewall: one set in the provider's console, outside the server, which cannot be read from the server. You find out in section 4, from another machine. If you know the provider has one, ask the person to allow inbound TCP 80 and 443 now (and 22 for SSH, if it is not already).

### 1.4 Get the source onto the server

Put a copy of the repository at `/usr/local/src/nomad-deploy` on the server. Use the first way that works.

Way A, the server can clone it:

```sh
# on the server
export CHECKOUT=/usr/local/src/nomad-deploy
sudo git clone --depth 1 <REPO-URL> "$CHECKOUT"
```

Way B, you have a copy on your own machine and the server cannot clone. Make an archive without `node_modules` and `.git`, copy it over SSH, unpack it:

```sh
# on the CLI machine, in the folder that holds the repository
tar --exclude=node_modules --exclude=.git -czf /tmp/nomad-deploy-src.tgz -C "$REPO_DIR" .
scp /tmp/nomad-deploy-src.tgz "$SSH_TARGET":/tmp/nomad-deploy-src.tgz
ssh "$SSH_TARGET" 'sudo mkdir -p /usr/local/src/nomad-deploy && sudo tar -xzf /tmp/nomad-deploy-src.tgz -C /usr/local/src/nomad-deploy'
```

`$REPO_DIR` is the folder on your machine with `package.json` and `install/` in it. Verified: this `tar` command, and unpacking its output, give a tree that the CLI runs from (section 6). UNVERIFIED: the `scp` and `ssh` lines.

Check what arrived:

```sh
# on the server
export CHECKOUT=/usr/local/src/nomad-deploy
ls "$CHECKOUT/install" "$CHECKOUT/apps/server/Dockerfile"
```

```text
/usr/local/src/nomad-deploy/apps/server/Dockerfile

/usr/local/src/nomad-deploy/install:
compose.yml
install.sh
nd-admin
```

All of `install.sh`, `compose.yml`, `nd-admin` and `apps/server/Dockerfile` must be there. If one is missing, the copy is incomplete: copy again.

### 1.5 The installer's dry run

The dry run runs every check the real install runs and prints what the install would do. It changes nothing and installs nothing. Set the address first: it is the server's public IPv4 address.

```sh
# on the server
export SERVER_IP="<the server's public IPv4 address>"
export PUBLIC_URL="http://$SERVER_IP"
export RUN_DIR="$HOME/nd-install-run"
mkdir -p -m 700 "$RUN_DIR"
RESULT="$(sudo sh "$CHECKOUT/install/install.sh" --dry-run --json --build-from "$CHECKOUT" --public-url "$PUBLIC_URL" 2>"$RUN_DIR/dry-run.log")"
echo "exit $?"
printf '%s\n' "$RESULT"
```

`$RUN_DIR` is a folder only you can read (mode 700), in your home folder: the installer's output files go there, not to `/tmp`, where their names are guessable and other users could read them. Stdout is exactly one JSON object. Progress goes to stderr, which the command above saves in `$RUN_DIR/dry-run.log`. A dry run takes no lock, so it works while a real run is going (it says so on stderr). A passing run (this one was run in `ubuntu:24.04`, with Docker not installed, which is the normal state of a fresh server):

```text
exit 0
{"ok":true,"dryRun":true,"publicUrl":"http://203.0.113.7","setupUrl":null,"setupComplete":null,"keyFile":"/var/lib/nomad/secrets/secret.key","dataDir":"/var/lib/nomad","version":null,"plan":["install Docker Engine and the compose plugin from https://download.docker.com/linux/ubuntu (noble, stable) with apt","create the directories /var/lib/nomad/data and /var/lib/nomad/secrets (mode 700) and /opt/nomad","write /opt/nomad/.env (mode 600, with a new random database password that is never printed) and /opt/nomad/compose.yml","create the Docker network nomad-apps (Caddy, the server and the app containers join it; private networks and volumes are created by compose)","build the server image nomad-server:local from /src/apps/server/Dockerfile","start nomad-postgres (postgres:17.6-alpine, not published), nomad-server (migrations run on start), nomad-caddy (caddy:2.11.2-alpine, ports 80 and 443)","wait up to 180s for the server's health route (/v1/health)","route 203.0.113.7 to the server through Caddy (over the private admin network, which is the only address the server trusts forwarded headers from)","prepare the automatic builder image (downloads BuildKit and Railpack, once)","install nd-admin to /usr/local/bin/nd-admin","print the setup link (or say setup is complete)"]}
```

(Your `--build-from` path is `/usr/local/src/nomad-deploy`, so the build line reads that path.) The log file, `cat "$RUN_DIR/dry-run.log"` (the plan is printed last, and only when every check passed):

```text
ok    running as root
ok    operating system ubuntu 24.04 (noble)
ok    architecture x86_64
ok    memory 15545 MB
ok    disk 876914 MB free for Docker, 876914 MB free for data
ok    ports 80 and 443 are free
ok    Docker is not installed; it would be installed
ok    install files found in /src/install
ok    server image: nomad-server:local (build)
ok    public address: http://203.0.113.7

Dry run: every check passed. Nothing was changed. This is what a real run would do:
  would: install Docker Engine and the compose plugin from https://download.docker.com/linux/ubuntu (noble, stable) with apt
  would: create the directories /var/lib/nomad/data and /var/lib/nomad/secrets (mode 700) and /opt/nomad
  would: write /opt/nomad/.env (mode 600, with a new random database password that is never printed) and /opt/nomad/compose.yml
  would: create the Docker network nomad-apps (Caddy, the server and the app containers join it; private networks and volumes are created by compose)
  would: build the server image nomad-server:local from /src/apps/server/Dockerfile
  would: start nomad-postgres (postgres:17.6-alpine, not published), nomad-server (migrations run on start), nomad-caddy (caddy:2.11.2-alpine, ports 80 and 443)
  would: wait up to 180s for the server's health route (/v1/health)
  would: route 203.0.113.7 to the server through Caddy (over the private admin network, which is the only address the server trusts forwarded headers from)
  would: prepare the automatic builder image (downloads BuildKit and Railpack, once)
  would: install nd-admin to /usr/local/bin/nd-admin
  would: print the setup link (or say setup is complete)
The encryption key would be created at /var/lib/nomad/secrets/secret.key on first start. Back it up: losing it loses every stored secret.
```

How to read the JSON:

| Field | Meaning |
|---|---|
| `ok` | `true`: every check passed and the exit code is 0. `false`: at least one check failed. |
| `dryRun` | always `true` here. |
| `publicUrl` | the address the install would use. It must be the address you passed. |
| `setupUrl`, `setupComplete`, `version` | always `null` in a dry run. |
| `keyFile` | where the encryption key will be created. Section 9 says what that means. |
| `dataDir` | where uploads and logs go. |
| `plan` | what the real run would do, one step per item. Only on success. |
| `error.code` | the first failed check, as a name. Section 9 has a row for each. |
| `error.message` | what is wrong, in a sentence. |
| `error.hint` | what to do about it. |
| `otherFailures` | every other failed check, each with `code`, `exitCode`, `message` and `hint`. Only when `ok` is `false`. |

The process exit code is the exit code of the first failed check, not the largest. A failed run prints no plan (a plan next to a failed check would read as if the install could go ahead, and `plan` is not in the JSON). Its last two stderr lines are `Dry run: N check(s) failed (name, name). Nothing would be done until they pass: fix them and run the dry run again.` and `Nothing was changed. Exit code C.`

Read `error` and every item of `otherFailures`. Fix what you can fix by yourself using section 9. If something you cannot fix remains, stop and tell the person.

#### The server is too small (the failure path)

If the server has too little memory, the dry run exits 13 and changes nothing. This is the real output when the server reports 1024 MB (run in a container with that value forced):

```text
exit 13
{"ok":false,"dryRun":true,"error":{"code":"too_little_memory","message":"This server has 1024 MB of memory; the minimum is 2 GB.","hint":"Use a server with at least 2 GB of memory (or add swap and a larger plan). Nothing was changed."},"otherFailures":[]}
```

Do this and nothing else: do not install, do not add swap, do not retry. Tell the person, in these words with the real numbers filled in:

> I did not install Nomad Deploy. The server has 1024 MB of memory and the minimum is 2 GB. The installer stopped with exit code 13 and changed nothing on the server. I can install it on a server with at least 2 GB of memory (or on this one after you resize it). Tell me when that is ready.

Several failures at once look like this (memory, disk and no source given, run together). The exit code is 13, the first one, and the others are listed:

```text
exit 13
{"ok":false,"dryRun":true,"error":{"code":"too_little_memory","message":"This server has 1024 MB of memory; the minimum is 2 GB.","hint":"Use a server with at least 2 GB of memory (or add swap and a larger plan). Nothing was changed."},"otherFailures":[{"code":"too_little_disk","exitCode":14,"message":"Only 2000 MB free where Docker keeps its images; the minimum is 10240 MB.","hint":"Free some space or use a bigger disk."},{"code":"no_image","exitCode":18,"message":"No server image to use: nothing is published yet and no flag was given.","hint":"Pass --image <reference> to use a published image, or --build-from <path to a checkout> to build it here."}]}
```

#### Installer flags

| Flag | What it does |
|---|---|
| `--dry-run` | runs every check, prints the plan, changes nothing |
| `--json` | one JSON object on stdout; progress on stderr |
| `--public-url` | the address people use: `http://` and the server's IPv4 address, no port, no domain name, no IPv6 (exit 2 otherwise). Always pass it (section 3) |
| `--image` | use a published server image. Not available today |
| `--build-from` | build the server image from a checkout. Use this today |
| `--data-dir` | where uploads, logs and the key live. Do not change it |
| `--help` | print the flags and exit codes |

## 2. Install

The install takes 3 to 30 minutes, longer than a tool call or an SSH session can be trusted to last, so you start it in the background and poll it. It keeps running if your shell or your SSH connection ends. Start it once:

```sh
# on the server
export RUN_DIR="$HOME/nd-install-run"
mkdir -p -m 700 "$RUN_DIR"
rm -f "$RUN_DIR/exit" "$RUN_DIR/result.json" "$RUN_DIR/install.log"
nohup sh -c 'sudo sh "$1/install/install.sh" --json --build-from "$1" --public-url "$2" >"$3/result.json" 2>"$3/install.log" </dev/null; echo $? >"$3/exit"' sh "$CHECKOUT" "$PUBLIC_URL" "$RUN_DIR" >/dev/null 2>&1 &
```

Then poll. Run this block again and again until it says `finished`; each run waits up to two minutes:

```sh
# on the server
export RUN_DIR="$HOME/nd-install-run"
n=0; while [ ! -f "$RUN_DIR/exit" ] && [ "$n" -lt 12 ]; do n=$((n+1)); sleep 10; done
if [ -f "$RUN_DIR/exit" ]; then echo "finished: exit $(cat "$RUN_DIR/exit")"; else echo "still running"; fi
tail -n 3 "$RUN_DIR/install.log"
```

- The files are in `$RUN_DIR`, a folder only you can read: `install.log` (progress and errors, safe to read), `result.json` (the one JSON object, which holds the setup link: never print it), and `exit` (the exit code, written when the run ends).
- Start it once. It never asks a question and never reads input. A second run while the first is going is refused with exit 26 and changes nothing; the lock is released on every way out, so a crash does not leave one behind.
- It takes about 3 to 10 minutes the first time. Most of that is building the server image and downloading the builder. UNVERIFIED on a real server; the droplet run (task 1.44) records real times. If Docker is missing it also installs Docker from Docker's own apt repository first, and waits up to 10 minutes for a new server's first updates to let go of apt.
- Poll for up to 30 minutes. If `find "$RUN_DIR/install.log" -mmin +10` prints the file, nothing was written for 10 minutes: it is stuck. Read the last 40 lines (`tail -n 40 "$RUN_DIR/install.log"`), then treat it as exit 1.
- If the polling block never prints `finished` because the file `exit` never appears and `pgrep -f install.sh` finds nothing, the run was killed (for example by a reboot): read `install.log`, then start it again. Running it again is safe.

When it has finished, read the exit code and the result into variables (the result holds the setup link, so it is never printed):

```sh
# on the server
export RUN_DIR="$HOME/nd-install-run"
INSTALL_EXIT="$(cat "$RUN_DIR/exit")"
RESULT="$(cat "$RUN_DIR/result.json")"
echo "exit $INSTALL_EXIT"
```

The progress, from `$RUN_DIR/install.log`, with the Docker build output left out (the build prints a few hundred lines of its own). In this capture the install used the name prefix `ndg7a1` and a data directory under `/tmp`, so it could run beside other work; on a normal server `ndg7a1` reads `nomad` and the paths read `/var/lib/nomad` and `/opt/nomad`:

```text
==> Checking this server
ok    running as root
ok    operating system ubuntu 24.04 (noble)
ok    architecture x86_64
ok    memory 15545 MB
ok    disk 877057 MB free for Docker, 1554 MB free for data
ok    ports 23417 and 23418 are free
ok    Docker 29.9.3 with compose
ok    install files found in /src/install
ok    server image: nomad-server:local (build)
ok    public address: http://203.0.113.9
==> Preparing the server
==> Writing the install files in /tmp/ndg7a1/opt
ok    env file written (mode 600)
ok    compose.yml written
ok    network ndg7a1-apps created
==> Building the server image from /src
==> Starting Postgres
==> Starting the server (it runs its database migrations)
==> Starting Caddy
==> Waiting for the server to answer its health route
ok    server healthy, address routed, encryption key present
==> Preparing the automatic builder image (first install only; this downloads BuildKit and Railpack)
ok    builder image ready
==> Installing nd-admin
ok    nd-admin installed at /usr/local/bin/nd-admin
==> Getting the setup link
```

On a real server the Docker, `ports` and `memory` lines differ. If Docker was installed by the run, a line `ok    Docker installed` appears after `==> Installing Docker ...`. UNVERIFIED: that path (apt install of Docker) has not been run on a real server.

On success the exit code is 0 and `$RESULT` is one JSON object (this is real; the token is cut):

```json
{"ok":true,"publicUrl":"http://203.0.113.9","setupUrl":"http://203.0.113.9/setup#token=<cut>","setupComplete":false,"keyFile":"/tmp/ndg7a1/data/secrets/secret.key","dataDir":"/tmp/ndg7a1/data","version":"0.0.0","changed":["postgres","server","caddy"]}
```

| Field | Meaning |
|---|---|
| `ok` | `true` on success. On failure: `{"ok":false,"error":{"code","message","hint"}}`, the exit code is not 0, and there are no other fields. |
| `publicUrl` | the address the server uses. Check that it is the one you passed. |
| `setupUrl` | the one-time link for the owner, or `null` when setup is already complete. It is a secret until the person has used it. |
| `setupComplete` | `false`: an owner does not exist yet. `true`: one does. |
| `keyFile` | where the encryption key is. Back it up (section 11). |
| `dataDir` | uploads and logs. The database is in the Docker volume `nomad_pgdata`. |
| `version` | the server's version. |
| `changed` | which containers were created or replaced by this run. A second run with nothing to change prints `[]`. |

Take the fields you need out of `$RESULT` without printing the link:

```sh
# on the server
SETUP_URL="$(printf '%s' "$RESULT" | sed -n 's/.*"setupUrl":"\([^"]*\)".*/\1/p')"
KEY_FILE="$(printf '%s' "$RESULT" | sed -n 's/.*"keyFile":"\([^"]*\)".*/\1/p')"
[ -n "$SETUP_URL" ] && echo "setup link captured"
rm -f "$RUN_DIR/result.json"
```

```text
setup link captured
```

The last line deletes `result.json`, which holds the link. If you lose the variables before you have handed the link over, `sudo nd-admin setup-link --json` makes a new one (section 5).

If the exit code is not 0, read `$RESULT` (it holds `error.code`, `error.message` and `error.hint`), read `tail -n 40 "$RUN_DIR/install.log"`, and go to section 9. Running the installer again is safe: it keeps the database password and the key and never recreates a volume.

## 3. The public address

Always pass `--public-url`. The installer can guess the address from the server's routing table, but on a cloud server with a private network address it guesses wrong, and a wrong address is hard to notice.

What is supported today:

- `http://` followed by the server's public IPv4 address. No port. No domain name. Example: `http://203.0.113.9`. This works, end to end. The installer's guess takes this form too.
- Apps get addresses of the form `http://<app>-<project>[-<hash>].<ip with dashes>.sslip.io`, which a public service (sslip.io) resolves to the server's IP address. The `-<hash>` part, 8 hex characters of a hash of the two slugs, appears when the app's slug or the project's slug contains a dash (as `sample-app` does), so two different apps never get the same address. Never build an address yourself: read it from the deploy's output (section 7). (Looking up such a name is a DNS question to that public service: it learns the name, and nothing about the server is reported to it.) The machine that fetches an app needs to resolve `*.sslip.io`.

What does not work yet, and what happens:

- A domain name (`https://deploy.example.com`), a port in the address (`http://203.0.113.9:8080`) and an IPv6 address (`http://[2001:db8::1]`). The installer refuses all three with exit code 2 (`usage`) and says what is supported. The reason: the automatic app addresses are built from the server's IPv4 address and the addresses the server reports carry no port, so a domain or a port could not make working app addresses. Domains arrive in phase 2. The server's own code can build addresses from an IPv6 address, but the installer's routing and address detection are only exercised with IPv4, so it refuses IPv6 rather than guess. The dry run reports the refusal like any failed check, so run it first.
- `https://`. Nothing answers on port 443 yet, and the session cookie would be marked secure. Phase 2 adds HTTPS.

If the dry run's `publicUrl` has a private address (`10.x.x.x`, `172.16.x.x` to `172.31.x.x`, `192.168.x.x`, `100.64.x.x` to `100.127.x.x`, `127.x.x.x`, `169.254.x.x`), the installer printed `warning: the address found, ... is a private one` on stderr. Do not install with it. Get the real public address from the person and pass it.

Finding the public address from the server. Ask the person first; these only let you check what they said. On a DigitalOcean droplet the provider's metadata service (an address only the server can reach) tells it, and any server can ask a public service what address its requests come from:

```sh
# on the server
curl -fsS --max-time 10 http://169.254.169.254/metadata/v1/interfaces/public/0/ipv4/address
curl -4 -fsS --max-time 10 https://api.ipify.org
```

```text
203.0.113.9
203.0.113.9
```

UNVERIFIED: neither was run on a real server. The first works on DigitalOcean only and prints nothing useful elsewhere. The second sends the server's own address back to a third party's web service (api.ipify.org): it is a way to check, not part of the install, and the installer never does it. Use an address only when the person confirms it.

The address can be changed later by running the installer again with a different IPv4 `--public-url`. It recreates the server container, and the setup link, if setup is not complete, changes with it. Do not change it after the person has set up unless the address was wrong.

## 4. Verify

Check the server through the public address, from the server:

```sh
# on the server
HEALTH="$(curl -fsS "$PUBLIC_URL/v1/health")"
printf '%s\n' "$HEALTH"
printf '%s' "$HEALTH" | grep -q '"status":"ok"' && echo "healthy" || echo "NOT healthy: read the checks above"
```

```json
{"status":"ok","version":"0.0.0","checks":{"database":"ok","proxy":"ok"}}
healthy
```

`status` must be `ok`, with `database` and `proxy` both `ok`. `curl -f` only fails on an HTTP error status, and the health route answers 200 with `"status":"degraded"` when a part is failing, so the body is what you check, not the exit code of `curl`. If curl fails or `status` is not `ok`, go to section 9. (The server container's own health check, which the installer waits for, requires `database` to be `ok` and ignores `proxy`.)

Check it from another machine too. A cloud firewall that blocks port 80 does not stop a request from the server to its own public address, so the check above cannot find it. Run the same curl from your own machine (the CLI machine) if it is not the server:

```sh
# on the CLI machine
curl -fsS -m 10 "$PUBLIC_URL/v1/health" | grep -q '"status":"ok"' && echo "healthy from here" || echo "NOT healthy from here"
```

If that times out while the server's own check passes, the cloud firewall blocks port 80 (not `ufw`: section 1.3): section 9, "Firewall closed". If you have no other machine, the person's opening of the setup link in section 5 is that check.

Then the admin command. It runs on the server and needs `sudo`:

```sh
# on the server
sudo nd-admin status --json
```

```json
{"ok":true,"setupComplete":false,"hasLiveSetupLink":true,"publicBaseUrl":"http://203.0.113.9","database":"reachable"}
```

| Field | Meaning |
|---|---|
| `setupComplete` | `true` when the owner exists. |
| `hasLiveSetupLink` | `true` when an unused, unexpired setup link exists. |
| `publicBaseUrl` | the address the server uses. |
| `database` | `reachable` or `unreachable`. If `unreachable` the exit code is 4. |

Healthy right after an install: `ok` true, `setupComplete` false, `hasLiveSetupLink` true, `database` `reachable`, exit code 0.

`nd-admin` takes `status`, `setup-link` and `token create`, each with `--json`, and exits with these codes. The wrapper `nd-admin` adds 126 and 127 before the command runs.

#### nd-admin exit codes

| Code | Meaning | What to do |
|---|---|---|
| 0 | success (`setup-link` also exits 0 when setup is already complete) | go on |
| 1 | unexpected error | read stderr; run `docker logs nomad-server`; stop and report if the cause is not clear |
| 2 | bad usage, or the server's environment is incomplete | fix the command; the message names the problem |
| 3 | setup is not complete | `token create` before the person has finished setup: wait for the person (section 5) |
| 4 | cannot reach the database | `docker ps` must list `nomad-postgres` as healthy; run the installer again |
| 5 | refused, for example an unknown project or a date in the past | read the message |
| 126 | the server container is not running | `docker ps -a`; run the installer again |
| 127 | Docker is not installed or not on PATH | run it with `sudo`; check `command -v docker` |

## 5. The one step that needs a person

Hand the person the setup link, which is in `$SETUP_URL`. You print it to the person once, and nowhere else.

Say exactly this, with the link filled in:

> Nomad Deploy is installed. To finish, open this link in your browser: `<the setup link>`. It asks for an email address and a password: those become the owner account. Choose a password you do not use anywhere else, because this version has no HTTPS yet and the page loads over plain http, so use a network you trust. Do not tell me the password; I do not need it and must not have it. The link works once and expires in 24 hours. If it stops working, tell me and I will make a new one. Tell me when you are done.

Rules, with no exceptions:

- Never open the link yourself. Never fetch it with curl. Never call the setup API. It would make you the one who chose the owner's password.
- Never choose the owner's password, and never ask the person for it.
- Do not run `nd-admin setup-link` while the person is still using the link. It makes a new link and the earlier one stops working at once. There is only ever one live link.

How you know setup is complete, without the person saying so. Poll the status every 10 seconds, for at most 30 minutes:

```sh
# on the server
i=0
until sudo nd-admin status --json | grep -q '"setupComplete":true'; do i=$((i+1)); [ "$i" -ge 180 ] && break; sleep 10; done
sudo nd-admin status --json
```

The loop ends when `setupComplete` is `true`, or after 180 tries. After it, read the last status: if `setupComplete` is `true`, go on. If it is still `false`, the person has not finished. Tell them the link is still valid (24 hours), and stop polling. Do not make a new link unless the person says it does not work, or `hasLiveSetupLink` is `false`.

When setup is done:

```json
{"ok":true,"setupComplete":true,"hasLiveSetupLink":false,"publicBaseUrl":"http://203.0.113.9","database":"reachable"}
```

If the link expired (24 hours passed, or `hasLiveSetupLink` is `false` with `setupComplete` `false`), make a new one and hand over the new link only:

```sh
# on the server
sudo nd-admin setup-link --json
```

```json
{"ok":true,"status":"link_created","url":"http://203.0.113.9/setup#token=<cut>","expiresAt":"2026-12-04T10:03:34.376Z","message":"Open this link in a browser to create the owner account. It works once."}
```

Once the owner exists the same command answers, with exit code 0 and no link:

```json
{"ok":true,"status":"setup_complete","message":"Setup is already complete: this server has an owner. Sign in as the owner."}
```

## 6. Your own access

You need the `nd` command, then a token that is yours.

### 6.1 The command line

`nd` needs Node 24 or newer and pnpm 10. A fresh server has neither, and this guide does not assume them. It installs both under your own home folder (no root needed, nothing outside `$HOME`), then runs the command line from a copy of the repository. There is one way to do it, in three steps. Run them on the CLI machine (the server, if that is where you work). The steps use only these downloads, and nothing is piped from the network into a shell:

| What | From | How it is checked |
|---|---|---|
| Node 24.23.0, the same version the server image uses | `https://nodejs.org/dist/v24.23.0/`, the official release archive | its SHA-256, written in the block below, must match before anything is unpacked |
| pnpm 10.34.6 (through `corepack`, which ships with Node 24) and about 150 packages for the command line | `registry.npmjs.org` | the repository's `pnpm-lock.yaml` pins every version and hash, and `--frozen-lockfile` refuses anything else |

Step 1, Node. If `node -v` already prints `v24` or higher, skip to step 2. The SHA-256 values are those of the two Linux archives on nodejs.org for this version (the x86-64 and arm64 ones), the same values as in that release's `SHASUMS256.txt`:

```sh
# on the CLI machine
NODE_VERSION=24.23.0
case "$(uname -m)" in
  x86_64) NODE_ARCH=x64; NODE_SHA256=87245483164e626bcc267117435d5642609c53df37a26cc51d9545cc9956b49a ;;
  aarch64|arm64) NODE_ARCH=arm64; NODE_SHA256=bf65da170e4379961830989f2ae8e56cc537797ff836568da955ea66a267a7fd ;;
  *) echo "unsupported CPU: $(uname -m)"; exit 1 ;;
esac
NODE_DIR="$HOME/.local/opt/node-v$NODE_VERSION-linux-$NODE_ARCH"
mkdir -p "$HOME/.local/opt" "$HOME/.local/bin"
NODE_TMP="$(mktemp -d)"
curl -fsSL --connect-timeout 20 --max-time 600 --retry 3 -o "$NODE_TMP/node.tar.gz" "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-$NODE_ARCH.tar.gz"
echo "$NODE_SHA256  $NODE_TMP/node.tar.gz" | sha256sum -c -
tar -xzf "$NODE_TMP/node.tar.gz" -C "$HOME/.local/opt"
rm -rf "$NODE_TMP"
export PATH="$NODE_DIR/bin:$PATH"
node -v
```

```text
/tmp/tmp.XXXXXXXXXX/node.tar.gz: OK
v24.23.0
```

If the checksum line does not say `OK`, stop: `sha256sum` exits non-zero, nothing was unpacked, and the download is not what this guide expects. Do not unpack it. On a CPU that is neither x86-64 nor arm64 the block prints `unsupported CPU` and exits (the installer refuses such a server too, exit 12).

Step 2, a copy of the repository for the command line, and its packages. On the server the copy comes from the checkout. On another machine, put the source there the way section 1.4 does, at `$CLI_SRC`:

```sh
# on the CLI machine
CLI_SRC="$HOME/nomad-deploy"
mkdir -p "$CLI_SRC" && cp -a "$CHECKOUT/." "$CLI_SRC/"
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
cd "$CLI_SRC" && corepack enable && pnpm install --frozen-lockfile --filter @nomad-deploy/cli...
```

```text
Done in 2.2s using pnpm v10.34.6
```

The pnpm run prints a warning box about ignored build scripts (`esbuild`); that is normal. The first run downloads about 150 packages, so it needs the network; it took 2 to 4 seconds here with a warm cache, expect up to a minute on a new server. A non-root user can do all of this: the copy is yours, so the root-owned checkout is only read.

Step 3, make `nd` a program, so it survives between your commands and runs from any folder (it names Node and the copy by absolute path):

```sh
# on the CLI machine
printf '#!/bin/sh\nexec "%s/bin/node" "%s/packages/cli/bin/nd.js" "$@"\n' "$NODE_DIR" "$CLI_SRC" > "$HOME/.local/bin/nd"
chmod +x "$HOME/.local/bin/nd"
export PATH="$HOME/.local/bin:$PATH"
nd version --json
```

If a later command says `nd: command not found`, your shell forgot the `PATH`: run `export PATH="$HOME/.local/bin:$PATH"` again.

Where the login is saved: `nd login` writes `$HOME/.config/nd/config.json` (the folder is mode 700, the file mode 600). That is outside the checkout and outside every app folder, and it must stay that way. Do not set `ND_CONFIG_DIR` to a folder inside an app you deploy: `nd deploy` leaves out only a folder named `.nd`, so a login saved in, say, `./.nd-config` would be listed among the files to send (this was checked: `nd deploy --dry-run` listed `.nd-config/config.json`, which holds the token).

```text
{
  "cli": "0.0.0",
  "server": {
    "url": "http://203.0.113.9",
    "reachable": true,
    "version": "0.0.0",
    "status": "ok"
  }
}
```

Before you sign in, `nd version --json` prints only `"cli"`. Every `nd` command takes `--json`: one JSON document on stdout, and progress, hints and warnings on stderr. Use `--json` and read stdout.

### 6.2 Make your token

On the server. `nd-admin token create` makes a token for the owner, with the default scopes only. There is no flag for scopes. Its answer holds the token's secret, which is shown once. This is the shape of that answer, for reading only (do not run `nd-admin token create` on its own, bare: the secret would land in your transcript, and you would have to make a second token):

```json
{"ok":true,"token":{"id":"tok_0q6bfv3vwcpayz2y7hgghv0jg5","name":"install-agent","scopes":["deploy","logs:read","rollback"],"projectIds":null,"expiresAt":null,"createdFrom":"server"},"secret":"ndt_<cut>","message":"Store the secret now: it is shown once and cannot be recovered."}
```

What the token can do:

| Scope | Allows |
|---|---|
| `deploy` | create projects and apps, upload and deploy, change an app's settings |
| `logs:read` | read build, deploy and app logs |
| `rollback` | roll an app back to an earlier version |

It cannot delete a project or app (scope `delete`), manage domains (`domains`), read secret values (`secrets:read`), or create and list tokens. Those are elevated scopes. A token made by `nd-admin` never has them, and a token cannot make tokens. Verified: `nd tokens create` with this token answers `forbidden` with exit code 4. Only the owner, signed in with a browser, can grant an elevated scope, for example by approving an `nd login` in the browser (section 9, "I need an elevated scope"). Ask the person; do not work around it.

The token belongs to the owner and covers every project the owner can reach. Do not pass `--project`: a token made with `--project <slug>` cannot create projects (section 7 explains).

Make the token and keep the secret in a shell variable in the same command. Never print it, never write it to a log, a file you leave behind, or the chat:

```sh
# on the server
ND_TOKEN="$(sudo nd-admin token create --name "install-agent" --json | sed -n 's/.*"secret":"\([^"]*\)".*/\1/p')"
case "$ND_TOKEN" in ndt_*) echo "token stored" ;; *) echo "no token: read section 9" ;; esac
```

```text
token stored
```

Run this command once. Each run makes a new token. If the CLI machine is not the server, run the command over SSH and keep the output the same way: `ND_TOKEN="$(ssh "$SSH_TARGET" sudo nd-admin token create --name install-agent --json | sed -n ...)"`.

### 6.3 Sign in

```sh
# on the CLI machine
export ND_SERVER="$PUBLIC_URL"
printf '%s' "$ND_TOKEN" | nd login "$ND_SERVER" --token-stdin --json
```

```json
{
  "server": "http://203.0.113.9",
  "user": {
    "id": "usr_66r3wnh95ttqzp4ff2bdxjaat6",
    "email": "owner@example.test",
    "isOwner": true
  },
  "scopes": [
    "deploy",
    "logs:read",
    "rollback"
  ]
}
```

The login is saved on this machine, so later commands need no variables. The token itself is never printed. Check it:

```sh
# on the CLI machine
nd whoami --json
```

```json
{
  "server": "http://203.0.113.9",
  "user": {
    "id": "usr_66r3wnh95ttqzp4ff2bdxjaat6",
    "email": "owner@example.test",
    "isOwner": true
  },
  "authenticatedBy": "saved-login",
  "scopes": [
    "deploy",
    "logs:read",
    "rollback"
  ]
}
```

`user.isOwner` is `true` and `scopes` is the three default scopes. If it prints `not_signed_in` (exit 3), the token was not accepted: make a new one. Instead of logging in you can set `ND_SERVER` and `ND_TOKEN` in the environment of each command. Do not use `--token`: command lines show up in process lists.

Now remove the token from your shell: `unset ND_TOKEN`.

## 7. Deploy the sample app

The sample app is `e2e/fixtures/sample-app/` in the repository: three files, no dependencies. It listens on the `PORT` environment variable on 0.0.0.0, answers `/health` with `ok`, and answers `/` with `hello from sample-app v1`. The `v1` is the line `const VERSION = "v1";` in `server.js`; you change it to tell versions apart. Work on a copy, not in the checkout:

```sh
# on the CLI machine
cp -r "$CHECKOUT/e2e/fixtures/sample-app" "$HOME/sample-app"
cd "$HOME/sample-app"
ls
```

```text
README.md
package.json
server.js
```

First, who may create a project. Creating a project is allowed only to the owner (or a token the owner made without `--project`). A token made with `--project <slug>` is limited to those projects, so it cannot create a new one. This was run both ways: the default token created the project below; a token made with `--project` was refused with exit code 4 and the hint "A token limited to certain projects cannot create new projects. Use a token made without a project limit." If your token cannot create a project, make the project another way: ask the owner to create it, or make a new token on the server without `--project` (section 6.2).

Create the project. A dry run first:

```sh
# on the CLI machine
nd projects create "Sample" --dry-run --json
nd projects create "Sample" --json
```

```json
{
  "id": "prj_0s8zmn17s381n8tfrtkrd8yn4n",
  "organisationId": "org_j7gpe42z9g6dtgt4dbhjjktgcs",
  "name": "Sample",
  "slug": "sample",
  "createdAt": "2026-12-03T10:05:20.500Z",
  "next": "nd apps create <name> --project sample"
}
```

If there is more than one project, `nd` refuses to choose one for you (exit 2). Always pass `--project sample`, as the commands below do.

Deploy. `--create` makes the app if it does not exist. A dry run lists what would be sent and changes nothing:

```sh
# on the CLI machine
nd deploy --project sample --app sample-app --create --dry-run --json
```

Then the real deploy. Send stdout to a file: it holds about 300 lines of build log and you need the last two.

```sh
# on the CLI machine
nd deploy --project sample --app sample-app --create --json > /tmp/deploy.json 2> /tmp/deploy.err
echo "exit $?"
tail -n 1 /tmp/deploy.json
```

```text
exit 0
{"event":"end","data":{"reason":"finished","ok":true}}
```

This took 85 seconds the first time (a cold build). It follows the build for up to 15 minutes. Exit codes: 0 live; 7 failed (section 8); 10 gave up waiting (or a request timed out) but did not cancel the deployment (check with `nd deployments list sample-app --project sample`); the others are in section 9.

The lines in `/tmp/deploy.json` are JSON objects, one per line. In order: `created`, many `log` lines, then exactly one of `deployed`, `failed`, `cancelled`, `superseded` or `timeout`, then `end`. `created` carries the ids of the deployment and the app. The address is in the `deployed` event:

```sh
# on the CLI machine
APP_URL="$(sed -n 's/.*"event":"deployed".*"url":"\([^"]*\)"}}$/\1/p' /tmp/deploy.json)"
echo "$APP_URL"
```

```text
http://sample-app-sample-b9f7a281.203-0-113-9.sslip.io
```

The form is `<app>-<project>[-<hash>].<ip with dashes>.sslip.io` (section 3); `sample-app` holds a dash, so the hash follows the names. Use the address the deploy printed, as above: never type one in or build it from the names. The deploy also saved `.nd/link.json` in the folder, so later `nd deploy` commands from this folder need no `--app`. It holds ids only.

Fetch it:

```sh
# on the CLI machine
curl -fsS "$APP_URL/"
```

```text
hello from sample-app v1
```

If curl cannot resolve the name (`Could not resolve host`), your machine cannot resolve `sslip.io`. Ask Caddy by its address instead (UNVERIFIED): `curl -fsS --resolve "${APP_URL#http://}:80:$SERVER_IP" "$APP_URL/"`.

Make a second version, so there is something to roll back to:

```sh
# on the CLI machine
sed -i 's/const VERSION = "v1"/const VERSION = "v2"/' server.js
nd deploy --json > /tmp/deploy.json 2> /tmp/deploy.err
echo "exit $?"
curl -fsS "$APP_URL/"
```

```text
exit 0
hello from sample-app v2
```

## 8. When a deploy fails

Break the sample on purpose: make it ignore the `PORT` variable and listen on port 4000, and call it v3. The app still starts, but the platform looks for it on the port it assigned (3000), so the health check fails.

```sh
# on the CLI machine
sed -i 's/Number(process.env.PORT ?? 3000)/4000/' server.js
sed -i 's/const VERSION = "v2"/const VERSION = "v3"/' server.js
grep -n "const port\|const VERSION" server.js
```

```text
5:const VERSION = "v3";
6:const port = 4000;
```

```sh
# on the CLI machine
nd deploy --json > /tmp/deploy.json 2> /tmp/deploy.err
echo "exit $?"
grep -v '"event":"log"' /tmp/deploy.json | tail -n 2
```

The deploy takes about 90 seconds to fail (25 seconds of build, 60 seconds waiting for the health check). The exit code is 7. The `failed` event, with the repeated `failure` cut down to what you need:

```json
{"event":"failed","data":{"deployment":{"id":"dep_012622v8f0rwtd9ge8tzeg7hcz","status":"failed","url":null,"steps":[{"name":"build","status":"succeeded"},{"name":"start_container","status":"succeeded"},{"name":"health_check","status":"failed"},{"name":"switch_traffic","status":"skipped"}]},"failure":{"step":"health_check","kind":"wrong_port","reason":"The app started, but nothing answered on port 3000. Its own output shows it listening on port 4000. Production is unaffected: dep_cyzgb2bmkvy0y22v002vb7010s is still serving traffic.","lastLines":["npm warn config production Use `--omit=dev` instead.","","> sample-app@1.0.0 start","> node server.js","","sample-app v2 listening on 0.0.0.0:4000"],"nextAction":"Set the right port and deploy again: `nd apps set sample-app --port 4000 && nd deploy --prod`.","command":"nd apps set sample-app --port 4000 && nd deploy --prod","servingDeploymentId":"dep_cyzgb2bmkvy0y22v002vb7010s"},"servingDeploymentId":"dep_cyzgb2bmkvy0y22v002vb7010s"}}
{"event":"end","data":{"reason":"failed","ok":false,"error":{"code":"operation_failed","message":"Deployment dep_012622v8f0rwtd9ge8tzeg7hcz failed at the \"health_check\" step: ..."}}}
```

(The ids and the `v2` in the last line are as captured: the capture broke v2 into the port edit before it bumped the version. Your last log line reads `v3`.)

How to read it:

| Field | Meaning |
|---|---|
| `failure.step` | which of the four steps failed: `build`, `start_container`, `health_check` or `switch_traffic` |
| `failure.kind` | a short name for the cause: `wrong_port`, `localhost_only`, `health_path_not_found`, `out_of_memory` (the running app), `build_out_of_memory` (the build), `build_timeout` (the build ran too long), `address_conflict` and `route_not_serving` (the switch; section 9), `missing_module`, `lockfile_missing`, `compile_error`, `unrecognised`, and others. Branch on this, not on the reason text |
| `failure.reason` | the cause in plain words, and whether production is affected |
| `failure.lastLines` | the end of the log, with secrets masked |
| `failure.nextAction` | what to do, in a sentence |
| `failure.command` | one command that fixes it, or `null` if none does. It is a shell command that starts with `nd`; run it from the app's folder |
| `servingDeploymentId` | the deployment that is still live. Production did not change |

Confirm that the old version still serves, and that it is the one named:

```sh
# on the CLI machine
curl -fsS "$APP_URL/"
```

```text
hello from sample-app v2
```

Now run the suggested fix. For this sample the suggested command is correct: it sets the app's port to 4000, and the platform then sets `PORT=4000`, which the sample's hard-coded port matches.

```sh
# on the CLI machine
nd apps set sample-app --port 4000 --project sample --json
nd deploy --prod --json > /tmp/deploy.json 2> /tmp/deploy.err
echo "exit $?"
curl -fsS "$APP_URL/"
```

```text
exit 0
hello from sample-app v3
```

If a failure has `kind` `unrecognised`, or a `command` of `null`, there is no fix to run. Read `nd logs --deployment <deployment id> --tail 200` yourself. If you still cannot say why, stop and give the person the `reason` and the last lines.

A rollback goes back to the version that was live before the current one. Look first, then do it:

```sh
# on the CLI machine
nd rollback sample-app --project sample --dry-run --json
nd rollback sample-app --project sample --yes --json
curl -fsS "$APP_URL/"
```

```text
hello from sample-app v2
```

The rollback starts the old image again, with no build, and switches traffic when its health check passes. It took 1.3 seconds. It does not ask a question, because there is no terminal. It restores the settings the old version ran with; the app's saved settings (here the port, 4000) stay as they are, so the next deploy uses them. The rollback's answer says so in its `note` field (printed as "Note:" in text mode) and names each setting that differs; `note` is `null` when nothing differs. Read it, and if the old settings are the right ones, change them with `nd apps set` before you deploy again.

Confirm what is live:

```sh
# on the CLI machine
nd deployments list sample-app --project sample
```

```text
ID                              STATUS          KIND      AGE  BY                                    REF                             URL
dep_8vrqgzzjp34besvvny0ntfht18  live (serving)  rollback  3s   token tok_0q6bfv3vwcpayz2y7hgghv0jg5  upl_4bgk4yej3wv87peq75gt6sr85z  http://sample-app-sample-b9f7a281.172-21-0-3.sslip.io
dep_nhbwzzxcpc57j42kk46dhsqj3b  superseded      build     33s  token tok_0q6bfv3vwcpayz2y7hgghv0jg5  upl_2xfx654y5j7mh59rm74gxh6at1  -
dep_012622v8f0rwtd9ge8tzeg7hcz  failed          build     2m   token tok_0q6bfv3vwcpayz2y7hgghv0jg5  upl_fe9ksfmxcfszj1n9sccwpc57kz  -
dep_cyzgb2bmkvy0y22v002vb7010s  superseded      build     2m   token tok_0q6bfv3vwcpayz2y7hgghv0jg5  upl_4bgk4yej3wv87peq75gt6sr85z  -
dep_88kj8v625q3sg3msyzahbm7qj4  superseded      build     4m   token tok_0q6bfv3vwcpayz2y7hgghv0jg5  upl_6h31cvgwpqhe5br1qhzx95mtte  -
```

The one with `live (serving)` is what visitors get. Its `REF` is the same as the v2 deployment, which proves it is the old code. Other `nd` commands you may need: `nd logs sample-app --project sample --tail 50` (what the running app printed), `nd deployments get <id>` (steps, timings and the failure of one deployment), `nd apps get sample-app --project sample`.

## 9. Known failures and their fixes

Run the command, read the exit code, find the row. Where a row says "stop", change nothing more and tell the person what you saw.

### Installer exit codes

| Code | Name in `error.code` | What it means | What to do |
|---|---|---|---|
| 0 | | success, or a dry run where every check passed | go on |
| 1 | | unexpected failure | read the last 40 lines of the log. If they name a network problem (could not resolve, timed out, connection reset), run the same command once more. Otherwise stop |
| 2 | `usage`, `existing_data` | bad flag, a `--public-url` that is a domain name, has a port or is an IPv6 address, or the flags conflict with an existing install | read `error.message`. Unknown option: remove it. Data directory differs: run without `--data-dir`. A bad `--public-url`: pass `http://` and the IPv4 address (section 3). "already installed with ... not ..." for `ND_INSTALL_ADMIN_NET`, a port or the name: run without that variable (the installer keeps the saved one). `existing_data` means a database volume exists but `/opt/nomad/.env` does not: stop and ask the person. Do not run the `down -v` command in its hint: it deletes the database |
| 10 | `not_root` | not running as root | add `sudo` |
| 11 | `unsupported_os` | not Ubuntu 22.04, 24.04 or Debian 12 | stop: tell the person which system the server runs |
| 12 | `unsupported_arch` | not x86-64 or arm64 | stop |
| 13 | `too_little_memory`, `memory_unknown` | under 2 GB | stop: tell the person, as in section 1.5 |
| 14 | `too_little_disk`, `disk_unknown` | not enough free space | stop: tell the person which path and how many MB |
| 15 | `ports_in_use` | something else listens on 80 or 443 | find it: `sudo ss -ltnp 'sport = :80'`. If it is another web server (nginx, Apache), stop and ask the person: do not stop it yourself |
| 16 | `docker_install`, `docker_not_running` | Docker could not be installed or will not start | apt busy even after the installer's 10-minute wait: see section 1.2, then run again. Network: check `curl -fsS -o /dev/null -w '%{http_code}\n' "https://download.docker.com/linux/$(. /etc/os-release; echo "$ID")/gpg"` prints `200` (the path says `ubuntu` or `debian`, whichever this server is). Daemon down: `sudo systemctl status docker`. Then run again: it is safe to repeat |
| 17 | `docker_too_old`, `compose_missing` | Docker older than 24, or no compose plugin | `docker version --format '{{.Server.Version}}'`. If Docker came from the distribution (`docker.io`) and `docker ps -a` lists no containers, ask the person, then `sudo apt-get remove -y docker.io` and run the installer again, which installs Docker from Docker's repository. If containers exist, stop. A Docker from snap is refused with its own code (27) |
| 18 | `no_image` | no server image to use | add `--build-from "$CHECKOUT"` |
| 19 | `no_address` | cannot work out the server's address | pass `--public-url` (section 3) |
| 20 | `files_missing` | `compose.yml`, `nd-admin` or the Dockerfile not found | run `install.sh` from the checkout, and check section 1.4 |
| 21 | `image_build`, `image_pull`, `image_missing` | the server image could not be built or pulled | read the build output in the log. Out of disk: `df -h /var/lib/docker`; the server clears unused image layers when it starts, so `sudo docker restart nomad-server` reclaims some space (not run). Then run again |
| 22 | `start` | a container did not start | read the output in the log. A port conflict names the port. A clash with the private admin network `10.255.77.0/29` names that range: pick a free one and pass it on this and every later run, see below |
| 23 | `not_ready` | the server was not healthy in 180 seconds | `sudo docker logs nomad-server --tail 50`. A bad setting or an unreachable database is the usual cause. Fix it and run again |
| 24 | `builder` | the automatic builder image could not be prepared | it downloads from Docker Hub, ghcr.io and GitHub: check the server can reach them, then run again |
| 25 | `admin` | `nd-admin` could not be installed or gave no setup link | run `sudo nd-admin status` by hand and read why |
| 26 | `install_running` | another run of the installer is already going (only one real run at a time) | do not start another. Poll `$RUN_DIR/exit` as in section 2 and wait for the first. If you are sure nothing runs (`pgrep -f install.sh` finds nothing), remove the lock folder the message names, and run again |
| 27 | `docker_snap` | Docker on this server comes from snap (`snap list docker` lists it). Its confinement cannot read `/opt` or bind `/var/lib`, so an install would fail in confusing ways | stop and ask the person. If no containers on the server matter, they can remove it (`sudo snap remove docker`); then run the installer again, which installs Docker from Docker's repository. UNVERIFIED on a real server: the snap check was run against a stand-in `docker` program under `/snap/bin`, not against a snap install |
| 28 | `postgres_major` | this update would change Postgres to another major version, which cannot open the data the old one wrote | stop: nothing was changed. Tell the person. Do not remove the volume or edit the compose file |
| 29 | `backup` | the database could not be saved before the server was replaced | nothing was changed and the old server still runs. Check free space (`df -h /var/lib/nomad`) and `sudo docker logs nomad-postgres`, then run again |
| 30 | `platform_pull` | the Postgres or Caddy image could not be pulled: a registry or network problem, not a container problem | check the server can reach Docker Hub (`curl -sS -o /dev/null -w '%{http_code}\n' https://registry-1.docker.io/v2/` prints `401`, which means reachable), then run again: it is safe to repeat |

### CLI exit codes

| Code | Meaning | What to do |
|---|---|---|
| 0 | success | go on |
| 1 | unexpected error, including a server this CLI does not understand | run `nd version --json` and compare the versions; stop if they differ |
| 2 | usage error: unknown command, missing argument or bad flag. Also: more than one project and none named | read the message; add `--project sample` |
| 3 | not signed in, or the token is not accepted | run `nd whoami --json`; make a new token (section 6.2) and sign in again |
| 4 | refused: the token lacks a scope or your role does not allow it | the error names the scope or says what is needed. Do not retry. Ask the person |
| 5 | not found | check the project and app names with `nd projects list` and `nd apps list --project sample` |
| 6 | validation: the request is not valid, or the folder is too big or empty | read the message and hint, fix the input |
| 7 | the operation failed (a build, deploy or rollback). A failed, a cancelled and a replaced (superseded) deploy all exit 7: the last event of `--json` (`failed`, `cancelled`, `superseded`) says which | section 8 |
| 8 | the server could not be reached | check `$ND_SERVER`, then `curl -fsS "$ND_SERVER/v1/health"`; then section 4 |
| 9 | rate limited | wait 60 seconds, then try again |
| 10 | timed out: a request got no answer in time, or `nd deploy` stopped waiting. The outcome is not known and the work is not cancelled | look at the state before doing it again: `nd deployments list sample-app --project sample`, then `nd deployments get <id>` |
| 11 | conflict: the request clashes with the current state (already live, a newer deployment won, nothing running to read logs from) | read the message and hint, look at the state (`nd deployments list`), then decide. Repeating the same command will not help |
| 130 | interrupted | nothing was cancelled |

### Real-server failures

| What you see | Cause | What to do |
|---|---|---|
| Health passes on the server, but not from another machine | The provider's cloud firewall is closed (it is outside the server). `ufw` is not the cause: Docker's published ports bypass it (section 1.3) | ask the person to allow inbound TCP 80 and 443 in the provider's console. Do not touch `ufw` or `iptables` |
| Installer exit 15, `ss` shows nginx or apache | Port in use by another web server | stop; ask the person. This installer needs the machine's ports 80 and 443 for itself |
| Installer exit 17 | Docker from a distribution package is too old | see the row above |
| `publicUrl` is a private address, or stderr says `the address found ... is a private one` | The server is behind NAT, which most clouds are | get the public address from the person and pass `--public-url http://<it>` |
| Installer exit 22 and the output names `10.255.77.0/29` | The private admin network clashes with another Docker network or route | choose a free `/29` prefix, three bytes, for example `10.254.99`, and run `sudo env ND_INSTALL_ADMIN_NET=10.254.99 sh "$CHECKOUT/install/install.sh" ...` with the other flags as before. The failed first attempt did not start anything, so the new range simply replaces the saved one (the run says so: this was run for real, against a range that another Docker network held). Once the server has started, the installer keeps the range in `/opt/nomad/.env`: a later run without the variable keeps it, and a later run with a different one is refused with exit 2 (to change it on purpose: stop the containers with `docker compose -p nomad --env-file /opt/nomad/.env down`, which keeps the data, edit `ND_ADMIN_NET` in that file, and run the installer again). Check what is in use first: `docker network ls` and `ip -4 route` |
| Installer run a second time | Not a failure | it is safe. It keeps the database password and key, restarts only what changed, and prints a new setup link only if setup is not complete. When setup is complete it says so (`setupComplete` is `true`, `setupUrl` is `null`) and its last lines name the next step: `nd-admin token create --name <name>`. Real output with nothing to change: `"changed":[]`. A new link replaces the old one |
| The person lost the setup link | | `sudo nd-admin setup-link --json`, and give them the new `url`. The old one stops working |
| The person finished setup but you did not see it | | `sudo nd-admin status --json`: `setupComplete` is `true` |
| You lost your token | The secret is shown once and cannot be read again | make a new one with the capturing command in section 6.2 (never `nd-admin token create` bare: it prints the secret). The old token still works until it is revoked. If you still have it, `nd logout` revokes it on the server (and forgets it here); if you do not, only the owner can revoke it, in a browser, because a token can only end itself. Tell the person its name and id |
| `nd` prints `not_signed_in`, `token_invalid` | The token was revoked, or the login file is gone | make a new token |
| `nd` sits at "Using project ..." with several projects | Two projects exist | pass `--project <slug>` |
| A deploy never ends, `nd deployments get` shows `starting` | The server was installed with a domain name or a port in its address, by an installer from before it refused them (section 3) | not fixable today with this address: run the installer again with `--public-url http://<IPv4>` (section 3) and deploy again |
| `failure.kind` is `build_out_of_memory`, or the build log ends with a killed process | The build went over its own memory limit. A build has its own limit, 1,024 MB unless the app sets another, and the app's `--memory` does not change it | run `failure.command`: it raises the build limit and deploys again (`nd apps set <app> --build-memory 2048 && nd deploy --prod`). The server needs that memory free while it builds: on a 2 GB server a 1,024 MB build leaves little for running apps, so ask the person before going past 1,024 MB |
| `failure.kind` is `build_timeout` | The build ran past its time limit (30 minutes unless the app sets another) and the server stopped it. Usually the build is short of memory and is thrashing instead of failing, or it is waiting for input or the network | read the end of the log with `failure.command` (`nd logs <app> --deployment <id>`). If it stops in the middle of a compile or bundle step, raise the build memory limit as in the row above. If it stops at an install or download, or at a prompt, fix that in the build. If the build is only slow, allow more time with `nd apps set <app> --build-timeout 60` and deploy again |
| `failure.kind` is `out_of_memory` | The running app was killed for using more than its memory limit (`nd apps set <app> --memory <mb>`, default 512) | run `failure.command`. This is not the build: a build has its own limit |
| `failure.kind` is `address_conflict` | The address this app would get is already served by a different app on this server. Nothing was changed: the other app keeps its traffic | stop and tell the person both apps' names. The fix is to rename this app or its project (the address is built from both), which is theirs to decide |
| `failure.kind` is `route_not_serving` | The new version passed its health check, but a request sent through the proxy (Caddy) did not reach it. The route was put back and the old version still serves | check that Caddy runs and shares the apps network with the server: `sudo docker network inspect nomad-apps --format '{{range .Containers}}{{.Name}} {{end}}'` lists `nomad-caddy` and `nomad-server`. Then run `failure.command` once. If it fails the same way again, stop and tell the person |
| `nd logs --deployment <id>` exits 5 with `log_removed` | The server keeps the logs of recent deployments only; retention removed this old one's log to save disk | nothing to fix. The deployment, its status and its failure are still there: `nd deployments get <id>` |
| The server itself runs out of memory while building, even within the limits above | A 2 GB server has little room for a build | ask the person before changing the server. If they agree, add swap. UNVERIFIED: `sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile` |
| `nd` stack trace with `EPIPE` | You piped `nd --help` into `head` | harmless; write to a file instead |
| Setup page shows "Not secure" | The page is plain http today | expected until phase 2. Tell the person (section 5) |
| An app address does not resolve | Your machine cannot resolve `sslip.io` | use `--resolve` (section 7) or another machine |
| `nd deploy` exit 6, folder too big or empty | Over 50,000 files, 256 MB per file or 2 GB | deploy a smaller folder. `nd` leaves out `.git`, `node_modules` and files that may hold secrets (`.env`, private keys, `.npmrc` with a login) already; the deploy says which |

#### Updating

To move to a newer version, put the newer source in the checkout (section 1.4) and run the installer again with the same flags (section 2). It keeps the database password and the key. When the new server image differs from the running one, the installer first saves the database to `<data dir>/backups/nomad-<date>-<time>.dump` (`/var/lib/nomad/backups` on a normal server; a folder only root can read, files mode 600; the newest 5 are kept), says `Updating the server: <old image> -> <new image>`, and only then replaces the server, whose start runs database migrations forward with no way back. A run with nothing to change dumps nothing. If the dump fails it stops with exit 29 and the old server is still running. If the new version would change Postgres to another major version, which cannot read the old data, it stops before changing anything, with exit 28: do not work around that, tell the person. A dump holds every value in the database: never print it, and move it off the server only to where the person says. This guide does not script a restore.

#### I need an elevated scope

Deleting an app, domains and reading secrets need scopes a token from `nd-admin` cannot have. If a task needs one, ask the person. UNVERIFIED: the route is `nd login "$ND_SERVER" --json` (no token), which prints a link and a short code in its first output line. Give those to the person, who opens the link signed in as the owner, chooses the scopes and approves. It waits 10 minutes, then exits 3. Do not ask for a password.

#### The encryption key

The server keeps an encryption key in the file named by `keyFile` in the install result. On a normal server it is `/var/lib/nomad/secrets/secret.key`, in a directory only root can read. It is created the first time the server starts, never again, and the installer never overwrites it. If the file is lost, every secret the server has stored is lost with it, and nobody can recover them. A copy on the same server does not count: it has to leave the server. See section 11.

## 10. What you must not do

- Do not change the server's firewall rules (`ufw`, `iptables`, `nft`). Do not enable or reset one. The cloud firewall is the person's to change.
- Do not expose Postgres or Caddy's admin port. Neither is published today; do not publish them. Do not edit `compose.yml` or `/opt/nomad/.env`.
- Do not set the proxy trust setting (`ND_TRUST_PROXY`) to `true`. It would let any visitor forge the address that sign-in limits and the audit log record. The installer sets it to Caddy's one address.
- Do not open the setup link, choose the owner's password, or ask the person for it.
- Do not print secrets: the setup link (except once to the person), the token, the contents of the key file, or `/opt/nomad/.env`. Do not put them in logs, files you leave behind, command lines or the chat. Do not run `echo "$ND_TOKEN"`.
- Do not delete Docker volumes, containers, networks or the key file to "fix" an install. `docker compose down -v` deletes the database.
- Do not run the installer with a different `ND_INSTALL_NAME`, `ND_INSTALL_DIR` or `--data-dir` on a server that already has an install. Those are for testing. The installer refuses a different `ND_INSTALL_NAME`, port or `ND_INSTALL_ADMIN_NET` there with exit 2, and a different `ND_INSTALL_DIR` would start a second install beside the first.
- Do not run the installer a second time while the first is still running (it refuses, exit 26). Do not remove its lock folder while it runs.
- Do not use `--token` on the command line.
- Do not create more tokens than you need. Each one stays valid until the owner revokes it.

### Security notes: what this version does not protect against

An accepted risk, decided for this first version: the apps you deploy run on the same server and the same Docker network as the platform, and nothing stops them from looking around.

- An app can reach the cloud provider's metadata address (`169.254.169.254` on most clouds). On a droplet that address serves the server's user-data, which is where first-boot scripts and keys sometimes are. Do not put secrets in the server's user-data or cloud-init.
- An app can reach the server's own listening ports through the Docker gateway address, and the platform server's API port by name. The API still needs a session or a token. Postgres and Caddy's admin port are not reachable from an app (checked by the repository's install test).
- The accepted reason: in this version everyone who can deploy is trusted (the owner, and the tokens the owner made), so an app is code you chose to run. No firewall rule is added, because it is more machinery than this version should carry. Do not deploy code from someone the person does not trust. A hosted version would need this closed first.
- The server expects Docker to itself: when it starts it removes unused image layers on this Docker, which would also touch layers other software on the same Docker keeps. Do not install it on a Docker that other software shares.
- If the person decides it must share Docker anyway, run the installer with `ND_PRUNE_IMAGE_LAYERS=false` in its environment (`sudo env ND_PRUNE_IMAGE_LAYERS=false sh "$CHECKOUT/install/install.sh" ...`): the server then clears no layers at start, and later runs keep that setting unless they give the variable again.
- Builds. Anyone who can deploy to this server can run code on it while it builds. The automatic builder runs in a container with no privilege, Docker socket or host files, and with memory, CPU, time and process limits. It shares Docker's default network because a build must reach package registries; from there a build step can also reach the cloud provider's metadata address and the ports the host itself listens on. Builds that use a Dockerfile run inside the Docker daemon: they have memory, CPU and time limits, but no process limit and no separation from the host's network. Phase 1 accepts this because everyone who can deploy is trusted. Revisit before the server is offered to people you do not trust.

## 11. Leaving it tidy

Tell the person all of this, in plain words:

1. The dashboard address (`publicUrl`) and the sample app's address (`$APP_URL`). Say the dashboard is plain http until a later version.
2. That **the server needs a backup off this server**, and what a usable backup is. The key alone is not enough. A usable backup has four things, and the command below makes all four in one private folder: the database (a `pg_dump` of the Docker volume `nomad_pgdata`), the secrets folder (it holds the encryption key `keyFile`; without the key every stored secret is lost), the data folder (uploads and logs), and the env file `/opt/nomad/.env` (it holds the database password; without it the database volume cannot be opened). Make the backup, then tell the person where it is and that it must be copied off this server. Do not copy it anywhere without being told where. It holds every secret: never print it.
3. Your token: its name (`install-agent`), its id, its scopes (`deploy`, `logs:read`, `rollback`), that it covers all projects, and that it never expires. Say that only the owner can revoke it.
4. What you deployed: the project `sample`, the app `sample-app`, which version is live (v2, after the rollback), and the folder `$HOME/sample-app` with `.nd/link.json` in it.
5. What did not work or was not checked.

The backup, one command. It makes a folder `/var/backups/nomad-<date>-<time>` that only root can read (mode 700) with `database.dump`, `env`, and `data-and-secrets.tar.gz` (the whole `/var/lib/nomad` folder, which holds the data folder and the secrets folder), and prints the folder's name. If the installer was given another `--data-dir`, use that folder in place of `/var/lib/nomad`. This was run for real against a Postgres container, and the dump was restored into a scratch database:

```sh
# on the server
sudo sh -c 'umask 077; B="/var/backups/nomad-$(date +%Y%m%d-%H%M%S)"; mkdir -p "$B" && docker exec nomad-postgres pg_dump -U nomad -d nomad -Fc > "$B/database.dump" && cp -p /opt/nomad/.env "$B/env" && tar -czf "$B/data-and-secrets.tar.gz" -C /var/lib/nomad . && echo "backup in $B"'
```

```text
backup in /var/backups/nomad-20261203-101500
```

The installer also dumps the database by itself before it replaces the server with a different version (section 9, "Updating"). This guide does not script a restore: to restore, a person puts the four things back and loads the dump with `pg_restore`. Do not try it on a running install.

There is no uninstall command, and this guide does not add one. A person who wants to remove everything should know what exists, so they can remove it on purpose. These read-only commands list it:

```sh
# on the server
docker ps -a --filter name=nomad --filter name=nd-
docker network ls --filter name=nomad
docker volume ls --filter name=nomad
docker images --filter reference='nomad*' --filter reference='nomad/*'
ls -la /opt/nomad /var/lib/nomad
ls -l /usr/local/bin/nd-admin
```

On a server installed as in this guide the objects are:

- Containers: `nomad-server`, `nomad-postgres`, `nomad-caddy`, one `nd-builder-<hash>` builder container, and one `nd-dep_<id>` container per running app version.
- Networks: `nomad-apps`, `nomad_db`, `nomad_admin`.
- Volumes: `nomad_pgdata` (the database), `nomad_caddy_data`, `nomad_caddy_config`, and one `nomad-buildcache-<app id>` per app.
- Images: `nomad-server:local`, `nomad-builder:*`, `moby/buildkit:*`, `postgres:17.6-alpine`, `caddy:2.11.2-alpine`, and `nomad/<app id>:<deployment id>` for each kept app version.
- Files: `/opt/nomad` (compose file and `.env`, which holds the database password), `/var/lib/nomad` (uploads, logs and the key), `/usr/local/bin/nd-admin`.
- If the installer installed Docker: the packages `docker-ce`, `docker-ce-cli`, `containerd.io`, `docker-buildx-plugin` and `docker-compose-plugin`, `/etc/apt/sources.list.d/docker.list` and `/etc/apt/keyrings/docker.asc`.
- The source copy you made at `/usr/local/src/nomad-deploy`, and, under your home folder, the copy the command line runs from (`$HOME/nomad-deploy`), Node (`$HOME/.local/opt/node-v24.23.0-linux-*`), the `nd` wrapper (`$HOME/.local/bin/nd`), pnpm's download cache, and the saved login (`$HOME/.config/nd`, which holds the token's secret: remove it with `nd logout`, which also revokes the token on the server (it says plainly when it could not reach the server and the token was NOT revoked), or delete the folder).

Removing the volumes or the key file is permanent.

## Published install (not available yet)

This is the one section to edit when publishing is decided. Nothing in it works today: there is no image, no install address and no package. Do not run it. Each command uses a placeholder from the table at the top.

The server, on a fresh server:

```sh-future
curl -fsSL <INSTALL-URL> | sudo sh -s -- --json --image <IMAGE-REF> --public-url "$PUBLIC_URL"
```

The command line, on the CLI machine, in place of section 6.1:

```sh-future
npm install -g <NPM-PACKAGE>
```

When these exist: delete section 1.4 (getting the source onto the server), pass `--image <IMAGE-REF>` instead of `--build-from "$CHECKOUT"` in sections 1.5 and 2, replace section 6.1 with the line above, and take the sample app from the published release instead of `$CHECKOUT`. `install.sh` needs `compose.yml` and `nd-admin` next to it, so a one-file `curl | sh` needs those two files delivered with it (embedded, or from a release archive). That is part of Q-13.

## What was run, and what was not

Run for this guide, on Windows with Docker Desktop, in Linux containers:

- The installer's `--help`, and dry runs in `ubuntu:24.04`: a pass, too little memory, several failures at once, not root, and no `--public-url`.
- A real install (`--build-from`, `--public-url with an IP address`) against Docker Desktop's daemon, from an `ubuntu:24.04` container; then a second install with a different `--public-url`, a third with nothing to change, and a fourth with `--json`.
- `nd-admin status`, `setup-link` and `token create`, in text and `--json`, before and after setup, and with a bad flag.
- The owner's setup was done by a script that stood in for the person (a `POST` to the setup API).
- Section 6.1 exactly as written, in a fresh `ubuntu:24.04` container as root, and again as an ordinary user (download and checksum of Node, copy, `pnpm install`, the wrapper, `nd login --token-stdin`, `whoami`, a dry-run deploy from an app folder, and `whoami` from another folder), against a stand-in server that answers only the health and sign-in-check routes.
- The command line in a Linux container (Node 24.23.0, pnpm 10.34.6): `pnpm install --frozen-lockfile --filter @nomad-deploy/cli...`, `nd login --token-stdin`, `whoami`, `version`, `projects create`, `deploy --create` (dry run and real), a second deploy, a failed deploy, the suggested fix, `rollback` (dry run and real), `deployments list` and `get`, `logs`, `apps list`, `apps get`, `apps set`, `tokens create` (refused), and project creation with a token limited to another project (refused).
- The sample app, with plain `node`, and through the platform.
- The installer's waits and locks, in `ubuntu:24.04` containers: Docker's apt packages installed by the installer while another apt process held both of apt's locks (it waited, then installed them; the daemon could not start there, no systemd); the background start and the polling in section 2 (the run survived the shell that started it, a second start was refused with exit 26, the lock was released); a clashing admin range followed by a retry (exit 22, then a good install); the update path with a different server image (database saved, five dumps kept) and the unhealthy server container with its database stopped; the backup command in section 11, with its dump restored into a scratch database.

Not run, marked UNVERIFIED above: a real server with systemd (so the Docker daemon starting after its apt install, and the first-boot lock of cloud-init and unattended upgrades); `ufw` and iptables; a snap Docker (only a stand-in program was used); a cloud firewall; `scp` and `ssh` steps; Node's download on a real droplet's network; an install on a 2 GB server; the `nd login` browser path with elevated scopes; swap; fetching an app from a machine that cannot resolve `sslip.io`; and any install time on a real network. The first real server will be the 8 GB droplet in task 1.44.
