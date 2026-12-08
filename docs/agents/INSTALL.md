# Install Nomad Basecamp: a guide for an AI agent

You are an AI agent with a shell on a fresh Linux server, or SSH access to one. A person asked you to install Nomad Basecamp on it. Follow this file from top to bottom. It is complete: you need no other source. Every command below was run, and the output shown is real unless the text says UNVERIFIED.

## What you will have done at the end

1. Checked the server and run the installer's dry run, which changes nothing.
2. Installed Nomad Basecamp: Docker if it is missing, then the server, Postgres and Caddy as containers.
3. Handed the person one setup link. They open it and choose the owner's email and password. That is the only step that needs a person.
4. Made your own access token on the server and signed the `camp` command line in with it.
5. Deployed a small sample app, broken it on purpose, seen the old version keep serving, and rolled back.

After that, section 7.1 to 7.4 are for when the person asks for more: variables and secrets, a preview of a folder, a custom domain, and deploying from a GitHub repository.

If the person wants an agent product (Claude Code, Claude Desktop, Cursor, VS Code, Codex) to operate the install by itself, tools and all, [MCP.md](MCP.md) in this folder connects it, remotely or from the person's own machine. It starts from a working install and needs nothing from the sections above except a token (section 6.2).

## What you need before you start

- Root, or `sudo` without a password prompt, on the server.
- A server that passes the installer's own checks. They are exactly these (read from `install/install.sh`):
  - Ubuntu 22.04, Ubuntu 24.04 or Debian 12. Nothing else is supported.
  - x86-64 or arm64.
  - At least 4 GB of memory (the installer's limit is 3500 MB as the server reports it, because a 4 GB server reports about 3,800 MB).
  - At least 10 GB free where Docker keeps images, and 1 GB free for the data directory.
  - Ports 80 and 443 free on the server, and reachable from the internet. If the provider has a cloud firewall, ports 80 and 443 must be open in it.
- The server's public IPv4 address. Ask the person if you do not know it. Do not guess.
- For HTTPS, a domain the person owns and can add two DNS records to (section 3.2). Without one, the install is by IP address, with HTTPS from a short-lived Let's Encrypt certificate for the address (section 3.1), or plain HTTP where Let's Encrypt cannot reach the server.
- The person, available once, a few minutes after the install finishes.

## How this file is marked

| Mark | Meaning |
|---|---|
| a `sh` code block | commands you run, exactly as written. A test parses every `camp` command in them with the real CLI. |
| a `text` or `json` code block | output you should see. Numbers, ids and times differ on your run. |
| a `sh-future` code block | a command that does not work yet. Do not run it. |
| `UNVERIFIED:` | not run by the author. Run it, but do not rely on its output being exactly as shown. |
| an upper-case word in angle brackets | a value that does not exist yet and is listed in the placeholder table below. |
| `$NAME` | a shell variable you set in a block above it. |

Lines that start with `# on the server` run on the server. Lines that start with `# on the CLI machine` run where `camp` runs. They can be the same machine. If you reach the server over SSH, run the server blocks there, for example `ssh "$SSH_TARGET" 'sudo sh -s' < block.sh`, or one command at a time with `ssh "$SSH_TARGET" sudo ...`.

If your shell forgets variables between commands, set the variables again at the top of every command you run.

## Placeholders

Some values differ from release to release. Where one is needed, this file uses a placeholder, and the table gives its value. When the release is published, replace the one section named "Published install" as it says. Every placeholder in this file is in this table, and a test checks it.

| Placeholder | What goes there |
|---|---|
| `<REPO-URL>` | the address the source repository is cloned from. Today: the address you were given for this repository, which is where you got this file |
| `<VERSION>` | the release to install: `0.1.0-beta.1` for the first one (the newest is on the repository's releases page) |
| `<INSTALL-URL>` | the install script of that release, which fetches `compose.yml` and `camp-admin` of the same release itself: `https://raw.githubusercontent.com/OneNomad-LLC/basecamp/v<VERSION>/install/install.sh`, with `<VERSION>` filled in |
| `<IMAGE-REF>` | the release's server image, which `--version` pulls itself: `ghcr.io/onenomad-llc/basecamp-server@sha256:<digest>`, the digest from the release's `image-digest` file (a release from before that file existed: `ghcr.io/onenomad-llc/basecamp-server:<VERSION>`) |
| `<NPM-PACKAGE>` | the published command-line package, for `npm install -g`: `@onenomad/cli@next` while the newest release is a beta, `@onenomad/cli` otherwise |

These names are stand-ins today and will change with the final name (Q-1). Use them exactly as written now.

| Stand-in | Today |
|---|---|
| product name | `Nomad Basecamp` |
| command line | `camp` |
| server admin command | `camp-admin` |
| name prefix of containers, networks and volumes | `nomad` |
| install directory and data directory | `/opt/nomad` and `/var/lib/nomad` |
| package scope | `@onenomad` |

## The state of things today

This file uses the path that works for any copy of the code, released or not:

- You put a copy of the repository on the server and the installer builds the server image there (`--build-from`).
- You run the command line from a copy of the repository too. Section 6.1 installs Node 24 and pnpm for it under your home folder, from a pinned download.

The shorter path, for a published release, is in the section "Published install" at the end. It is one `curl | sh` line and one `npm install -g`.

What the platform does today, beyond the sample app: variables and secrets (7.1), previews of a folder (7.2), custom domains (7.3), and apps made from a GitHub repository, with previews for pull requests (7.4), what a Next.js app keeps across a deploy (7.5), and cron jobs (7.6). Two of those need something a person does: the owner connects GitHub in a browser (it needs an HTTPS address), and the person creates the DNS record of a custom domain. Everything else you can do from the command line. Of 7.1 to 7.4, what ran is in the last section: GitHub was not run against GitHub, and a domain that verifies was not run.

The public address comes in three forms: `https://` plus the server's IPv4 address (IP mode with HTTPS, the default), `http://` plus the server's IPv4 address (IP mode, plain HTTP on purpose), or `https://` plus a domain the person owns, with automatic certificates (domain mode). No port, no IPv6. Section 3 says what each needs and what happens otherwise. If the person gave you a domain, read section 3.2 before you start.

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

`ufw` does not decide who can reach Nomad Basecamp. Docker publishes ports 80 and 443 for Caddy with its own firewall rules, which are applied before `ufw`'s, so those two ports are reachable from the internet whether or not `ufw` allows them (and a `ufw allow` for them changes nothing). UNVERIFIED on a real server: this is Docker's documented behaviour, and it was not run here, nor was the `ufw` output above (it is from the ufw documentation).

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
camp-admin
```

All of `install.sh`, `compose.yml`, `camp-admin` and `apps/server/Dockerfile` must be there. If one is missing, the copy is incomplete: copy again.

### 1.5 The installer's dry run

The dry run runs every check the real install runs and prints what the install would do. It changes nothing and installs nothing. Set the address first: it is `https://` and the server's public IPv4 address, in IP mode (`http://` instead asks for plain HTTP, section 3.1). For a domain, skip these two exports and set the variables in section 3.2 instead (`PUBLIC_URL` is then `https://<domain>` and `DOMAIN_FLAGS` is `--server-ip <the address>`); the rest of this section is the same, and the dry run also checks DNS.

```sh
# on the server
export SERVER_IP="<the server's public IPv4 address>"
export PUBLIC_URL="https://$SERVER_IP"
export DOMAIN_FLAGS=""
export RUN_DIR="$HOME/nd-install-run"
mkdir -p -m 700 "$RUN_DIR"
RESULT="$(sudo sh "$CHECKOUT/install/install.sh" --dry-run --json --build-from "$CHECKOUT" --public-url "$PUBLIC_URL" $DOMAIN_FLAGS 2>"$RUN_DIR/dry-run.log")"
echo "exit $?"
printf '%s\n' "$RESULT"
```

`$RUN_DIR` is a folder only you can read (mode 700), in your home folder: the installer's output files go there, not to `/tmp`, where their names are guessable and other users could read them. Stdout is exactly one JSON object. Progress goes to stderr, which the command above saves in `$RUN_DIR/dry-run.log`. A dry run takes no lock, so it works while a real run is going (it says so on stderr). A passing run (this one was run in `ubuntu:24.04`, with Docker not installed, which is the normal state of a fresh server). The captures in this section and in section 2 were made with `--public-url http://203.0.113.7`, before IP mode had HTTPS. With `https://203.0.113.7` the lines that differ are: `publicUrl` is `https://203.0.113.7`; the result also has `"mode":"ip"`, `"tls":"acme-ip"`, `appsAddress`, `serverIp`, `tlsIssuer` and `dnsCheck` (the fields of the table in section 2); the log says `ok    public address: https://203.0.113.7 (ip mode, with a certificate for the address)`; and the plan gains two steps, one for the certificate and one for waiting up to 60 seconds for it and falling back to http if it does not come:

```text
exit 0
{"ok":true,"dryRun":true,"publicUrl":"http://203.0.113.7","setupUrl":null,"setupComplete":null,"keyFile":"/var/lib/nomad/secrets/secret.key","dataDir":"/var/lib/nomad","version":null,"plan":["install Docker Engine and the compose plugin from https://download.docker.com/linux/ubuntu (noble, stable) with apt","create the directories /var/lib/nomad/data, /var/lib/nomad/data/update and /var/lib/nomad/secrets (mode 700) and /opt/nomad","write /opt/nomad/.env (mode 600, with a new random database password that is never printed) and /opt/nomad/compose.yml","create the Docker network nomad-apps (Caddy, the server and the storage join it; each project's apps get a network of their own from 10.201.0.0/16, made by the server when the project first deploys)","build the server image nomad-server:local from /src/apps/server/Dockerfile","start nomad-postgres (postgres:17.6-alpine, not published), nomad-server (migrations run on start), nomad-caddy (caddy:2.11.2-alpine, ports 80 and 443)","wait up to 180s for the server's health route (/v1/health)","route 203.0.113.7 to the server through Caddy (over the private admin network, which is the only address the server trusts forwarded headers from)","prepare the automatic builder image (downloads BuildKit and Railpack, once)","install camp-admin to /usr/local/bin/camp-admin","print the setup link (or say setup is complete)"]}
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
  would: create the directories /var/lib/nomad/data, /var/lib/nomad/data/update and /var/lib/nomad/secrets (mode 700) and /opt/nomad
  would: write /opt/nomad/.env (mode 600, with a new random database password that is never printed) and /opt/nomad/compose.yml
  would: create the Docker network nomad-apps (Caddy, the server and the storage join it; each project's apps get a network of their own from 10.201.0.0/16, made by the server when the project first deploys)
  would: confine the automatic builder: create the Docker network nomad-build (interface bb-nomad-build) for it alone; add iptables rules for that interface only (drop its traffic to the cloud metadata range 169.254.0.0/16, to private addresses 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16 and 100.64.0.0/10 other than its own subnet, and to this server's own ports), and two each for the apps' networks (nomad-apps and the range 10.201.0.0/16 the project networks are carved from: drop their traffic to 169.254.0.0/16, DNS excepted), from /opt/nomad/builder-firewall.sh, run again at boot by the systemd unit nomad-builder-firewall.service; where AppArmor is active, load the profile nomad-builder (Docker's default with mount and pivot_root allowed) in /etc/apparmor.d
  would: build the server image nomad-server:local from /src/apps/server/Dockerfile
  would: start nomad-postgres (postgres:17.6-alpine, not published), nomad-server (migrations run on start), nomad-caddy (caddy:2.11.2-alpine, ports 80 and 443)
  would: wait up to 180s for the server's health route (/v1/health)
  would: route 203.0.113.7 to the server through Caddy (over the private admin network, which is the only address the server trusts forwarded headers from)
  would: prepare the automatic builder image (downloads BuildKit and Railpack, once)
  would: install camp-admin to /usr/local/bin/camp-admin
  would: print the setup link (or say setup is complete)
The encryption key would be created at /var/lib/nomad/secrets/secret.key on first start. Back it up: losing it loses every stored secret.
```

On a real server the plan has one more step, after `install camp-admin`: `would: install the updater, which runs this installer's upgrade when the dashboard asks for one: /opt/nomad/updater.sh and the systemd units nomad-updater.path (it watches for /var/lib/nomad/data/update/request) and nomad-updater.service; a nomad-updater.path that was turned off stays off` (section 13.4). The capture above was made in a container, which has no systemd, so a run there prints a warning in its place: `warning: no systemd here: the dashboard cannot update this server (nothing would act on its request). Upgrade it with camp-admin upgrade.`

How to read the JSON:

| Field | Meaning |
|---|---|
| `ok` | `true`: every check passed and the exit code is 0. `false`: at least one check failed. |
| `dryRun` | always `true` here. |
| `publicUrl` | the address the install would use. It must be the address you passed. |
| `mode`, `appsAddress`, `serverIp`, `tlsIssuer`, `dnsCheck` | as in section 2's result: the mode, the pattern of app addresses, and in domain mode the address the DNS records must point at, the certificate source and whether DNS passed. |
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
{"ok":false,"dryRun":true,"error":{"code":"too_little_memory","message":"This server has 1024 MB of memory; the minimum is 4 GB.","hint":"Use a server with at least 4 GB of memory (or add swap and a larger plan). Nothing was changed."},"otherFailures":[]}
```

Do this and nothing else: do not install, do not add swap, do not retry. Tell the person, in these words with the real numbers filled in:

> I did not install Nomad Basecamp. The server has 1024 MB of memory and the minimum is 4 GB. The installer stopped with exit code 13 and changed nothing on the server. I can install it on a server with at least 4 GB of memory (or on this one after you resize it). Tell me when that is ready.

Several failures at once look like this (memory, disk and no source given, run together). The exit code is 13, the first one, and the others are listed:

```text
exit 13
{"ok":false,"dryRun":true,"error":{"code":"too_little_memory","message":"This server has 1024 MB of memory; the minimum is 4 GB.","hint":"Use a server with at least 4 GB of memory (or add swap and a larger plan). Nothing was changed."},"otherFailures":[{"code":"too_little_disk","exitCode":14,"message":"Only 2000 MB free where Docker keeps its images; the minimum is 10240 MB.","hint":"Free some space or use a bigger disk."},{"code":"no_image","exitCode":18,"message":"No server image to use: nothing is published yet and no flag was given.","hint":"Pass --image <reference> to use a published image, or --build-from <path to a checkout> to build it here."}]}
```

#### Installer flags

| Flag | What it does |
|---|---|
| `--dry-run` | runs every check, prints the plan, changes nothing |
| `--json` | one JSON object on stdout; progress on stderr |
| `--public-url` | the address people use: `https://<IPv4>` (IP mode with HTTPS, the default), `http://<IPv4>` (IP mode, plain HTTP on purpose) or `https://<domain>` (domain mode); no port, no IPv6, no `http://` with a domain (exit 2). Always pass it (section 3) |
| `--server-ip` | domain mode only: the server's public IPv4 address, which both DNS records must point at. Needed unless the address on the server's default route is a public one (exit 19 otherwise) |
| `--acme-email` | domain mode only: a contact address for the certificate authority. Optional |
| `--image` | use this server image instead of the release image. Needs a registry this server can reach |
| `--build-from` | build the server image from a checkout. Use this today |
| `--data-dir` | where uploads, logs and the key live. Do not change it |
| `--version` | on a server with nothing installed: install this published version (the one-line install, "Published install" at the end). On an installed server: upgrade it to this version instead (section 13). `camp-admin upgrade` runs it |
| `--force` | with `--version`: allow a version older than the running one. Never without the person's say |
| `--help` | print the flags and exit codes |

## 2. Install

The install takes 3 to 30 minutes, longer than a tool call or an SSH session can be trusted to last, so you start it in the background and poll it. It keeps running if your shell or your SSH connection ends. Start it once:

```sh
# on the server
export RUN_DIR="$HOME/nd-install-run"
mkdir -p -m 700 "$RUN_DIR"
rm -f "$RUN_DIR/exit" "$RUN_DIR/result.json" "$RUN_DIR/install.log"
nohup sh -c 'sudo sh "$1/install/install.sh" --json --build-from "$1" --public-url "$2" $4 >"$3/result.json" 2>"$3/install.log" </dev/null; echo $? >"$3/exit"' sh "$CHECKOUT" "$PUBLIC_URL" "$RUN_DIR" "$DOMAIN_FLAGS" >/dev/null 2>&1 &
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
==> Installing camp-admin
ok    camp-admin installed at /usr/local/bin/camp-admin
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
| `mode` | `ip` or `domain`. |
| `tls` | how the server is reached: `acme-ip` (`https://<IPv4>`, the address's certificate is in place), `http-fallback` (https was tried, no certificate arrived within 60 seconds, so `publicUrl` is `http://<IPv4>`: warn the person, fix the cause, run again), `none` (`http://<IPv4>` was asked for) or `acme-domain`. A dry run says what it will try. |
| `appsAddress` | the pattern of an app's address, for example `https://<app>-<project>[-<hash>].deploy.example.com`. Never build one yourself. |
| `serverIp`, `tlsIssuer`, `dnsCheck` | domain mode: the address the DNS records must point at; `acme`, `acme-staging` or `internal`; `passed`, or `skipped` (only with `internal`). In IP mode `serverIp` and `dnsCheck` are `null`, and `tlsIssuer` is set when `tls` is `acme-ip`, else `null`. |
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

The last line deletes `result.json`, which holds the link. If you lose the variables before you have handed the link over, `sudo camp-admin setup-link --json` makes a new one (section 5).

If the exit code is not 0, read `$RESULT` (it holds `error.code`, `error.message` and `error.hint`), read `tail -n 40 "$RUN_DIR/install.log"`, and go to section 9. Running the installer again is safe: it keeps the database password and the key and never recreates a volume.

## 3. The public address

Always pass `--public-url`. The installer can guess the address from the server's routing table, but on a cloud server with a private network address it guesses wrong, and a wrong address is hard to notice. The form of the address is the mode. A server with no domain is IP mode, and it has two forms (HTTPS is the default, plain HTTP is a choice); a server with a domain is domain mode:

| | IP mode, HTTPS | IP mode, plain HTTP | Domain mode |
|---|---|---|---|
| `--public-url` | `https://<IPv4>`, for example `https://203.0.113.9` (also what you get with no flag) | `http://<IPv4>`, for example `http://203.0.113.9` | `https://<domain>`, for example `https://deploy.example.com` |
| Other flags | none | none | `--server-ip <IPv4>` (the server's public address; optional only when the address on its default route is public), `--acme-email <address>` (optional) |
| The dashboard | `https://<IPv4>` with a short-lived Let's Encrypt certificate for the address; plain HTTP on the address is redirected to it once the certificate is in. If the certificate does not arrive, the install falls back to the next column with a warning (`"tls":"http-fallback"`) | plain HTTP | HTTPS; plain HTTP is redirected to it |
| An app's address | `https://<app>-<project>[-<hash>].<ip with dashes>.sslip.io`; plain `http://` answers on the same name with no redirect | `http://<app>-<project>[-<hash>].<ip with dashes>.sslip.io` | `https://<app>-<project>[-<hash>].<domain>` (one label below the domain) |
| Certificates | the address's (about 6 days, renewed by Caddy) and one per app name (90 days) from Let's Encrypt | none | one per name from Let's Encrypt, made by Caddy |
| DNS you must set | none (sslip.io resolves the app names) | none | two A records, see 3.2 |

All three work end to end. In all, never build an address yourself: read it from the deploy's output (section 7). The `-<hash>` part, 8 hex characters of a hash of the two slugs, appears when the app's slug or the project's slug contains a dash (as `sample-app` does), so two different apps never get the same address. The label is the same in every mode, so moving a server from one to another moves an address and never renames one. The API's `url` on a deployment and on an app is always the address to fetch: `https://` in domain mode, `http://` in plain IP mode, and in IP mode with HTTPS `https://` once Caddy holds the certificate for that name and `http://` until then (it answers either way).

### 3.1 IP mode

The server's public IPv4 address, `https://` (the default) or `http://` (plain HTTP on purpose). No port. Apps resolve through a public service (sslip.io), which learns the name asked about and nothing else; the machine that fetches an app needs to resolve `*.sslip.io`.

**With HTTPS (the default).** Caddy asks Let's Encrypt for a short-lived certificate for the server's own address (Let's Encrypt's `shortlived` profile: valid about 6 days, which Caddy renews by itself) and serves `https://<IPv4>`. The installer waits up to 60 seconds for it, as domain mode waits for its certificate, but a missing certificate is **not a failure** here: Let's Encrypt cannot reach every server (a firewall in front of ports 80 and 443 is the usual reason), so the installer warns, switches the server back to `http://<IPv4>`, and exits 0 with `"tls":"http-fallback"` and `publicUrl` set to the `http://` address. Running the installer again retries; only an `http://` address given with `--public-url` is kept as a choice. Tell the person which one they got: in the JSON, `"tls"` is `acme-ip` (https works) or `http-fallback` (plain HTTP, with the warning). Ports 80 and 443 must reach the server from the internet; Caddy's data volume `nomad_caddy_data` keeps the certificates and the account.

Apps in this mode get an ordinary 90-day certificate each from Let's Encrypt for their `sslip.io` name, the first time they are deployed, and plain HTTP keeps answering on the same name with no redirect, so an app is reachable while its certificate is pending. `sslip.io` is shared by everyone who uses it and its names share one large Let's Encrypt limit (250,000 certificates a week at the time of writing, from sslip.io's own page), so a certificate is sometimes refused or late: the deploy does not fail for it. The deploy waits up to 30 seconds for the certificate, says so in its log (`Waiting up to 30 seconds for the certificate for <address>`), and reports the address as `http://` if it did not come; the server asks Caddy every 30 seconds and the address switches to `https://` in the API as soon as the certificate is there. A custom domain added to an app gets its certificate the same way. `CAMP_TLS_ISSUER` (`acme`, `acme-staging`, `internal`) works as in domain mode, for the address's certificate too.

What the person should know: an `https://<IPv4>` page shows a normal padlock, the owner's password and the session travel over TLS, and the session cookie is `Secure`. Limits: the address's certificate depends on Caddy renewing every few days (if Let's Encrypt is unreachable for about six days, HTTPS on the address fails until it renews; plain HTTP on the address then answers again, because the redirect exists only while the certificate does); IPv6-only servers are not supported; and `sslip.io` is a third party that learns the app names asked about.

**A server installed by IP address before this** (saved as `http://<IPv4>`) moves to HTTPS on the next installer run, whether or not that run passes `--public-url http://<IPv4>` (older runs always passed it, so on such a server it is not taken as a choice; a run after this one that passes it is), the same way and with the same fallback (it is an update like any other, section 9 "Updating"). The server restarts with the `https://` address, Caddy switches on certificates, and the apps already live keep their `sslip.io` names, which get certificates (`url` reports `https://` as each arrives). Plain HTTP on the server's address then redirects to `https://<IPv4>`; anything that was given `http://<IPv4>` (a browser bookmark, `camp login http://<IPv4>`) must be given the `https://` address: a redirect to another origin makes an HTTP client drop the `Authorization` header (UNVERIFIED for the `camp` CLI), so log in again with `camp login https://<IPv4>`. The owner's session cookie belongs to its address, so the owner signs in again.

**Plain HTTP (`--public-url http://<IPv4>`).** No certificates anywhere. The dashboard and the owner's password travel over plain HTTP: the person should use a network they trust, and the session cookie is not marked `Secure`. It is for a server where HTTPS cannot work or is not wanted; the installer remembers the choice (it saves `CAMP_IP_PLAIN=1` in the env file).

### 3.2 Domain mode

Use it when the person has a domain they control and wants HTTPS. Ask the person which name to use; do not choose one. A name such as `basecamp.example.com` is the server's own dashboard, and every app sits one label below it, so the person needs two DNS records at their DNS provider, both type A, both pointing at the server's public IPv4 address:

| Name | Type | Value |
|---|---|---|
| `basecamp.example.com` (the name you pass) | A | the server's public IPv4 address |
| `*.basecamp.example.com` (a wildcard, for the apps) | A | the same address |

Both records must be **DNS only**: an unproxied record. If the provider offers a proxy (Cloudflare's "orange cloud" is the common one), turn it off for both records. A proxied record answers with the provider's addresses, not the server's, so the certificate authority never reaches this server and no certificate is issued, unless the provider is set to pass the challenge through, which this guide does not cover. An AAAA record must either point at this server too or not exist: the authority tries IPv6 first.

The installer checks DNS **before it changes anything** (so in the dry run too), from the server, with the server's own resolver: that `basecamp.example.com` and `nd-dns-check.basecamp.example.com` (a name under the wildcard that no app can have) both resolve to the address given with `--server-ip`. If not, it exits 31 and says which record is missing or wrong and what it should be. A name that was asked about before its record existed can be remembered as "missing" by resolvers for a while (up to an hour for some providers): if the record is there and the check still fails, wait and run the dry run again; do not reinstall.

Set the variables, then use the dry run and the install exactly as in sections 1.5 and 2 (they pass `$PUBLIC_URL` and `$DOMAIN_FLAGS`):

```sh
# on the server
export SERVER_IP="<the server's public IPv4 address>"
export DOMAIN="<the name the person chose>"
export PUBLIC_URL="https://$DOMAIN"
export DOMAIN_FLAGS="--server-ip $SERVER_IP"
getent ahostsv4 "$DOMAIN"
getent ahostsv4 "nd-dns-check.$DOMAIN"
```

Both `getent` lines must print `$SERVER_IP` (and only that). They are the same lookup the installer makes. What a domain install needs, besides the records: ports 80 and 443 open to the internet (Let's Encrypt connects to port 80, and sometimes 443, of every name it issues for, so this includes the cloud firewall), and Caddy's data volume `nomad_caddy_data`, which keeps the certificates and the account: do not delete it.

How certificates work, so you can reason about failures:

- Caddy obtains **one certificate per name**: the dashboard's name when the install finishes (the installer waits up to 120 seconds for it and exits 32 if it does not come), and one for each app's address **the first time that app is deployed**. There is no wildcard certificate in this version (it needs a different kind of proof that is planned for a later version).
- A first deploy of an app therefore waits for its certificate before it goes live, up to 120 seconds, while the old version of anything else keeps serving. The deploy's log says `Waiting for the certificate for <address>`. If no certificate comes, the deploy fails with `failure.kind` `certificate_not_issued` (section 9), the route is put back, and nothing is served at that address. A redeploy and a rollback reuse the app's address and so its certificate: they do not wait.
- Certificates renew by themselves, about 30 days before they expire, while the server runs. They live in the volume `nomad_caddy_data`, so restarting Caddy or the server loses none.
- Plain HTTP requests to the dashboard's name or to an app's name are answered with a redirect to HTTPS (status 308). Nothing else answers on port 80 except Let's Encrypt's challenge.
- The dashboard sends `Strict-Transport-Security: max-age=2592000` (30 days), without `includeSubDomains` and without `preload`: an operator's domain is not ours to commit. Apps send whatever they send.
- The session cookie is `Secure` and the same-origin check expects `https://<domain>`. `camp login https://<domain>` works as it does for any address, and the CLI's warning about plain HTTP appears for IP mode only.

**Let's Encrypt's rate limits** (from its published page, https://letsencrypt.org/docs/rate-limits/, read for this guide): up to 50 certificates per registered domain per 7 days, up to 5 certificates for the exact same set of names per 7 days, and up to 5 failed validations per name per hour. Each app address is its own certificate here, so a server that creates many apps in a week can reach the 50: the registered domain is the domain the person owns (`example.com` for `basecamp.example.com`), shared with everything else they issue certificates for under it, not only this server. A repeated failing deploy of one new address also uses the failed-validation limit. The wildcard certificate that removes the first problem is planned for phase 2. When a limit is reached, Caddy's log names it and the deploy fails with `certificate_not_issued`; the limit lifts by itself after its window. To rehearse a domain install without spending any of this, run the installer with `CAMP_TLS_ISSUER=acme-staging` (Let's Encrypt's staging directory, much higher limits; its certificates are not trusted by browsers or `curl`), and run it again without the variable for the real thing. UNVERIFIED: that Caddy then asks for real certificates for names that already have staging ones (it keeps certificates per authority, so it should); neither authority was contacted when this was written.

`CAMP_TLS_ISSUER=internal` makes Caddy issue from its own test authority instead: no DNS check, no traffic to any authority, certificates no browser trusts. It exists for the repository's tests and for trying a domain install without DNS; do not use it for a server people will use.

### 3.3 Moving a server from an IP address to a domain

The installer can be run again with `--public-url https://<domain>` on a server installed by IP address; the public address, the server's address (`--server-ip`) and the certificate settings may change on any run, unlike the name, ports and admin range (section 9). It is safe before or after the owner has been set up:

- It recreates the server container with the new address. The server then switches Caddy into domain mode, removes any route that is not under the domain (an IP-mode install's routes would otherwise be offered to a certificate authority), and gets the dashboard's certificate.
- **Apps already live move with it.** When the server restarts it gives each live app its new address, `https://<label>.<domain>`, and removes the old route: the old `sslip.io` address stops answering, and the app's certificate is requested at once. The app's container is not restarted. The API's `url` already reports the new address. Anything that pointed people at the old address has to be changed by the person.
- Before setup, the setup link is replaced by one that begins `https://<domain>/setup`. After setup, the owner's session from the old address does not carry over (a cookie belongs to its address): they sign in again at the new one.
- To go back, run it again with `--public-url http://<IPv4>`: the server leaves domain mode the same way, and the apps move back to their `sslip.io` addresses. Certificates stay in the volume.

The exact sequence, for a server already installed by IP address and not yet set up (`$CHECKOUT` is the checkout the first install used, updated to the version that has domain mode; the person creates the two DNS records first):

```sh
# on the server
export CHECKOUT="/usr/local/src/nomad-deploy"
export SERVER_IP="<the server's public IPv4 address>"
export DOMAIN="<the name the person chose>"
getent ahostsv4 "$DOMAIN"
getent ahostsv4 "nd-dns-check.$DOMAIN"
sudo sh "$CHECKOUT/install/install.sh" --dry-run --json --build-from "$CHECKOUT" --public-url "https://$DOMAIN" --server-ip "$SERVER_IP"
```

The dry run must exit 0 with `"mode":"domain"` and `"dnsCheck":"passed"`. Exit 31 names the record to fix. Then run it for real in the background exactly as section 2 does, with `PUBLIC_URL="https://$DOMAIN"` and `DOMAIN_FLAGS="--server-ip $SERVER_IP"` set, and poll. It takes the time of a normal re-run plus up to two minutes for the certificate. Then check, from the server:

```sh
# on the server
curl -fsS "https://$DOMAIN/v1/health" | grep -q '"status":"ok"' && echo "healthy" || echo "NOT healthy"
curl -sS -o /dev/null -w '%{http_code} %{redirect_url}\n' "http://$DOMAIN/"
echo | openssl s_client -connect "$DOMAIN:443" -servername "$DOMAIN" 2>/dev/null | openssl x509 -noout -issuer -enddate -ext subjectAltName
sudo camp-admin status --json
```

The health body says `"status":"ok"`; the second line prints `308 https://<domain>/`; the third names Let's Encrypt as the issuer and the domain as the subject alternative name; `publicBaseUrl` in the last is the `https://` address. Then hand the person the new setup link from the install's result (section 5), which begins with `https://`. If the install exits 32, the server is running but the certificate was not issued: section 9, "Certificates".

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

The address can be changed later by running the installer again with a different `--public-url` (section 3.3 for the move to a domain). It recreates the server container, and the setup link, if setup is not complete, changes with it. Do not change it after the person has set up unless the address was wrong or the person asked for a domain.

Not supported, refused with exit 2 (`usage`; the dry run reports it like any failed check): a port in the address, an IPv6 address, and `http://` with a domain name (a domain is only supported with HTTPS: browsers send people to `https://` anyway, and always for `.dev` names). Wildcard certificates for a domain come in a later version.

## 4. Verify

Check the server through the public address, from the server. Use the result's `publicUrl`: if `tls` is `http-fallback` it is the `http://` form of the address you passed (section 3.1), so set `PUBLIC_URL` to it first.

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
sudo camp-admin status --json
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

`camp-admin` takes `status`, `setup-link`, `token create`, `user reset-two-factor <email>`, `backup` (a platform backup now, waited for) and `doctor` (section 13.1), each with `--json`, and exits with these codes. The wrapper `camp-admin` adds 126 and 127 before the command runs, and runs `upgrade` itself (section 13.2: it is the installer, so its exit codes are the installer's).

If the owner loses their authenticator app and their recovery codes, `sudo camp-admin user reset-two-factor <email>` turns two-factor sign-in off for that account (any user, the owner included), ends its browser sessions and keeps its tokens. It is audited with origin server and prints a warning: until two-factor is turned on again on the Account screen, the password alone signs in. Exit 5 for an unknown email or an account without two-factor.

#### camp-admin exit codes

| Code | Meaning | What to do |
|---|---|---|
| 0 | success (`setup-link` also exits 0 when setup is already complete) | go on |
| 1 | unexpected error | read stderr; run `docker logs nomad-server`; stop and report if the cause is not clear |
| 2 | bad usage, or the server's environment is incomplete | fix the command; the message names the problem |
| 3 | setup is not complete | `token create` before the person has finished setup: wait for the person (section 5) |
| 4 | cannot reach the database | `docker ps` must list `nomad-postgres` as healthy; run the installer again |
| 5 | refused, for example an unknown project or a date in the past, or a backup that failed | read the message |
| 6 | `doctor`: at least one check failed | read the report: each failed check says what to do (section 13.1) |
| 126 | the server container is not running | `docker ps -a`; run the installer again |
| 127 | Docker is not installed or not on PATH | run it with `sudo`; check `command -v docker` |

## 5. The one step that needs a person

Hand the person the setup link, which is in `$SETUP_URL`. You print it to the person once, and nowhere else.

Say exactly this, with the link filled in:

> Nomad Basecamp is installed. To finish, open this link in your browser: `<the setup link>`. It asks for an email address and a password: those become the owner account. Choose a password you do not use anywhere else. [Only if the result says `"tls":"http-fallback"` or `"tls":"none"`, add: The page loads over plain http, so use a network you trust. When `tls` is `acme-ip`, or in domain mode, leave that out: the page is HTTPS.] Do not tell me the password; I do not need it and must not have it. The link works once and expires in 24 hours. If it stops working, tell me and I will make a new one. Tell me when you are done.

Rules, with no exceptions:

- Never open the link yourself. Never fetch it with curl. Never call the setup API. It would make you the one who chose the owner's password.
- Never choose the owner's password, and never ask the person for it.
- Do not run `camp-admin setup-link` while the person is still using the link. It makes a new link and the earlier one stops working at once. There is only ever one live link.

How you know setup is complete, without the person saying so. Poll the status every 10 seconds, for at most 30 minutes:

```sh
# on the server
i=0
until sudo camp-admin status --json | grep -q '"setupComplete":true'; do i=$((i+1)); [ "$i" -ge 180 ] && break; sleep 10; done
sudo camp-admin status --json
```

The loop ends when `setupComplete` is `true`, or after 180 tries. After it, read the last status: if `setupComplete` is `true`, go on. If it is still `false`, the person has not finished. Tell them the link is still valid (24 hours), and stop polling. Do not make a new link unless the person says it does not work, or `hasLiveSetupLink` is `false`.

When setup is done:

```json
{"ok":true,"setupComplete":true,"hasLiveSetupLink":false,"publicBaseUrl":"http://203.0.113.9","database":"reachable"}
```

If the link expired (24 hours passed, or `hasLiveSetupLink` is `false` with `setupComplete` `false`), make a new one and hand over the new link only:

```sh
# on the server
sudo camp-admin setup-link --json
```

```json
{"ok":true,"status":"link_created","url":"http://203.0.113.9/setup#token=<cut>","expiresAt":"2026-12-04T10:03:34.376Z","message":"Open this link in a browser to create the owner account. It works once."}
```

Once the owner exists the same command answers, with exit code 0 and no link:

```json
{"ok":true,"status":"setup_complete","message":"Setup is already complete: this server has an owner. Sign in as the owner."}
```

## 6. Your own access

You need the `camp` command, then a token that is yours.

### 6.1 The command line

`camp` needs Node 24 or newer and pnpm 10. A fresh server has neither, and this guide does not assume them. It installs both under your own home folder (no root needed, nothing outside `$HOME`), then runs the command line from a copy of the repository. There is one way to do it, in three steps. Run them on the CLI machine (the server, if that is where you work). The steps use only these downloads, and nothing is piped from the network into a shell:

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
cd "$CLI_SRC" && corepack enable && pnpm install --frozen-lockfile --filter @onenomad/cli...
```

```text
Done in 2.2s using pnpm v10.34.6
```

The pnpm run prints a warning box about ignored build scripts (`esbuild`); that is normal. The first run downloads about 150 packages, so it needs the network; it took 2 to 4 seconds here with a warm cache, expect up to a minute on a new server. A non-root user can do all of this: the copy is yours, so the root-owned checkout is only read.

Step 3, make `camp` a program, so it survives between your commands and runs from any folder (it names Node and the copy by absolute path):

```sh
# on the CLI machine
printf '#!/bin/sh\nexec "%s/bin/node" "%s/packages/cli/bin/camp.js" "$@"\n' "$NODE_DIR" "$CLI_SRC" > "$HOME/.local/bin/camp"
chmod +x "$HOME/.local/bin/camp"
export PATH="$HOME/.local/bin:$PATH"
camp version --json
```

If a later command says `camp: command not found`, your shell forgot the `PATH`: run `export PATH="$HOME/.local/bin:$PATH"` again.

Where the login is saved: `camp login` writes `$HOME/.config/camp/config.json` (the folder is mode 700, the file mode 600). That is outside the checkout and outside every app folder, and it must stay that way. Do not set `CAMP_CONFIG_DIR` to a folder inside an app you deploy: `camp deploy` leaves out only a folder named `.camp`, so a login saved in, say, `./.camp-config` would be listed among the files to send (this was checked: `camp deploy --dry-run` listed `.camp-config/config.json`, which holds the token).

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

Before you sign in, `camp version --json` prints only `"cli"`. Every `camp` command takes `--json`: one JSON document on stdout, and progress, hints and warnings on stderr. Use `--json` and read stdout.

### 6.2 Make your token

On the server. `camp-admin token create` makes a token for the owner, with the default scopes only. There is no flag for scopes. Its answer holds the token's secret, which is shown once. This is the shape of that answer, for reading only (do not run `camp-admin token create` on its own, bare: the secret would land in your transcript, and you would have to make a second token):

```json
{"ok":true,"token":{"id":"tok_0q6bfv3vwcpayz2y7hgghv0jg5","name":"install-agent","scopes":["deploy","logs:read","rollback"],"projectIds":null,"expiresAt":null,"createdFrom":"server"},"secret":"camp_<cut>","message":"Store the secret now: it is shown once and cannot be recovered."}
```

What the token can do:

| Scope | Allows |
|---|---|
| `deploy` | create projects and apps, upload and deploy, change an app's settings |
| `logs:read` | read build, deploy and app logs |
| `rollback` | roll an app back to an earlier version |

It cannot delete a project or app (scope `delete`), manage domains (`domains`), read secret values (`secrets:read`), or create, list and revoke tokens (`tokens:manage`). Those are elevated scopes. A token made by `camp-admin` never has them, so `camp tokens create|list|revoke` with it answers `missing_scope` with exit code 4, naming `tokens:manage` (checked on a real server, 2026-12-03). A token that does hold `tokens:manage` can create only tokens with scopes, projects and an expiry no wider than its own, and can list and revoke only its own user's tokens. Only the owner, signed in with a browser, can grant an elevated scope, for example by approving an `camp login` in the browser (section 9, "I need an elevated scope"). Ask the person; do not work around it.

The token belongs to the owner and covers every project the owner can reach. Do not pass `--project`: a token made with `--project <slug>` cannot create projects (section 7 explains).

Make the token and keep the secret in a shell variable in the same command. Never print it, never write it to a log, a file you leave behind, or the chat:

```sh
# on the server
CAMP_TOKEN="$(sudo camp-admin token create --name "install-agent" --json | sed -n 's/.*"secret":"\([^"]*\)".*/\1/p')"
case "$CAMP_TOKEN" in camp_*) echo "token stored" ;; *) echo "no token: read section 9" ;; esac
```

```text
token stored
```

Run this command once. Each run makes a new token. If the CLI machine is not the server, run the command over SSH and keep the output the same way: `CAMP_TOKEN="$(ssh "$SSH_TARGET" sudo camp-admin token create --name install-agent --json | sed -n ...)"`.

### 6.3 Sign in

```sh
# on the CLI machine
export CAMP_SERVER="$PUBLIC_URL"
printf '%s' "$CAMP_TOKEN" | camp login "$CAMP_SERVER" --token-stdin --json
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
camp whoami --json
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

`user.isOwner` is `true` and `scopes` is the three default scopes. If it prints `not_signed_in` (exit 3), the token was not accepted: make a new one. Instead of logging in you can set `CAMP_SERVER` and `CAMP_TOKEN` in the environment of each command. Do not use `--token`: command lines show up in process lists.

Now remove the token from your shell: `unset CAMP_TOKEN`.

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
camp projects create "Sample" --dry-run --json
camp projects create "Sample" --json
```

```json
{
  "id": "prj_0s8zmn17s381n8tfrtkrd8yn4n",
  "organisationId": "org_j7gpe42z9g6dtgt4dbhjjktgcs",
  "name": "Sample",
  "slug": "sample",
  "createdAt": "2026-12-03T10:05:20.500Z",
  "next": "camp apps create <name> --project sample"
}
```

If there is more than one project, `camp` refuses to choose one for you (exit 2). Always pass `--project sample`, as the commands below do.

Deploy. `--create` makes the app if it does not exist. A dry run lists what would be sent and changes nothing:

```sh
# on the CLI machine
camp deploy --project sample --app sample-app --create --dry-run --json
```

Then the real deploy. Send stdout to a file: it holds about 300 lines of build log and you need the last two.

```sh
# on the CLI machine
camp deploy --project sample --app sample-app --create --json > /tmp/deploy.json 2> /tmp/deploy.err
echo "exit $?"
tail -n 1 /tmp/deploy.json
```

```text
exit 0
{"event":"end","data":{"reason":"finished","ok":true}}
```

This took 85 seconds the first time (a cold build). It follows the build for up to 15 minutes. Exit codes: 0 live; 7 failed (section 8); 10 gave up waiting (or a request timed out) but did not cancel the deployment (check with `camp deployments list sample-app --project sample`); the others are in section 9.

The lines in `/tmp/deploy.json` are JSON objects, one per line. In order: `created`, many `log` lines, then exactly one of `deployed`, `failed`, `cancelled`, `superseded` or `timeout`, then `end`. `created` carries the ids of the deployment and the app. The address is in the `deployed` event:

```sh
# on the CLI machine
APP_URL="$(sed -n 's/.*"event":"deployed".*"url":"\([^"]*\)"}}$/\1/p' /tmp/deploy.json)"
echo "$APP_URL"
```

```text
http://sample-app-sample-b9f7a281.203-0-113-9.sslip.io
```

The form is `<app>-<project>[-<hash>].<ip with dashes>.sslip.io` (section 3); `sample-app` holds a dash, so the hash follows the names. Use the address the deploy printed, as above: never type one in or build it from the names. The deploy also saved `.camp/link.json` in the folder, so later `camp deploy` commands from this folder need no `--app`. It holds ids only.

Fetch it:

```sh
# on the CLI machine
curl -fsS "$APP_URL/"
```

```text
hello from sample-app v1
```

The address is `http://` in the output above, which is what a deploy prints when the app's certificate was not in yet (section 3.1). In IP mode with HTTPS it can be `https://` instead if the certificate came within the deploy's 30 seconds, and in domain mode it is `https://`: use what the deploy printed, and `curl` works with both. If curl cannot resolve the name (`Could not resolve host`), your machine cannot resolve `sslip.io`. Ask Caddy by its address instead (UNVERIFIED): `curl -fsS --resolve "${APP_URL#http://}:80:$SERVER_IP" "$APP_URL/"` (for an `https://` address, port 443 and `${APP_URL#https://}`).

Make a second version, so there is something to roll back to:

```sh
# on the CLI machine
sed -i 's/const VERSION = "v1"/const VERSION = "v2"/' server.js
camp deploy --json > /tmp/deploy.json 2> /tmp/deploy.err
echo "exit $?"
curl -fsS "$APP_URL/"
```

```text
exit 0
hello from sample-app v2
```

### 7.1 Variables and secrets

An app's environment variables are set with `camp env`. A variable belongs to one app and one environment: production, or `--preview`, the one set that every preview of the app shares (section 7.2). The sample app ignores its variables, so the commands below use its names but are for an app of your own.

```sh
# on the CLI machine
camp env list --project sample --app sample-app
printf %s "$VALUE" | camp env set LOG_LEVEL --project sample --app sample-app
printf %s "$VALUE" | camp env set DATABASE_URL --secret --project sample --app sample-app
camp env set TLS_KEY --secret --from-file ./key.pem --project sample --app sample-app --dry-run
camp env import .env.production --project sample --app sample-app
camp env rm LOG_LEVEL --yes --project sample --app sample-app
```

- **A value never goes on the command line.** It comes from standard input (above, with `printf %s`) or from `--from-file`. `camp env set KEY=value` and `camp env set KEY value` are refused with exit 2 and nothing is sent: a value on a command line stays in shell history and in the logs of whatever copies the command. Set `$VALUE` in your shell from what the person gave you, and do not echo it. One line break at the end of the input is dropped, so `echo` works too; `printf %s` is exact. The CLI never prints a value it was given.
- **`--secret`** marks the variable secret: it is stored encrypted, and its value is shown only to those who may read secrets (below). Without `--secret` a new variable is plain and an existing one stays what it is. `camp env import <file>` sets every `KEY=value` line of a `.env` file in one call (all are set or none, at most 500; `--secret` makes them all secret). Names use letters, digits and underscores, a value is at most 64 KiB, and `PORT` is set by the platform. `--dry-run` checks and shows what would change.
- **Who may read a secret's value.** `camp env list` shows every name and every plain value. A secret's value is shown as `(secret, hidden)` (in `--json`, `"value": null`) unless the caller is the owner or a project admin, or holds the `secrets:read` scope. The token from section 6.2 does not have that scope, so it can set a secret and never read it back: that is on purpose, so do not look for a way around it. If you need the value, ask the person. A developer can create and replace secrets (never seeing the old value) and change plain variables, but not delete a secret; a viewer cannot list variables (exit 4).
- **A change applies on the next deploy.** Every answer says so (`appliesOnNextDeploy` in `--json`). The running version is not touched, and a rollback starts the old version with the variables it had.
- **What a deploy does with them.** The variables are read once when a deploy starts building. The build gets them (as the automatic builder's build environment, or as build args for the `ARG`s a Dockerfile declares) and so does the running container. So a secret is visible to the app's own build: it can end up in build output and baked into an image layer if the build prints or copies it. The server hides each secret's value in the logs it stores and shows, but a build that changes the value first (encodes or splits it) is not caught. Never print a variable's value into a log you hand to the person.

The answers have no sample here because their values come from you. The shape of one, UNVERIFIED (read from the CLI's source; the end-to-end test checks that set, list and a deploy work and that no log holds the secret):

```text
Set DATABASE_URL (secret, production). This applies on the next deploy.
```

### 7.2 Previews from a folder

A preview is a second copy of an app, running beside production at an address of its own, with the preview variables and no effect on production. `camp deploy --preview <branch>` deploys the folder to the preview of that branch. The branch is only a name; it does not have to exist anywhere. The first deploy makes the preview, and the same name again redeploys it at the same address.

```sh
# on the CLI machine
printf %s "$VALUE" | camp env set API_BASE --preview --project sample --app sample-app
camp deploy --preview feature-login --project sample --app sample-app --dry-run --json
camp deploy --preview feature-login --project sample --app sample-app --json > /tmp/preview.json 2> /tmp/preview.err
echo "exit $?"
camp previews list --project sample --app sample-app --json
camp previews rm feature-login --yes --project sample --app sample-app
```

- The address is `<app>-<project>-<branch>` made into one label under the same suffix as production (in IP mode `<label>.<ip with dashes>.sslip.io`, in domain mode `<label>.<domain>`). A branch with characters a name cannot hold, or one that makes the label too long, is cleaned or cut and gets a hash, so two branches never share an address. Never build it yourself: the `deployed` event of `--json` has it (`url`, read as in section 7), and `camp previews list --json` lists each preview's `branch`, `url` and live deployment. Its certificate and its `http://` until it comes are as for any app address (section 3.1).
- The preview variables are one set, shared by all the app's previews (`camp env set KEY --preview`, `camp env list --preview`). They are not production's, and production's are not copied to a preview.
- **At most 20 previews per app**, because each is a running container. The 21st is refused with exit 11 and the reason `too_many_previews` (section 9): remove one first. `camp previews rm <branch>` stops its containers and takes its address, images and logs away at once. It cannot be undone, but deploying the branch again brings it back at the same address. With no terminal it needs `--yes` (exit 2 without it).
- A preview is deployed again, not rolled back: `camp rollback` on a preview's deployment is refused (exit 7, reason `preview`). The app's `url`, `camp apps get` and `camp logs <app>` are production's; read a preview's log with `camp logs --deployment <id>`.
- A developer may deploy to and remove previews. A token needs the `deploy` scope.

### 7.3 Custom domains

A custom domain is a name the person owns, pointed at an app, in place of its automatic address. Adding one needs the `domains` scope, which a token from `camp-admin` cannot have: see section 9, "I need an elevated scope". The name is the person's to choose, and so is the DNS record: you can say which record to create, not create it.

```sh
# on the CLI machine
camp domains add shop.example.com --project sample --app sample-app --json
camp domains verify shop.example.com --project sample --app sample-app --json
camp domains list --project sample --app sample-app
camp domains rm shop.example.com --yes --project sample --app sample-app
```

- `domains add` saves the name as `pending` and answers with `record`: **an A record from the name to the server's public IPv4 address**, DNS only (not proxied, as in section 3.2). On a server with a domain a subdomain can use `alternative` instead, a CNAME to the app's automatic address, which follows the server if its address changes. Nothing is routed yet. A name serves one app on this server: one another app has is refused with exit 11 and the reason `domain_taken` (one this app already has: `domain_exists`). A wildcard, an IP address, the server's own names and the automatic `sslip.io` names are refused with exit 6.
- Hand the person the record and wait until they say it is in. Then `domains verify` looks the name up **from the server**. It exits **0 either way**, so read the JSON: `check.passed` is `true` and `domain.status` is `verified`, or `check.passed` is `false`, the status stays `pending`, and `check.expected` and `check.found` say what DNS should have returned and what it did. A record only just created fails the first time, and some resolvers remember a missing name for up to an hour. Verify is safe to repeat; do not repeat it more than once a minute.
- Once verified the app answers at the name with its live version, and follows each deploy and rollback with no further step. `camp domains list` shows `pending` or `verified`, and the record still to create for a pending one.
- **Certificates.** In domain mode and in IP mode with HTTPS a verified name gets a certificate of its own from Let's Encrypt, asked for by Caddy, and counts toward Let's Encrypt's limits like an app address (section 3.2); `domain.url` is `https://` once it is in. In plain IP mode (`http://<IPv4>`) there are no certificates and the name answers over plain HTTP.
- `domains rm` takes the name away at once (`--yes` with no terminal). The app's automatic address is not touched.

UNVERIFIED: a name that verifies was not run. The installed server reads DNS with the machine's own resolver, which a test cannot answer for, so the end-to-end test runs the add, the list, a verify that does not pass (`check.passed` false, exit 0) and the removal. The passing check and the routes are covered by the server's own tests with a stub resolver.

### 7.4 GitHub: deploy from a repository

An app can be made from a GitHub repository. Then a push to its production branch deploys it, and a pull request gets a preview. It hangs on one connection that **needs a person once**.

**The person's part.** The owner connects GitHub in a browser: they open `<publicUrl>/github/connect` (or Settings in the dashboard) while signed in, press Continue, and confirm on GitHub's own page. That creates a GitHub App for this server (named `Nomad Basecamp (<host>)`) through GitHub's manifest flow; GitHub then sends them back to install it on their account or organisation, on all repositories or chosen ones. You cannot do this for them: it needs the owner signed in to a browser and GitHub's own confirmation, and you must never ask for a GitHub password. It also needs **an HTTPS address for the server**, because GitHub sends its webhooks only to HTTPS: on a plain-HTTP install connecting is refused with exit 6 and the reason `github_needs_https`. IP mode with HTTPS (`"tls":"acme-ip"`, the default) works; a server that fell back to plain HTTP (section 3.1) or was installed with `http://` must be fixed or moved to a domain first. Tell the person which they have before you start.

**What you can do after that.** `apps import` needs a project admin (or the owner), `github repos` too, and `apps sync` a developer with the `deploy` scope; `github status` any signed-in person or token:

```sh
# on the CLI machine
camp github status --json
camp github repos --json
camp apps import acme/web --project sample --dry-run --json
camp apps import acme/web --project sample --no-wait --json
camp apps sync --app web --project sample --json
camp apps set web --project sample --fork-previews off
```

- `camp github status` says whether GitHub is connected and where its app is installed. `needsHttps` true means the server cannot connect yet. `camp github repos` lists the repositories the connection can see (`owner/name`, default branch, public or private): the ones `apps import` takes. None means the app is not installed on anything yet; `status` says where to install it.
- `camp apps import <owner/name>` makes an app from a repository and deploys the latest commit of its production branch (`--branch`, default `main` when the repository has it, else its default branch; `--root <dir>` for a folder inside it; `--app <name>`). It follows the deployment like `camp deploy` does, with the same events and exit codes; `--no-wait` returns at once. A deployment from GitHub records its commit: `camp deployments get <id> --json` has `commit` (`sha`, `message`, `author`, `repository`).
- `camp apps sync` deploys the newest commit of the production branch again, for an app made by import. When that commit is already live it exits 11 (reason `already_live`) and changes nothing; `--force` deploys it again. An app made from an uploaded folder is refused with exit 11 and the reason `not_github_source`.
- **What pushes and pull requests do.** A push to the production branch deploys that commit to production (skipped when it is already live or already building). A pull request opened, reopened or pushed to deploys a preview of its branch, at an address as in section 7.2; closing it removes the preview. Those previews count toward the 20 per app.
- **What GitHub shows.** Each deployment of a commit reports a **commit status**, `Nomad Basecamp/production` or `Nomad Basecamp/preview`: pending while it builds, success when live, failure with the failure's kind and reason, error when cancelled or replaced. A pull request's preview also gets **one comment** with its address, commit and state, which is edited in place on each push, never added again. GitHub refusing a report never fails a deploy.
- **Fork previews are off by default** (`camp apps set <app> --fork-previews off`), and a pull request from a fork does nothing then. A preview builds the pull request's code with the app's **preview variables, which can hold secrets**, so a fork's author, who may be anyone, could read them by changing the build. Only a project admin can turn it on (`--fork-previews on`, applies at once). Do not turn it on yourself: tell the person the risk and let them decide. A fork's preview is for the branch `<fork owner>:<branch>`.
- **Secrets are visible to builds.** Whoever can push to a connected repository's production branch is running code on this server with the app's production variables, and whoever can open a pull request (with fork previews on) does so with the preview variables. The platform trusts whoever can deploy (section 10); a repository's collaborators now can.
- If the GitHub App is removed from the account that owns a repository, syncs and deploys for that app are refused with exit 11 and the reason `github_access_removed` (`github_access_lost` when only that repository's access went): the person installs it again. GitHub not answering is exit 7, `github_error`: try again in a moment.

UNVERIFIED: none of 7.4 was run against GitHub itself, only against the repository's fake of it (`apps/server/test/github-deploy.e2e.test.ts`: the manifest flow, installation, import, pushes, pull requests, statuses, the comment, fork refusal) and as dry runs of these commands. The first real connection is the check in task 2.12's last step. What is described here is read from the code. The end-to-end test of the installed server does not cover GitHub: it has no HTTPS address, and the fake cannot be pointed at by the installed server without changing its configuration.

### 7.5 Next.js apps: caches and open tabs across a deploy

A Next.js app needs nothing from you for either of these: the build notices the `next` dependency in `package.json` (a Dockerfile app too) and the platform does the rest. What a redeploy keeps and drops:

| | Across a redeploy |
|---|---|
| the data (`fetch`) cache | **kept**: the next version serves what the last one fetched until the entry's own `revalidate` is over |
| the image optimisation cache (`/_next/image`) | **kept**: the first image request of the new version can already be a hit (`X-Nextjs-Cache: HIT`) |
| rendered ISR pages | **not kept**: each version starts from its own prerendered pages. Pages stored by an old version link to scripts the new one no longer has, so they must not be shared. Vercel starts them fresh per deployment too |
| a browser tab opened on the previous version | **keeps working** for the skew window (below) |

- **How the caches are kept.** The app gets one named volume, mounted at `<the image's working directory>/.next/cache` in every version's container (the old and the new one share it during a switch). It is removed with the app. Only that folder, never the rendered pages.
- **The 1 GiB cap.** The volume may hold at most 1 GiB. After each deploy goes live, and every 6 hours, the oldest image entries are cleared first, then the oldest fetched entries, until it fits. There is no setting for the cap.
- **The standalone limit.** The folder above is the one `next start` uses, which is what the automatic builder runs, even with `output: "standalone"` in `next.config`. An app whose own Dockerfile starts `node .next/standalone/server.js` keeps its caches under `.next/standalone/.next/cache`, which is not mounted, so they are lost at each deploy. A Dockerfile with no `WORKDIR` gets no volume either. Run `next start` if the caches matter.
- **The skew window.** A Next.js build gets `NEXT_DEPLOYMENT_ID` (the deployment's id), so its pages carry `?dpl=<id>` on their assets and an `x-deployment-id` header on their data requests. After a deploy the **previous version stays running for the window**, 60 minutes by default, and the proxy sends it the requests that name its id (and retries an unlabelled `/_next/static` request that 404s on it). Everything else goes to the new version. When the window ends the old container stops, and a request that names its id gets the new version (an old tab then loads the new page on its next navigation). Only the one previous version is kept, and while it runs the app costs one more container.

```sh
# on the CLI machine
camp apps set web --skew-window 30 --project sample
camp apps set web --skew-window 0 --project sample --dry-run
camp apps get web --project sample --json
```

- `--skew-window <minutes>` takes 0 to 1440; 0 turns it off. It applies on the next deploy, like the other settings of `camp apps set`.
- Tell the person the cost: on a small server a second Next.js container is real memory for the window (a Next.js build needs about 1 GB). A shorter window is the way to spend less.
- A Next.js app's `NEXT_DEPLOYMENT_ID` is set by the platform: a variable of that name you set yourself is replaced.

UNVERIFIED: not run on a real server. The end-to-end test `e2e/phase-5.test.ts` ran it on a stack the real installer made in a container, with a Next.js 16 fixture: version 2 served version 1's fetched data and an image cache hit; version 1's assets (`?dpl=`) and an RSC request with `x-deployment-id` were answered by version 1 while the window was open, and by version 2 after a one-minute window. It did not run Next.js 15 or an app whose Dockerfile runs the standalone server, and the 1 GiB cap is covered by the server's own tests, not by this guide's run.

### 7.6 Cron jobs

A cron job makes the server call a path of the app's live production version on a schedule, with `GET`. The app does the work and answers; a 2xx answer is a success. It works for any app, not only Next.js.

```sh
# on the CLI machine
camp cron add "*/15 * * * *" /api/cron/cleanup --project sample --app sample-app --dry-run
camp cron add "0 9 * * 1-5" /api/report --tz Europe/London --timeout 120 --project sample --app sample-app
camp cron list --project sample --app sample-app
camp cron run crn_EXAMPLE --project sample --app sample-app
camp cron runs crn_EXAMPLE --project sample --app sample-app
camp cron update crn_EXAMPLE --disable --project sample --app sample-app
camp cron rm crn_EXAMPLE --yes --project sample --app sample-app
camp cron secret --project sample --app sample-app
```

- **Schedules.** Five fields (`minute hour day-of-month month day-of-week`) with numbers, ranges, steps, lists and month and day names, or `@hourly`, `@daily`, `@weekly`, `@monthly`, `@yearly`. The smallest step is one minute. **The schedule is read in UTC** unless the job has a time zone (`--tz Europe/London`, any IANA name); daylight saving follows the zone. Never assume the person means their local time: ask, or give `--tz`.
- **Limits.** At most 20 jobs per app (the 21st is exit 11). `--timeout` is 1 to 300 seconds, 60 by default. A schedule or zone that cannot run is exit 6. The path starts with a single `/`, has no host, and may have a query string. A job calls the app's **production** version only, never a preview. Changing jobs needs the developer role and a token with the `deploy` scope.
- **`CRON_SECRET`.** Each app has a secret, made when its first job is added. The server sends it on every call as `Authorization: Bearer <secret>`, and the app gets the same value in its environment variable `CRON_SECRET`. **The app must check it**, otherwise anyone who knows the path can start the job:

```js
// a Next.js route handler, app/api/cron/cleanup/route.js
export function GET(request) {
  if (request.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) return new Response("unauthorized", { status: 401 });
  // ...the work...
  return Response.json({ ok: true });
}
```

- **The first deploy.** The secret reaches the app with a deploy. An app that got its first job after its last deploy does not have `CRON_SECRET` yet: **deploy again** (`camp deploy`). Until then the call is sent with a secret the app does not know. The same goes for `camp cron secret --rotate`: the new value reaches the app with its next deploy, and the platform keeps sending the old one until then. A variable of your own named `CRON_SECRET` is kept instead of the platform's. `camp cron secret --reveal` prints the value, needs the owner, a project admin or the `secrets:read` scope, and is recorded in the audit log: do not print it into a log you hand to the person.
- **Run history.** `camp cron runs <id>` lists runs, newest first, with the outcome: `succeeded` (a 2xx answer), `failed` (another answer, or no answer), `timed_out`, `skipped` (the previous run was still going, or the app has no live version) and `missed` (the server was not running when it was due; nothing is made up afterwards). Runs are kept 30 days. `camp cron list` shows each job's next run and latest outcome. One run of a job at a time. A failed or timed-out run is recorded in the history.
- **`vercel.json` crons.** A `vercel.json` at the app's root directory with `{"crons": [{"path": "/api/x", "schedule": "0 5 * * *"}]}` makes jobs with the source `vercel.json` when a production deploy goes live, and the next production deploy puts them back in step with the file (a removed entry is removed, a changed one is changed). An entry that cannot run (bad path or schedule, a duplicate) is skipped with a line in the build log; a file that is not valid JSON changes nothing. Vercel runs these in UTC, so they do too. Jobs added with `camp cron add` (source `api`) are not touched.

UNVERIFIED: not run on a real server. `e2e/phase-5.test.ts` ran, on the stack of 7.5: `cron add` before the app's first deploy (the container had `CRON_SECRET`), a scheduled run and a run by hand recorded as `succeeded`, and a job with the source `vercel.json` from a deploy. The examples above with `crn_EXAMPLE` stand for the id `cron add` prints; `camp cron secret --reveal` and `--rotate`, a time zone, the outcomes other than `succeeded`, and `missed` were not run by that test (the server's own tests cover them).

### 7.7 Databases: Postgres and Redis

A project can have databases: each one is its own container on a private network, with its own volume and a generated password. Nothing outside the server can reach it unless the owner turns public access on. An app that is attached to a database gets its connection string as a secret variable.

```sh
# on the CLI machine
camp db create main
camp db create cache --kind redis
camp db list
camp db attach main --app sample-app --project sample
camp db attach cache --app sample-app --project sample
camp db get main
camp db update main --memory 512 --dry-run
camp db restart main --dry-run
camp db public main --on --dry-run
camp db psql main
camp db detach cache --app sample-app --project sample
camp db rm cache --yes
```

- **Create, then wait.** `camp db create` answers at once with the status `creating`. Run `camp db list` until it says `running`; a `failed` database says why in the same line, and `camp db restart` tries again. The first database of a version on a server pulls an image, which takes longer. An account may have 50 databases; the 51st is exit 11. Databases belong to the account, not to a project: a name is unique in the account, and one database can be connected to apps in several projects.
- **Kinds and versions.** `--kind postgres` (the default) takes `--major 16`, `17` or `18` (default `18`). `--kind redis` runs **Valkey 9**, the open-source fork of Redis that speaks the same protocol, so any Redis client works; its only major is `9`. A database never changes its major by itself. Memory is `--memory` in MiB, 128 to 16384; the default is 256 for Postgres and 128 for Redis. Changing it (`camp db update`) recreates the container on the same volume: the data stays and connections drop for a few seconds.
- **Attach, then deploy.** `camp db attach` (give the app by id, or by slug with `--project`) puts the connection string into the app as `DATABASE_URL` (Postgres) or `REDIS_URL` (Redis), or the name you give with `--as`. It reaches the app **with its next deploy**, not before: deploy again (`camp deploy`) and the new version has it. It is a secret variable that only the running container gets, never a build. A variable of your own with the same name wins over the platform's. The host in the string is the database's slug on the private network, so it works only from apps of the same server.
- **Previews share the production database in version 1.** An app's preview deployments get the same `DATABASE_URL` as production and write to the same data. If that is not what you want, do not test destructive changes in a preview, or attach a second database under another name with `--as` and read that variable in the preview.
- **Roles and scopes.** Creating, changing, restarting and deleting a database need the owner and, for a token, the `deploy` scope (`delete` for deleting). Connecting and disconnecting need a developer of the app's project; `--environments production` limits the variable to one environment and `--not-secret` makes it a plain variable. Everyone else sees the databases connected to their own projects. The connection string is shown by `camp db get` only to the owner, a project admin of a connected project, or a token with `secrets:read`; for anyone else it is null.
- **Public access.** `camp db public main --on` is for the owner only: the database's port is published on the server at a random high port, and only TLS connections are accepted (`sslmode=require`; the certificate is self-signed, so a client that verifies it refuses it). The container restarts. It is off by default, a firewall in front is wise, and `--off` closes it. Redis is never public (exit 11, `never_public`). `camp db psql main` prints the `psql` command for a public Postgres, and says what to do for a private one.
- **Backups.** Postgres databases are dumped every day with the server's own database; Redis is kept on its own disk file (append-only, written every second) and is not dumped.
- **The dashboard** has a Storage page for the account (and a Storage tab in each project, listing the databases and buckets connected to it): the list, a database's connection details with copy buttons, its attachments, memory, restart, public access (owner), backups and restore (owner), and delete. Every change that costs something shows its dry run first.
- **MCP.** `list_databases`, `get_database`, `create_database`, `attach_database`, `detach_database`, `restart_database`, `delete_database`, `list_backups`, `run_backup` and `restore_database` do the same ([MCP.md](MCP.md)).

UNVERIFIED: not run on a real server by this guide's author. The server's own tests ran Postgres 18 and Valkey 9 in real containers: create, attach, restart, a memory change, an attached app reading and writing, public access with TLS. The `camp` commands above are checked only for being valid.

### 7.8 Buckets: S3-compatible storage

A bucket holds files for an app, through an S3 API that any S3 library speaks. One storage container (Garage, 256 MiB) serves every bucket of the server; the first bucket starts it, so the first one takes longer.

```sh
# on the CLI machine
camp buckets create uploads
camp buckets create media --public --max-size 512
camp buckets list
camp buckets attach uploads --app sample-app --project sample
camp buckets attach media --app sample-app --as MEDIA --project sample
camp buckets get uploads
camp buckets update uploads --max-size 1024 --dry-run
camp buckets update media --private --dry-run
camp buckets detach media --app sample-app --project sample
camp buckets rm media --force --yes
```

- **Create, then wait.** A bucket is `creating` for a few seconds, then `running` (`camp buckets list`). Names are lowercase letters, digits and dashes, unique in the account, at most 50 buckets an account; a bucket belongs to the account and can be connected to apps in several projects. A bucket is private unless `--public`; `--max-size` is in MiB and uploads past it are refused.
- **The variables.** `camp buckets attach` makes an access key for that app alone, with read and write on that bucket only, and the app gets, from its next deploy (deploy again): `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_FORCE_PATH_STYLE` and, for a public bucket, `S3_PUBLIC_URL`. The two key variables are secrets, all of them are for the running container only, never a build, and a variable of your own with the same name wins. An app attached to a second bucket needs another prefix: `--as MEDIA` gives `MEDIA_ENDPOINT`, `MEDIA_BUCKET` and so on. Only the default prefix `S3` also sets `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION` and `AWS_ENDPOINT_URL_S3` for libraries that read those, and only if the app has no `AWS_*` variable of its own. Previews of the app use the same bucket as production.
- **Path style.** The endpoint is `s3.<your domain>` on a domain install, or `s3.<ip with dashes>.sslip.io` on an IP install, with its own certificate, and the address of a file is `endpoint/bucket/key`. Use path-style addressing: set `forcePathStyle` (or `S3_FORCE_PATH_STYLE=true`, which the variable already says). Virtual-hosted style (`bucket.endpoint`) does not work. `S3_BUCKET` is the platform's name for the bucket (it starts with `nd-`), not the name you chose, and `S3_REGION` is `garage`. The endpoint is the public one, so an address your app signs works in a browser too.

```js
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
const s3 = new S3Client({
  endpoint: process.env.S3_ENDPOINT, region: process.env.S3_REGION, forcePathStyle: process.env.S3_FORCE_PATH_STYLE === "true",
  credentials: { accessKeyId: process.env.S3_ACCESS_KEY_ID, secretAccessKey: process.env.S3_SECRET_ACCESS_KEY },
});
await s3.send(new PutObjectCommand({ Bucket: process.env.S3_BUCKET, Key: "hello.txt", Body: "hi" }));
```

- **Public buckets.** `--public` (or `camp buckets update --public`) makes every object readable by anyone at `S3_PUBLIC_URL/<key>`. There is no listing, no per-folder setting and no way to make one object private: do not put anything private in it. `camp buckets update --private` closes it at once.
- **CORS.** The bucket's CORS rule allows the dashboard's own address and the production and preview addresses (and verified custom domains) of the apps attached to it, with GET, PUT, POST, DELETE and HEAD, so a page of the app can upload with a signed address. It is updated on every attach and detach. The dashboard's file browser needs it too.
- **Deleting.** `camp buckets rm` deletes the bucket and every object in it, with no way back. It is refused while apps are attached unless `--force`; they lose their keys at once. A dry run says how many objects and how much data would go.
- **Roles and scopes.** Creating, changing and deleting a bucket need a project admin (or the owner) and the `deploy` scope (`delete` for deleting); attaching and detaching need a developer. `camp buckets get` shows the access keys only to those who may read secrets.
- **Files.** The dashboard's Storage page lists a bucket one folder at a time, uploads (a browser sends the file straight to the storage with a signed address, so the page needs the CORS rule above), downloads and deletes. An agent lists with the `list_objects` tool; the CLI has no commands for single objects, so use an S3 library with the variables above. The daily backup mirrors every bucket's files (section 12.1), not only the databases.

UNVERIFIED: not run on a real server by this guide's author. The server's tests ran Garage in a real container: an attached app wrote and read an object through the public name, a signed address worked from outside, a public bucket's objects were readable and a private one's were not, and deleting emptied the bucket. The `camp` commands above are checked only for being valid.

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
camp deploy --json > /tmp/deploy.json 2> /tmp/deploy.err
echo "exit $?"
grep -v '"event":"log"' /tmp/deploy.json | tail -n 2
```

The deploy takes about 90 seconds to fail (25 seconds of build, 60 seconds waiting for the health check). The exit code is 7. The `failed` event, with the repeated `failure` cut down to what you need:

```json
{"event":"failed","data":{"deployment":{"id":"dep_012622v8f0rwtd9ge8tzeg7hcz","status":"failed","url":null,"steps":[{"name":"build","status":"succeeded"},{"name":"start_container","status":"succeeded"},{"name":"health_check","status":"failed"},{"name":"switch_traffic","status":"skipped"}]},"failure":{"step":"health_check","kind":"wrong_port","reason":"The app started, but nothing answered on port 3000. Its own output shows it listening on port 4000. Production is unaffected: dep_cyzgb2bmkvy0y22v002vb7010s is still serving traffic.","lastLines":["npm warn config production Use `--omit=dev` instead.","","> sample-app@1.0.0 start","> node server.js","","sample-app v2 listening on 0.0.0.0:4000"],"nextAction":"Set the right port and deploy again: `camp apps set sample-app --port 4000 && camp deploy --prod`.","command":"camp apps set sample-app --port 4000 && camp deploy --prod","servingDeploymentId":"dep_cyzgb2bmkvy0y22v002vb7010s"},"servingDeploymentId":"dep_cyzgb2bmkvy0y22v002vb7010s"}}
{"event":"end","data":{"reason":"failed","ok":false,"error":{"code":"operation_failed","message":"Deployment dep_012622v8f0rwtd9ge8tzeg7hcz failed at the \"health_check\" step: ..."}}}
```

(The ids and the `v2` in the last line are as captured: the capture broke v2 into the port edit before it bumped the version. Your last log line reads `v3`.)

How to read it:

| Field | Meaning |
|---|---|
| `failure.step` | which of the four steps failed: `build`, `start_container`, `health_check` or `switch_traffic` |
| `failure.kind` | a short name for the cause: `wrong_port`, `localhost_only`, `health_path_not_found`, `out_of_memory` (the running app), `build_out_of_memory` (the build), `build_timeout` (the build ran too long), `address_conflict`, `route_not_serving` and `certificate_not_issued` (the switch; section 9), `missing_module`, `lockfile_missing`, `compile_error`, `unrecognised`, and others. Branch on this, not on the reason text |
| `failure.reason` | the cause in plain words, and whether production is affected |
| `failure.lastLines` | the end of the log, with secrets masked |
| `failure.nextAction` | what to do, in a sentence |
| `failure.command` | one command that fixes it, or `null` if none does. It is a shell command that starts with `camp`; run it from the app's folder |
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
camp apps set sample-app --port 4000 --project sample --json
camp deploy --prod --json > /tmp/deploy.json 2> /tmp/deploy.err
echo "exit $?"
curl -fsS "$APP_URL/"
```

```text
exit 0
hello from sample-app v3
```

If a failure has `kind` `unrecognised`, or a `command` of `null`, there is no fix to run. Read `camp logs --deployment <deployment id> --tail 200` yourself. If you still cannot say why, stop and give the person the `reason` and the last lines.

A rollback goes back to the version that was live before the current one. Look first, then do it:

```sh
# on the CLI machine
camp rollback sample-app --project sample --dry-run --json
camp rollback sample-app --project sample --yes --json
curl -fsS "$APP_URL/"
```

```text
hello from sample-app v2
```

The rollback starts the old image again, with no build, and switches traffic when its health check passes. It took 1.3 seconds. It does not ask a question, because there is no terminal. It restores the settings the old version ran with; the app's saved settings (here the port, 4000) stay as they are, so the next deploy uses them. The rollback's answer says so in its `note` field (printed as "Note:" in text mode) and names each setting that differs; `note` is `null` when nothing differs. Read it, and if the old settings are the right ones, change them with `camp apps set` before you deploy again.

Confirm what is live:

```sh
# on the CLI machine
camp deployments list sample-app --project sample
```

```text
ID                              STATUS          KIND      AGE  BY                                    REF                             URL
dep_8vrqgzzjp34besvvny0ntfht18  live (serving)  rollback  3s   token tok_0q6bfv3vwcpayz2y7hgghv0jg5  upl_4bgk4yej3wv87peq75gt6sr85z  http://sample-app-sample-b9f7a281.172-21-0-3.sslip.io
dep_nhbwzzxcpc57j42kk46dhsqj3b  superseded      build     33s  token tok_0q6bfv3vwcpayz2y7hgghv0jg5  upl_2xfx654y5j7mh59rm74gxh6at1  -
dep_012622v8f0rwtd9ge8tzeg7hcz  failed          build     2m   token tok_0q6bfv3vwcpayz2y7hgghv0jg5  upl_fe9ksfmxcfszj1n9sccwpc57kz  -
dep_cyzgb2bmkvy0y22v002vb7010s  superseded      build     2m   token tok_0q6bfv3vwcpayz2y7hgghv0jg5  upl_4bgk4yej3wv87peq75gt6sr85z  -
dep_88kj8v625q3sg3msyzahbm7qj4  superseded      build     4m   token tok_0q6bfv3vwcpayz2y7hgghv0jg5  upl_6h31cvgwpqhe5br1qhzx95mtte  -
```

The one with `live (serving)` is what visitors get. Its `REF` is the same as the v2 deployment, which proves it is the old code. Other `camp` commands you may need: `camp logs sample-app --project sample --tail 50` (what the running app printed), `camp deployments get <id>` (steps, timings and the failure of one deployment), `camp apps get sample-app --project sample`.

## 9. Known failures and their fixes

Run the command, read the exit code, find the row. Where a row says "stop", change nothing more and tell the person what you saw.

### Installer exit codes

| Code | Name in `error.code` | What it means | What to do |
|---|---|---|---|
| 0 | | success, or a dry run where every check passed | go on |
| 1 | | unexpected failure | read the last 40 lines of the log. If they name a network problem (could not resolve, timed out, connection reset), run the same command once more. Otherwise stop |
| 2 | `usage`, `existing_data` | bad flag, a `--public-url` that has a port, is an IPv6 address, or is `http://` with a domain, a `--server-ip` or `--acme-email` that is malformed or given for an IP-mode install, or the flags conflict with an existing install | read `error.message`. Unknown option: remove it. Data directory differs: run without `--data-dir`. A bad `--public-url`: pass `https://<IPv4>`, `http://<IPv4>` or `https://<domain>` (section 3). "already installed with ... not ..." for `CAMP_INSTALL_ADMIN_NET`, a port or the name: run without that variable (the installer keeps the saved one). `existing_data` means a database volume exists but `/opt/nomad/.env` does not: stop and ask the person. Do not run the `down -v` command in its hint: it deletes the database |
| 10 | `not_root` | not running as root | add `sudo` |
| 11 | `unsupported_os` | not Ubuntu 22.04, 24.04 or Debian 12 | stop: tell the person which system the server runs |
| 12 | `unsupported_arch` | not x86-64 or arm64 | stop |
| 13 | `too_little_memory`, `memory_unknown` | under 4 GB | stop: tell the person, as in section 1.5 |
| 14 | `too_little_disk`, `disk_unknown` | not enough free space | stop: tell the person which path and how many MB |
| 15 | `ports_in_use` | something else listens on 80 or 443 | find it: `sudo ss -ltnp 'sport = :80'`. If it is another web server (nginx, Apache), stop and ask the person: do not stop it yourself |
| 16 | `docker_install`, `docker_not_running` | Docker could not be installed or will not start | apt busy even after the installer's 10-minute wait: see section 1.2, then run again. Network: check `curl -fsS -o /dev/null -w '%{http_code}\n' "https://download.docker.com/linux/$(. /etc/os-release; echo "$ID")/gpg"` prints `200` (the path says `ubuntu` or `debian`, whichever this server is). Daemon down: `sudo systemctl status docker`. Then run again: it is safe to repeat |
| 17 | `docker_too_old`, `compose_missing` | Docker older than 24, or no compose plugin | `docker version --format '{{.Server.Version}}'`. If Docker came from the distribution (`docker.io`) and `docker ps -a` lists no containers, ask the person, then `sudo apt-get remove -y docker.io` and run the installer again, which installs Docker from Docker's repository. If containers exist, stop. A Docker from snap is refused with its own code (27) |
| 18 | `no_image` | no server image to use | add `--build-from "$CHECKOUT"` |
| 19 | `no_address` | cannot work out the server's address (for a domain: its public IPv4 address, when the one on its default route is private, as behind NAT) | pass `--public-url`, and for a domain `--server-ip` (section 3) |
| 20 | `files_missing`, `files_checksum` | `compose.yml`, `camp-admin` or the Dockerfile not found, or a downloaded install file (or the release's `image-digest`) does not match the release's `SHA256SUMS` | run `install.sh` from the checkout, and check section 1.4. A checksum failure changed nothing: run again, and if it repeats do not use the files |
| 21 | `image_build`, `image_pull`, `image_missing` | the server image could not be built or pulled | read the build output in the log. Out of disk: `df -h /var/lib/docker`; the server clears unused image layers when it starts, so `sudo docker restart nomad-server` reclaims some space (not run). Then run again |
| 22 | `start` | a container did not start | read the output in the log. A port conflict names the port. A clash with the private admin network `10.255.77.0/29` names that range: pick a free one and pass it on this and every later run, see below |
| 23 | `not_ready` | the server was not healthy in 180 seconds | `sudo docker logs nomad-server --tail 50`. A bad setting or an unreachable database is the usual cause. Fix it and run again |
| 24 | `builder` | the automatic builder image could not be prepared | it downloads from Docker Hub, ghcr.io and GitHub: check the server can reach them, then run again |
| 25 | `admin` | `camp-admin` could not be installed or gave no setup link | run `sudo camp-admin status` by hand and read why |
| 26 | `install_running` | another run of the installer is already going (only one real run at a time) | do not start another. Poll `$RUN_DIR/exit` as in section 2 and wait for the first. If you are sure nothing runs (`pgrep -f install.sh` finds nothing), remove the lock folder the message names, and run again |
| 27 | `docker_snap` | Docker on this server comes from snap (`snap list docker` lists it). Its confinement cannot read `/opt` or bind `/var/lib`, so an install would fail in confusing ways | stop and ask the person. If no containers on the server matter, they can remove it (`sudo snap remove docker`); then run the installer again, which installs Docker from Docker's repository. UNVERIFIED on a real server: the snap check was run against a stand-in `docker` program under `/snap/bin`, not against a snap install |
| 28 | `postgres_major` | this update would change Postgres to another major version, which cannot open the data the old one wrote | stop: nothing was changed. Tell the person. Do not remove the volume or edit the compose file |
| 29 | `backup` | the database could not be saved before the server was replaced | nothing was changed and the old server still runs. Check free space (`df -h /var/lib/nomad`) and `sudo docker logs nomad-postgres`, then run again |
| 30 | `platform_pull` | the Postgres or Caddy image could not be pulled: a registry or network problem, not a container problem | check the server can reach Docker Hub (`curl -sS -o /dev/null -w '%{http_code}\n' https://registry-1.docker.io/v2/` prints `401`, which means reachable), then run again: it is safe to repeat |
| 31 | `dns` | domain mode: the domain does not resolve to this server's IPv4 address. Nothing was changed | read `error.message`: it says which of the two names is missing or wrong (`<domain>`, and `nd-dns-check.<domain>` for the wildcard `*.<domain>`) and what each resolves to. Do not install. Ask the person to create or fix the two A records at their DNS provider, DNS only (not proxied), pointing at the `--server-ip` address (section 3.2), wait until `getent ahostsv4 <name>` on the server shows the address, and run the dry run again |
| 32 | `certificate` | domain mode: the server is running, but no certificate for the domain was issued within 120 seconds | section 9, "Certificates". Nothing else is wrong with the install, and running it again is safe: it only retries the certificate |
| 33 | `downgrade` | an upgrade (`--version`) to a version older than the running one. Nothing was changed | stop and tell the person: a newer version's database changes cannot be undone by an older server. Do not add `--force` yourself (section 13.2) |
| 34 | `upgrade_rolled_back` | an upgrade: the new server did not become healthy, or a Postgres or Caddy it recreated did not, or the upgrade was interrupted after it had begun replacing things, so the old `compose.yml` and containers were put back, the database was put back from the backup taken just before the switch and the old server runs again. The apps kept answering | read `upgrade.serverLog` in the JSON (the new server's last log lines) and tell the person. Check with `camp server doctor` that the old version is back. Do not run the same upgrade again until the cause is fixed (section 13.3) |
| 35 | `upgrade_rollback_failed` | an upgrade: the new server (or a recreated Postgres or Caddy) did not start and putting the old one back failed too. The apps still run | stop. Read `error.message` and `error.hint`: they name the backup file and the commands to finish by hand. Tell the person before running any of them (section 13.3) |

### CLI exit codes

| Code | Meaning | What to do |
|---|---|---|
| 0 | success | go on |
| 1 | unexpected error, including a server this CLI does not understand | run `camp version --json` and compare the versions; stop if they differ |
| 2 | usage error: unknown command, missing argument or bad flag. Also: more than one project and none named | read the message; add `--project sample` |
| 3 | not signed in, or the token is not accepted | run `camp whoami --json`; make a new token (section 6.2) and sign in again |
| 4 | refused: the token lacks a scope or your role does not allow it | the error names the scope or says what is needed. Do not retry. Ask the person |
| 5 | not found | check the project and app names with `camp projects list` and `camp apps list --project sample` |
| 6 | validation: the request is not valid, or the folder is too big or empty | read the message and hint, fix the input |
| 7 | the operation failed (a build, deploy or rollback). A failed, a cancelled and a replaced (superseded) deploy all exit 7: the last event of `--json` (`failed`, `cancelled`, `superseded`) says which | section 8 |
| 8 | the server could not be reached | check `$CAMP_SERVER`, then `curl -fsS "$CAMP_SERVER/v1/health"`; then section 4 |
| 9 | rate limited | wait 60 seconds, then try again |
| 10 | timed out: a request got no answer in time, or `camp deploy` stopped waiting. The outcome is not known and the work is not cancelled | look at the state before doing it again: `camp deployments list sample-app --project sample`, then `camp deployments get <id>` |
| 11 | conflict: the request clashes with the current state (already live, a newer deployment won, nothing running to read logs from) | read the message and hint, look at the state (`camp deployments list`), then decide. Repeating the same command will not help |
| 130 | interrupted | nothing was cancelled |

### Error reasons from variables, previews, domains and GitHub

No new exit code came with these. An error has a `code` (read from `--json`'s `error.code`) and, for most, a `detail.reason`, and the exit code follows the code: `conflict` is 11, `not_found` 5, `validation_failed` 6, and so on, as in the table above. These are the reasons and codes to know:

| Error: `code` and `detail.reason` | Exit | What it means | What to do |
|---|---|---|---|
| `github_needs_https` | 6 | connecting GitHub, but the server's address is not HTTPS (GitHub sends events only to HTTPS) | stop: the server needs HTTPS (section 3), and the owner connects. Tell the person |
| `github_error` | 7 | GitHub did not accept the request or could not be reached | wait a moment and run it again once; then check the server can reach GitHub and that the app is still installed |
| `conflict`, `github_access_removed` | 11 | the GitHub App was uninstalled from the account that owns the repository | the person installs it again (section 7.4). Do not retry |
| `conflict`, `github_access_lost` | 11 | GitHub no longer lets the server read that repository | same; the person checks the app's access to it |
| `conflict`, `github_connected` | 11 | GitHub is already connected on this server | nothing to do; `camp github status` |
| `conflict`, `not_github_source` | 11 | `apps sync` on an app made from an uploaded folder | deploy the folder with `camp deploy` |
| `conflict`, `already_live` | 11 | `apps sync`: that commit is already live | `--force` to deploy it again, otherwise nothing to do |
| `not_found`, `github_not_connected` | 5 | this server has no GitHub connection | the owner connects it (section 7.4) |
| `not_found`, `repository_not_visible`, `repository_gone`, `branch_not_found` | 5 | `apps import` or `sync`: the connection cannot see the repository, it no longer exists under that name, or it has no such branch | `camp github repos` shows what is visible; check the name and `--branch` |
| `validation_failed`, `bad_state` | 6 | the GitHub connect step's state is wrong, used already or older than 10 minutes | the owner starts again at `/github/connect` |
| `conflict`, `too_many_previews` | 11 | the app already has 20 previews | `camp previews list`, remove one with `camp previews rm <branch>` |
| `conflict`, `not_a_preview` | 11 | tried to remove production as if it were a preview | production goes only when the app is deleted |
| `rollback_target_unusable`, `preview` | 7 | a rollback of a preview's deployment | deploy the branch again |
| `conflict`, `domain_taken` | 11 | the name is already on another app of this server | stop: it is the person's to settle, which app should have it |
| `conflict`, `domain_exists` | 11 | the name is already on this app | `camp domains list` |
| `validation_failed` on `domains add` | 6 | a wildcard, an IP address, the server's own name or an `sslip.io` name | give a name the person owns |
| `forbidden` on a secret | 4 | a developer replacing or deleting a secret, or a viewer listing variables | ask a project admin or the owner |
| `missing_scope` for `domains` or `secrets:read` | 4 | the token lacks the scope | section 9, "I need an elevated scope" |
| exit 2 on `env set` | 2 | a value on the command line, or empty input | pass it on standard input or with `--from-file` (section 7.1) |

A deployment from GitHub that fails before it builds ends with a `failure.kind`: `source_unavailable` (GitHub did not give the code: the repository or branch is gone, access was removed, or GitHub could not be reached) or `source_too_large` (the code is bigger than the server's upload limit). Both have rows in the table below.

### Real-server failures

| What you see | Cause | What to do |
|---|---|---|
| Health passes on the server, but not from another machine | The provider's cloud firewall is closed (it is outside the server). `ufw` is not the cause: Docker's published ports bypass it (section 1.3) | ask the person to allow inbound TCP 80 and 443 in the provider's console. Do not touch `ufw` or `iptables` |
| Installer exit 15, `ss` shows nginx or apache | Port in use by another web server | stop; ask the person. This installer needs the machine's ports 80 and 443 for itself |
| Installer exit 17 | Docker from a distribution package is too old | see the row above |
| `publicUrl` is a private address, or stderr says `the address found ... is a private one` | The server is behind NAT, which most clouds are | get the public address from the person and pass `--public-url https://<it>` |
| Installer exit 22 and the output names `10.255.77.0/29` | The private admin network clashes with another Docker network or route | choose a free `/29` prefix, three bytes, for example `10.254.99`, and run `sudo env CAMP_INSTALL_ADMIN_NET=10.254.99 sh "$CHECKOUT/install/install.sh" ...` with the other flags as before. The failed first attempt did not start anything, so the new range simply replaces the saved one (the run says so: this was run for real, against a range that another Docker network held). Once the server has started, the installer keeps the range in `/opt/nomad/.env`: a later run without the variable keeps it, and a later run with a different one is refused with exit 2 (to change it on purpose: stop the containers with `docker compose -p nomad --env-file /opt/nomad/.env down`, which keeps the data, edit `CAMP_ADMIN_NET` in that file, and run the installer again). Check what is in use first: `docker network ls` and `ip -4 route` |
| Installer run a second time | Not a failure | it is safe. It keeps the database password and key, restarts only what changed, and prints a new setup link only if setup is not complete. When setup is complete it says so (`setupComplete` is `true`, `setupUrl` is `null`) and its last lines name the next step: `camp-admin token create --name <name>`. Real output with nothing to change: `"changed":[]`. A new link replaces the old one |
| The person lost the setup link | | `sudo camp-admin setup-link --json`, and give them the new `url`. The old one stops working |
| The person finished setup but you did not see it | | `sudo camp-admin status --json`: `setupComplete` is `true` |
| You lost your token | The secret is shown once and cannot be read again | make a new one with the capturing command in section 6.2 (never `camp-admin token create` bare: it prints the secret). The old token still works until it is revoked. If you still have it, `camp logout` revokes it on the server (and forgets it here); if you do not, only the owner can revoke it in a browser, or a token that holds `tokens:manage` can (`camp tokens revoke <id>`); an ordinary token can only end itself. Tell the person its name and id |
| `camp` prints `not_signed_in`, `token_invalid` | The token was revoked, or the login file is gone | make a new token |
| `camp` sits at "Using project ..." with several projects | Two projects exist | pass `--project <slug>` |
| `failure.kind` is `address_unavailable` | The server's record has neither an IP address nor a domain it can build an app address from (an install made before domain mode, with a name in its address) | run the installer again with the `--public-url` the server is meant to have (section 3), then deploy again |
| `failure.kind` is `certificate_not_issued` (domain mode) | The new version is healthy, but Let's Encrypt did not issue a certificate for the app's new address within 120 seconds. Nothing was switched in and nothing is served at that address | section 9, "Certificates". Do not retry in a loop: each failed try counts against Let's Encrypt's limit of 5 failed validations per name per hour |
| `failure.kind` is `source_unavailable` (a deploy from GitHub) | The code never arrived and nothing was built: the repository was deleted, renamed or moved, the GitHub App lost access, the archive was unsafe, or GitHub could not be reached. The `reason` says which | read `failure.reason` and `failure.nextAction`. If `failure.command` is set (`camp apps sync --app <app> --force`), run it once for a GitHub that could not be reached, or after the person has restored the app's access. A deleted or renamed repository is the person's to settle |
| `failure.kind` is `source_too_large` (a deploy from GitHub) | The repository's code is larger than the server accepts for one deployment | leave large files (build output, downloads, media) out of the repository, or ask the server's owner to raise the upload limit (`CAMP_MAX_UPLOAD_BYTES`), then `camp apps sync`. `failure.command` is null |
| `failure.kind` is `build_out_of_memory`, or the build log ends with a killed process | The build went over its own memory limit. A build has its own limit, 2,048 MB unless the app sets another, and the app's `--memory` does not change it | run `failure.command`: it raises the build limit and deploys again (`camp apps set <app> --build-memory 4096 && camp deploy --prod`). The server needs that memory free while it builds: on a 4 GB server a 4,096 MB build leaves nothing for running apps, so ask the person before going past 2,048 MB |
| `failure.kind` is `build_timeout` | The build ran past its time limit (30 minutes unless the app sets another) and the server stopped it. Usually the build is short of memory and is thrashing instead of failing, or it is waiting for input or the network | read the end of the log with `failure.command` (`camp logs <app> --deployment <id>`). If it stops in the middle of a compile or bundle step, raise the build memory limit as in the row above. If it stops at an install or download, or at a prompt, fix that in the build. If the build is only slow, allow more time with `camp apps set <app> --build-timeout 60` and deploy again |
| `failure.kind` is `out_of_memory` | The running app was killed for using more than its memory limit (`camp apps set <app> --memory <mb>`, default 512) | run `failure.command`. This is not the build: a build has its own limit |
| `failure.kind` is `address_conflict` | The address this app would get is already served by a different app on this server. Nothing was changed: the other app keeps its traffic | stop and tell the person both apps' names. The fix is to rename this app or its project (the address is built from both), which is theirs to decide |
| `failure.kind` is `route_not_serving` | The new version passed its health check, but a request sent through the proxy (Caddy) did not reach it. The route was put back and the old version still serves | check that Caddy runs and is on the app's project network: `sudo docker network inspect nomad-prj-<project id> --format '{{range .Containers}}{{.Name}} {{end}}'` lists `nomad-caddy` and the app's containers (the server joins them too; both are put back within a minute if missing, or restart the server). Then run `failure.command` once. If it fails the same way again, stop and tell the person |
| `camp logs --deployment <id>` exits 5 with `log_removed` | The server keeps the logs of recent deployments only; retention removed this old one's log to save disk | nothing to fix. The deployment, its status and its failure are still there: `camp deployments get <id>` |
| The server itself runs out of memory while building, even within the limits above | A 4 GB server has little room for a very large build | ask the person before changing the server. If they agree, add swap. UNVERIFIED: `sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile` |
| `camp` stack trace with `EPIPE` | You piped `camp --help` into `head` | harmless; write to a file instead |
| Setup page shows "Not secure" | An IP-mode install that is on plain http: the result says `"tls":"http-fallback"` (Let's Encrypt did not give the address a certificate: check that ports 80 and 443 reach the server from the internet, read Caddy's log as in section 9 "Certificates", then run the installer again) or `"tls":"none"` (`--public-url http://<IPv4>` was given) | for `http-fallback`, fix the cause and run the installer again; otherwise expected (HTTPS needs `--public-url https://<IPv4>` or a domain, section 3). Tell the person (section 5). In domain mode it means the certificate is not a public one (`CAMP_TLS_ISSUER` is `internal` or `acme-staging`) |
| An app address does not resolve | IP mode: your machine cannot resolve `sslip.io`. Domain mode: the wildcard record `*.<domain>` is missing, or not visible from your machine yet | IP mode: use `--resolve` (section 7) or another machine. Domain mode: `getent ahostsv4 <the app's name>` must print the server's address; if it does not, the person fixes the wildcard record |
| Domain mode: `curl` to an app says the certificate is not trusted or the connection is reset at the handshake | The certificate for that name does not exist yet, or the server uses a test authority | `failure.kind` of the app's last deploy tells; `CAMP_TLS_ISSUER` in `/opt/nomad/.env` tells which authority (read the line, never print the file) |
| `camp deploy` exit 6, folder too big or empty | Over 50,000 files, 256 MB per file or 2 GB | deploy a smaller folder. `camp` leaves out `.git`, `node_modules` and files that may hold secrets (`.env`, private keys, `.npmrc` with a login) already; the deploy says which |

#### Updating

To move to a newer version, put the newer source in the checkout (section 1.4) and run the installer again with the same flags (section 2). It keeps the database password and the key. A server installed by IP address before IP mode had HTTPS moves to HTTPS on this run (section 3.1). When the new server image differs from the running one, the installer first saves the database to `<data dir>/backups/nomad-<date>-<time>.dump` (`/var/lib/nomad/backups` on a normal server; a folder only root can read, files mode 600; the newest 5 are kept), says `Updating the server: <old image> -> <new image>`, and only then replaces the server, whose start runs database migrations forward with no way back. A run with nothing to change dumps nothing. If the dump fails it stops with exit 29 and the old server is still running. If the new version would change Postgres to another major version, which cannot read the old data, it stops before changing anything, with exit 28: do not work around that, tell the person. A dump holds every value in the database: never print it, and move it off the server only to where the person says. This guide does not script a restore. To move to a named version with a rollback built in, use `camp-admin upgrade` (section 13) instead of running the installer again.

#### Certificates

For installer exit 32, `failure.kind` `certificate_not_issued`, and an IP-mode install that fell back to http (`"tls":"http-fallback"`, whose first two steps are the same minus DNS: sslip.io's names resolve by themselves). Check these in order, and stop at the first that is wrong; the first two are the person's to fix.

1. DNS. From the server, `getent ahostsv4 <the name>` must print the server's address, for the dashboard's name and for the app's name (the message and `failure.reason` name it). A missing wildcard record is the usual cause for an app. A proxied ("orange cloud") record is the other: it resolves, but to the provider's address, not the server's.
2. The firewalls. Ports 80 and 443 must reach the server from the internet: the cloud provider's firewall (outside the server, and the one you cannot see from it), then nothing else (`ufw` does not apply to Docker's published ports, section 1.3).
3. Caddy's own account of it, which names a rate limit when that is the cause:

```sh
# on the server
sudo docker logs nomad-caddy 2>&1 | grep -i -E "obtain|acme|error|rate" | tail -n 20
```

A line naming `rateLimited` means Let's Encrypt's limits (section 3.2): wait for the window (an hour for failed validations, up to 7 days for the per-domain total) and tell the person; do not retry in a loop. When DNS and the ports are fixed, run the installer again (exit 32) or `failure.command` (a deploy): both ask again. UNVERIFIED: the text of Caddy's log lines was not seen against a real authority; the `grep` words are the ones its issuance logs use.

#### I need an elevated scope

Deleting an app, domains, reading secrets and managing tokens (`tokens:manage`) need scopes a token from `camp-admin` cannot have. If a task needs one, ask the person. UNVERIFIED: the route is `camp login "$CAMP_SERVER" --json` (no token), which prints a link and a short code in its first output line. Give those to the person, who opens the link signed in as the owner, chooses the scopes and approves. It waits 10 minutes, then exits 3. Do not ask for a password.

#### The encryption key

The server keeps an encryption key in the file named by `keyFile` in the install result. On a normal server it is `/var/lib/nomad/secrets/secret.key`, in a directory only root can read. It is created the first time the server starts, never again, and the installer never overwrites it. If the file is lost, every secret the server has stored is lost with it, and nobody can recover them. A copy on the same server does not count: it has to leave the server. See section 11.

## 10. What you must not do

- Do not change the server's firewall rules (`ufw`, `iptables`, `nft`). Do not enable or reset one. The cloud firewall is the person's to change.
- Do not expose Postgres or Caddy's admin port. Neither is published today; do not publish them. Do not edit `compose.yml` or `/opt/nomad/.env`.
- Do not put a proxy or CDN in front of a domain install's two records (a proxied, "orange cloud" record): the certificates cannot be issued. Do not delete the volume `nomad_caddy_data` (it holds the certificates and the account, and a new set counts against Let's Encrypt's weekly limits), and do not use `CAMP_TLS_ISSUER=internal` on a server people use.
- Do not set the proxy trust setting (`CAMP_TRUST_PROXY`) to `true`. It would let any visitor forge the address that sign-in limits and the audit log record. The installer sets it to Caddy's one address.
- Do not open the setup link, choose the owner's password, or ask the person for it.
- Do not print secrets: the setup link (except once to the person), the token, the contents of the key file, or `/opt/nomad/.env`. Do not put them in logs, files you leave behind, command lines or the chat. Do not run `echo "$CAMP_TOKEN"`.
- Do not delete Docker volumes, containers, networks or the key file to "fix" an install. `docker compose down -v` deletes the database.
- Do not run the installer with a different `CAMP_INSTALL_NAME`, `CAMP_INSTALL_DIR` or `--data-dir` on a server that already has an install. Those are for testing. The installer refuses a different `CAMP_INSTALL_NAME`, port or `CAMP_INSTALL_ADMIN_NET` there with exit 2, and a different `CAMP_INSTALL_DIR` would start a second install beside the first.
- Do not run the installer a second time while the first is still running (it refuses, exit 26). Do not remove its lock folder while it runs.
- Do not use `--token` on the command line.
- Do not put a variable's value on a command line, print it, or paste it into a file you leave behind: standard input or `--from-file` only (section 7.1). Do not try to read a secret back; if you cannot, ask the person.
- Do not turn on `--fork-previews` or connect GitHub for the person: the first lets strangers run code with the preview variables, and the second is the owner's, in a browser (section 7.4). Do not ask for a GitHub password or a GitHub token.
- Do not create a DNS record, add a custom domain the person did not name, or point a name at the server without being asked (section 7.3).
- Do not create more tokens than you need. Each one stays valid until the owner revokes it.

### Security notes: what this version does not protect against

The plain-HTTP warning applies to IP mode only, and in IP mode only when the install is on plain http (`"tls"` is `http-fallback` or `none`): then the dashboard, the owner's password, tokens and every request to an app cross the network unencrypted, and anyone on the path can read or change them. In IP mode with HTTPS (`"tls":"acme-ip"`) the dashboard is HTTPS with a certificate for the server's address, so the owner's password and the session travel over TLS and the session cookie is `Secure`; an app's own address is HTTPS once its certificate is in, and plain http also answers on it until then and after (no redirect), so a client that is given the `http://` form sends its requests unencrypted. In domain mode the dashboard and the apps are HTTPS with certificates a browser trusts (Let's Encrypt), the session cookie is `Secure`, and the dashboard sends `Strict-Transport-Security` for 30 days. What domain mode adds to what is exposed: ports 80 and 443 answer for the domain's names, so the DNS records make the server's address public knowledge, and every app address ever given a certificate is listed in public certificate transparency logs (a name cannot be kept secret). The app containers still run unencrypted behind Caddy on the server's private Docker network.

An accepted risk, decided for this first version: the apps you deploy run on the same server and the same Docker network as the platform, and, the metadata address apart, nothing stops them from looking around.

- An app cannot reach the cloud provider's metadata address (`169.254.169.254` on most clouds; on a droplet it serves the server's user-data, which is where first-boot scripts and keys sometimes are). The installer drops what the apps network sends to `169.254.0.0/16`, DNS excepted, with two `iptables` rules in `/opt/nomad/builder-firewall.sh` (`docs/builder-confinement.md`), and an upgrade adds them to a server installed before they existed. An install run with `CAMP_INSTALL_BUILDER_HOST_RULES=skip` has no such rule. Even so, do not put secrets in the server's user-data or cloud-init.
- An app can reach the server's own listening ports through the Docker gateway address, and the platform server's API port by name. The API still needs a session or a token. Postgres and Caddy's admin port are not reachable from an app (checked by the repository's install test).
- The accepted reason: in this version everyone who can deploy is trusted (the owner, and the tokens the owner made), so an app is code you chose to run. No firewall rule keeps an app from the host's ports or from the other apps, because it is more machinery than this version should carry. Do not deploy code from someone the person does not trust. A hosted version would need this closed first.
- The server expects Docker to itself: when it starts it removes unused image layers on this Docker, which would also touch layers other software on the same Docker keeps. Do not install it on a Docker that other software shares.
- If the person decides it must share Docker anyway, run the installer with `CAMP_PRUNE_IMAGE_LAYERS=false` in its environment (`sudo env CAMP_PRUNE_IMAGE_LAYERS=false sh "$CHECKOUT/install/install.sh" ...`): the server then clears no layers at start, and later runs keep that setting unless they give the variable again.
- Variables and builds. An app's variables, secrets included, are given to its build and to its container, so a secret is visible to the code that builds and runs (section 7.1): it is encrypted at rest and hidden from people and tokens that may not read secrets, but not from the app. A preview's variables are visible to the code of every preview. That is why a pull request from a fork gets no preview unless a project admin turns `--fork-previews on` for that app: a fork's author could read the preview variables by changing the build. With it on, anyone who can open a pull request on the repository can run code with them.
- Builds. Anyone who can deploy to this server can run code on it while it builds. The automatic builder runs in a container with no privilege, Docker socket or host files, with memory, CPU, time and process limits, Docker's default seccomp profile plus a short list of extra calls (not "unconfined"), and Docker's default AppArmor profile with `mount` and `pivot_root` allowed. It has its own network (`nomad-build`), so it cannot reach the database, the server's API or Caddy's admin address, and the firewall rules the installer adds stop it reaching the cloud provider's metadata address, any private address (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, so not other machines on a provider's private network) outside its own network, and the ports the host itself listens on; it can still reach the internet (package registries). Builds that use a Dockerfile run inside the Docker daemon: they have memory, CPU and time limits, but no process limit and no separation from the host's network. What stays relaxed, and why, is in `docs/builder-confinement.md`. Phase 1 accepts the rest because everyone who can deploy is trusted. Revisit before the server is offered to people you do not trust.

## 11. Leaving it tidy

Tell the person all of this, in plain words:

1. The dashboard address (`publicUrl`) and the sample app's address (`$APP_URL`). In IP mode say whether the dashboard is https (`"tls":"acme-ip"`) or plain http (`"http-fallback"` or `"none"`; HTTPS then needs the fix in section 9 or a domain: section 3.2), and that an app's address is `http://` until its own certificate is in. In domain mode say that each new app's first deploy waits for a certificate, and that Let's Encrypt limits how many certificates a domain can get in a week (section 3.2).
2. That **the server needs a backup off this server**, and what a usable backup is. The key alone is not enough. A usable backup has four things, and the command below makes all four in one private folder: the database (a `pg_dump` of the Docker volume `nomad_pgdata`), the secrets folder (it holds the encryption key `keyFile`; without the key every stored secret is lost), the data folder (uploads and logs), and the env file `/opt/nomad/.env` (it holds the database password; without it the database volume cannot be opened). Make the backup, then tell the person where it is and that it must be copied off this server. Do not copy it anywhere without being told where. It holds every secret: never print it.
3. Your token: its name (`install-agent`), its id, its scopes (`deploy`, `logs:read`, `rollback`), that it covers all projects, and that it never expires. Say that only the owner can revoke it.
4. What you deployed: the project `sample`, the app `sample-app`, which version is live (v2, after the rollback), and the folder `$HOME/sample-app` with `.camp/link.json` in it.
5. What did not work or was not checked.

The backup, one command. It makes a folder `/var/backups/nomad-<date>-<time>` that only root can read (mode 700) with `database.dump`, `env`, and `data-and-secrets.tar.gz` (the whole `/var/lib/nomad` folder, which holds the data folder and the secrets folder), and prints the folder's name. If the installer was given another `--data-dir`, use that folder in place of `/var/lib/nomad`. This was run for real against a Postgres container, and the dump was restored into a scratch database:

```sh
# on the server
sudo sh -c 'umask 077; B="/var/backups/nomad-$(date +%Y%m%d-%H%M%S)"; mkdir -p "$B" && docker exec nomad-postgres pg_dump -U nomad -d nomad -Fc > "$B/database.dump" && cp -p /opt/nomad/.env "$B/env" && tar -czf "$B/data-and-secrets.tar.gz" -C /var/lib/nomad . && echo "backup in $B"'
```

```text
backup in /var/backups/nomad-20261203-101500
```

The installer also dumps the database by itself before it replaces the server with a different version (section 9, "Updating"). That folder is a whole-machine copy for the same server. The daily backups, the key file and bringing a server back on a new machine are in section 12: read it before you tell the person the backup is done. Do not load a dump into a running install by hand.

There is no uninstall command, and this guide does not add one. A person who wants to remove everything should know what exists, so they can remove it on purpose. These read-only commands list it:

```sh
# on the server
docker ps -a --filter name=nomad --filter name=nd-
docker network ls --filter name=nomad
docker volume ls --filter name=nomad
docker images --filter reference='nomad*' --filter reference='nomad/*'
ls -la /opt/nomad /var/lib/nomad
ls -l /usr/local/bin/camp-admin
```

On a server installed as in this guide the objects are:

- Containers: `nomad-server`, `nomad-postgres`, `nomad-caddy`, one `nd-builder-<hash>` builder container, and one `nd-dep_<id>` container per running app version.
- Networks: `nomad-apps`, `nomad-prj-<project id>` (one per project that has deployed, for its apps; a /24 from `CAMP_PROJECT_NETWORK_POOL`, default `10.201.0.0/16`), `nomad-build` (the builder's, bridge interface `bb-nomad-build`), `nomad_db`, `nomad_admin`.
- Volumes: `nomad_pgdata` (the database), `nomad_caddy_data`, `nomad_caddy_config`, and one `nomad-buildcache-<app id>` per app.
- Images: `nomad-server:local`, `nomad-builder:*`, `moby/buildkit:*`, `postgres:17.6-alpine`, `caddy:2.11.2-alpine`, and `nomad/<app id>:<deployment id>` for each kept app version.
- Files: `/opt/nomad` (compose file, `.env`, which holds the database password, `builder-firewall.sh`, a copy of the installer and `updater.sh`), `/etc/systemd/system/nomad-builder-firewall.service`, `/etc/systemd/system/nomad-updater.path` and `nomad-updater.service` (section 13.4), `/etc/apparmor.d/nomad-builder` (where AppArmor is active), `/var/lib/nomad` (uploads, logs and the key), `/usr/local/bin/camp-admin`.
- If the installer installed Docker: the packages `docker-ce`, `docker-ce-cli`, `containerd.io`, `docker-buildx-plugin` and `docker-compose-plugin`, `/etc/apt/sources.list.d/docker.list` and `/etc/apt/keyrings/docker.asc`.
- The source copy you made at `/usr/local/src/nomad-deploy`, and, under your home folder, the copy the command line runs from (`$HOME/nomad-deploy`), Node (`$HOME/.local/opt/node-v24.23.0-linux-*`), the `camp` wrapper (`$HOME/.local/bin/camp`), pnpm's download cache, and the saved login (`$HOME/.config/nd`, which holds the token's secret: remove it with `camp logout`, which also revokes the token on the server (it says plainly when it could not reach the server and the token was NOT revoked), or delete the folder).

Removing the volumes or the key file is permanent.

## 12. Back up and restore

The server backs itself up every day. What it cannot do for you is keep the one file that makes a backup readable, and keep a copy where a dead server cannot take it down. This section is those two things, restoring one database, and bringing a whole server back on a new machine. Everything here needs the owner (`camp-admin` on the server, and a token with the owner's rights for `camp backups`).

### 12.1 What is backed up, where, and for how long

| What | Where it is kept on the server (`/var/lib/nomad/data/backups/` on the host) | How long |
|---|---|---|
| the platform's own database (projects, apps, variables, domains, tokens, the audit log) | `platform/<id>.dump` and `<id>.json` | 7 daily and 4 weekly, per target |
| each Postgres database | `service/<id>.dump` and `<id>.json` | the same |
| the object storage (every bucket's files) | `buckets/`: one folder, updated in place | one copy: the latest state |
| the uploaded source of each app that is live from a folder | `sources/`: one folder, updated in place, up to 1 GiB in all | one copy: the live version's |
| the install key file | **nowhere** | see 12.2 |

The daily run is at 03:00 server time (`camp backups settings --daily-at`). Not backed up: Redis and Valkey data (a cache or a queue, rebuilt by the app), build caches and images (rebuilt), the logs of apps, and apps' own files that are not in a bucket or a database. An app deployed from GitHub has no uploaded source in the backup: a restore fetches its commit again.

Because the storage and the sources are one copy each, an object deleted by mistake is gone from the backup after the next daily run. The database dumps keep history; the storage does not. A source larger than the 1 GiB cap is named in `sources/sources.json`, and that app must be deployed again from its folder after a restore.

```sh
# on the CLI machine
camp backups run
camp backups list
camp backups get bak_xxxxxxxx
```

`camp backups run` takes every target now; `camp backups run buckets` or `camp backups run shop/main` takes one. The kinds are `platform`, `service`, `buckets` and `sources`. `camp backups get` says when, how big, where the file is and whether the off-server copy worked. A failed dump or a failed copy off the server also leaves an event of type `backup.failed`; the local file or folder stays whatever happens.

### 12.2 The key file: the one thing you keep yourself

The key file (`keyFile` in section 2, `/var/lib/nomad/secrets/secret.key`) opens every secret the server stores: variables, database passwords, the bucket's secret, GitHub's credentials. **No backup holds it.** A backup next to its key would be one theft, so without the key a backup restores the database but every secret in it stays unreadable. Export it once, and keep the copy **off this server**: a password manager, or another machine you control.

```sh
# on the server
sudo camp-admin key export > "$HOME/nomad-install-key.txt"
chmod 600 "$HOME/nomad-install-key.txt"
```

The command prints the key as one line of text on standard output and a loud warning on standard error, and writes an audit entry. `--out <path>` writes it to a new file inside the server container instead (mode 600; it will not overwrite a file). Move the file off the server, then delete it from the server. Do not paste it into a chat, a ticket or this guide's output.

An optional second copy can sit in the off-server backup itself, locked with a passphrase you choose (scrypt, then AES-256-GCM). It is **off by default**, and you should turn it on only if you accept the cost: anyone who gets the bucket and guesses the passphrase can read every secret on the server. Use a long passphrase kept somewhere else. The passphrase is not stored on the server.

```sh
# on the server
printf '%s\n' "$PASSPHRASE" | sudo camp-admin key offsite enable --passphrase-stdin
sudo camp-admin key offsite disable
```

The locked copy goes up with the next backup of the platform's database, as `<prefix>/key/secret.key.enc`. `disable` stops that and removes the copy from the bucket when it can reach it.

### 12.3 A copy off the server

A backup on the machine that dies is not a backup. Give the server an S3-compatible bucket (any provider; path-style addressing). The secret key goes in on standard input, never on the command line.

```sh
# on the CLI machine
printf '%s' "$S3_SECRET" | camp backups settings --s3-endpoint "$S3_ENDPOINT" --s3-region "$S3_REGION" --s3-bucket "$S3_BUCKET" --s3-access-key "$S3_ACCESS_KEY" --s3-secret-stdin --s3-prefix nomad/server-one
camp backups test-target
```

The test writes a small object and deletes it. From then on every backup is copied after it is taken: the dumps as files, and the storage and sources as a mirror under `<prefix>/buckets/` and `<prefix>/sources/` (new and changed files go up, deleted ones are deleted, a list of what is there is written last). A bucket that stops answering marks that backup's copy `failed`, raises `backup.failed`, and the next run catches up.

### 12.4 Restore one database

This brings one Postgres database back to a backup, in one transaction: if anything fails nothing changes, and apps keep running. The dump's tables replace the ones with the same names; tables the dump does not have stay.

```sh
# on the CLI machine
camp backups list --service svc_xxxxxxxx
camp db restore main --backup bak_xxxxxxxx --dry-run
camp db restore main --backup bak_xxxxxxxx --yes
```

Needs the project's admin or the owner. Data written since the backup is lost for the restored tables; the dry run says so before anything is done.

### 12.5 Restore a whole server, on a new server

Use this when the old server is gone. The result: the projects, apps, variables, domains, databases with their data and buckets with their files are back, and every app that was live is built again from its kept source (or from its GitHub commit) and started. It takes the old server's backup set and its key file.

Before you start, have these:

- A new server installed with this guide up to the end of section 2, **from the same version of the source as the old server** (the same commit; the restore refuses a different version unless you pass `--force`). **Do not open the setup link and do not create anything on it**: the restore refuses a server that is set up or has projects, so nothing on it can be lost (`--force` overrides that and replaces everything: do not use it on a server that holds anything you want).
- The backup set: either the folder `/var/lib/nomad/data/backups/` of the old server (a copy of it, if the old disk is still readable), or the off-server bucket and its keys.
- The key file from 12.2, or the locked copy and its passphrase.

If the new server has a different address than the old one, the restore still works: the names in your DNS and the GitHub App's webhook address are what a person changes afterwards (the report lists them).

**From a folder.** Copy the backup set onto the new server inside its data folder, and the key file inside its secrets folder, then run the restore. The paths below are the host's; the server container sees them as `/var/lib/nomad/restore-from` and `/secrets/old-key.txt`.

```sh
# on the CLI machine, with the old server's disk or a copy of its backups at $BACKUP_SET
rsync -a "$BACKUP_SET/" "$SSH_TARGET:/var/lib/nomad/data/restore-from/"
scp "$HOME/nomad-install-key.txt" "$SSH_TARGET:/var/lib/nomad/secrets/old-key.txt"
```

```sh
# on the server
sudo camp-admin restore --from /var/lib/nomad/restore-from --key-file /secrets/old-key.txt
```

**From the off-server copy.** The secret key of the bucket is the first line on standard input. With the locked key copy turned on in 12.2, give the passphrase as the second line and leave out `--key-file`.

```sh
# on the server
printf '%s\n' "$S3_SECRET" | sudo camp-admin restore --from "s3://$S3_BUCKET/nomad/server-one" --s3-endpoint "$S3_ENDPOINT" --s3-region "$S3_REGION" --s3-access-key-id "$S3_ACCESS_KEY" --key-file /secrets/old-key.txt
printf '%s\n%s\n' "$S3_SECRET" "$PASSPHRASE" | sudo camp-admin restore --from "s3://$S3_BUCKET/nomad/server-one" --s3-endpoint "$S3_ENDPOINT" --s3-region "$S3_REGION" --s3-access-key-id "$S3_ACCESS_KEY" --passphrase-stdin
```

What the command does, in this order, and what it prints as it goes:

1. Finds the newest whole backup of the platform's database and of each Postgres database (a dump that was copied only half is skipped), and checks the key file against a tag in the platform backup. A wrong key stops here, with nothing changed.
2. Tells the server to stop serving: the API answers 503 and no job starts. It lifts when the server is started again.
3. Replaces the platform database with the dump (one transaction), installs the key file (the new server's own key is kept beside it as `secret.key.before-restore-<time>`), drops the old server's queued jobs and ends deployments it left half done.
4. Makes every database container again from its row and loads its newest dump. Redis and Valkey services start empty.
5. Puts the object storage back from its mirror and starts it.
6. Puts the uploaded sources back, and queues a build for every app that was live in production: from its uploaded source, or from its GitHub commit.
7. Prints a report: what was restored, and a list headed **Needs a person**. The wrapper then restarts the server container; the server starts with the restored key and its worker builds the apps in the background.

The apps are not up the moment the command ends: each is built again, which takes as long as its first deploy. Follow them with `camp deployments list` for each app, or in the dashboard.

What still needs a person afterwards (the report names the ones that apply):

- DNS. Point the names of your custom domains, and the server's own domain, at the new server's address if it changed. Certificates are made once they resolve.
- The GitHub App's webhook and callback addresses, if the server's public address changed.
- An app with no source in the backup (a folder larger than the cap, or one that was never uploaded), a GitHub app GitHub cannot reach right now, and any database or bucket the report says is empty: deploy or restore those by hand (`camp deploy`, `camp apps sync`, `camp db restore`).
- Delete `old-key.txt` from `/var/lib/nomad/secrets` and `restore-from` from `/var/lib/nomad/data`. Run `camp backups run` once the apps are up, so the new server has its own first backup.

If the restore stops part way after the database was replaced, its error says what failed. Fix that, and run it again with `--force`: it is safe to repeat.

`UNVERIFIED:` Everything in 12.5 was run only in automated tests, on one machine with Docker Desktop, with two platform databases, two data folders and the same Docker daemon standing in for two servers. It has not been run between two real servers, over `rsync` and `scp`, through the `camp-admin` wrapper's restart, or with the apps' builds finishing; the first real restore is task 6.8's. The copy to a real S3 provider other than Garage, and the passphrase flow of `camp-admin key offsite enable` against a real bucket, were not run either.

## 13. Check the server's health, and upgrade it

Two things the owner asks for over the life of a server: "is it healthy?" and "move it to version X". The first changes nothing. The second replaces the server, so the person says go first.

### 13.1 The doctor

```sh
# on the CLI machine, with the owner's rights
camp server doctor
camp server doctor --json
```

```sh
# on the server: the same checks, for when the API does not answer
sudo camp-admin doctor
sudo camp-admin doctor --json
```

Each check is `ok`, `warn` or `fail`, with what was found and, for anything not `ok`, what to do (`fix`). `camp server doctor` exits 7 when any check failed and `camp-admin doctor` exits 6; warnings do not change the exit code. With the server container stopped, `camp-admin doctor` still answers with what the host can see (Docker, the three containers, the disk) and exits 6.

| Check | `warn` | `fail` |
|---|---|---|
| `disk` | under 15% of the data folder's disk free | under 5% free |
| `memory` | under 10% of the machine's memory available | under 3% available |
| `docker` | | Docker does not answer the server |
| `builder_image` | | the automatic builder image is missing |
| `certificates` | a name with under 14 days left, or an app's name with no certificate yet | under 3 days left, or no certificate for the server's own name. Plain-http servers have none and are `ok` |
| `backup` | no platform backup yet, or the latest succeeded over 26 hours ago | the latest failed, or has been running for hours |
| `off_server` | | the latest copy off the server failed. `ok` when no target is set (the message says backups are only on this disk) |
| `version` | | |
| `migrations` | | a database change in this version's files has not been applied |
| `services` | a database is not running | a database failed |
| `storage` | | buckets exist and Garage is stopped or missing |
| `compose` | Postgres or Caddy runs an older definition than the install's `compose.yml` (a release changed it and the upgrade did not apply it, or the file was edited). Only `camp-admin doctor` on the server can see that file; `camp server doctor` says so and is `ok` | |
| `host` | the host was set up by an older installer than this server needs (the hint gives `sudo camp-admin upgrade --version <running version>`; a dashboard update runs it by itself) | |

Read the `fix` of each failed check and do only what it says. Free space and a stuck certificate are the usual ones. Anything that needs a decision (deleting data, giving the server more memory or disk) is the person's.

### 13.2 Upgrade to a named version

Ask the person first. An upgrade replaces the server container: the dashboard and the API are down for a few seconds to a minute while the new server starts. The app containers are never touched. When the new `compose.yml` changes Postgres's or Caddy's definition (a newer image of the same major, a new setting), the upgrade recreates that container too, and the dry run says so in `changed`. Recreating Postgres drops the server's database connection for the few seconds it takes (the server is replaced right after). Recreating Caddy is the one moment the apps' ports stop answering: Caddy resumes its saved routes and certificates from its volumes, and in a measured run on Docker Desktop (requests every 20 ms from a container on the apps network) the app's gap was 0.2 seconds, though that is not a promise for a real server's network and published ports. A failed upgrade puts the old version back by itself (13.3).

What it does, in this order: refuses a version older than the running one (database changes only go forward); compares each of Postgres and Caddy with the new `compose.yml`, using Docker Compose's own hash of the service's configuration against the one stored on the running container (image, command, environment, ports, volumes, networks); refuses a change of Postgres's major version (exit 28) before it touches anything; writes `/opt/nomad/builder-firewall.sh` again and runs it, so the host's firewall rules are the new version's (rules already in place are left as they are); keeps the running image as `nomad-server:previous`; builds the new image from the checkout (or pulls it) before touching anything; pulls every image the new `compose.yml` names that is not on the server yet, before anything is replaced (exit 30 and nothing changed if a registry fails); saves the platform database with the server's own backup, waits for it, and takes its own `pg_dump` for a rollback, last of all the preparation, because the old server keeps serving while the image builds and a rollback goes back to this copy; puts the new version's `compose.yml` in place when it differs (downloaded from the release for a published version, taken from the checkout for a build; the old one is kept until the upgrade succeeds, and put back on a rollback), which is how a setting the server needs, such as the mount of Caddy's access log for request metrics, reaches an install that is already running; then recreates, in this order and only when changed, Postgres (waits until it is healthy), the server (waits up to 180 seconds for it to be healthy; the new server applies its database changes as it starts), and last Caddy (waits until it runs and serves as many routes as before, then re-sets the dashboard's route). If any of these fails, it puts the old `compose.yml` back, recreates what it changed from it, puts the database back from the backup, and starts the old server image again. The previous images of Postgres and Caddy stay on the server's disk (the upgrade removes none). Last, once the new server is healthy, it updates `camp-admin`, keeps the new version's installer, and on a server with systemd writes the updater again (13.4).

Get the source of the new version into the checkout (section 1.4), then:

```sh
# on the server
export NEW_VERSION=0.2.0
sudo camp-admin upgrade --version "$NEW_VERSION" --build-from "$CHECKOUT" --dry-run --json
```

The dry run changes nothing and prints the plan in `plan`, which containers would be recreated in `changed` (`["server"]`, or for example `["postgres","server","caddy"]`), and `upgrade` says from which version to which. Read it, tell the person (if Caddy is in `changed`, say that the apps' ports are unanswered for the seconds it restarts), then:

```sh
# on the server
sudo camp-admin upgrade --version "$NEW_VERSION" --build-from "$CHECKOUT" --json > "$RUN_DIR/upgrade.json"
```

It is slow when the image builds. Run it the way section 2 runs the installer: in the background, with the output in a file, and poll its exit code. It takes the installer's one-run-at-a-time lock (exit 26 when one is going). `camp-admin upgrade` runs `install.sh --version`; with `--build-from` it is the checkout's own installer, so the new version's installer does its own upgrade.

```json
{"ok":true,"upgraded":true,"fromVersion":"0.1.0","version":"0.2.0","image":"nomad-server:0.2.0","previousImage":"nomad-server:previous","backup":"/var/lib/nomad/data/backups/platform/bak_xxxxxxxx.dump","changed":["server"],"rolledBack":false}
```

`changed` lists what was recreated, in order. `camp-admin doctor` (13.1) has a `compose` check: a `warn` when Postgres or Caddy runs an older definition than the install's `compose.yml`, which is what an upgrade by an older installer left behind. Its `fix` is the same command: `camp-admin upgrade --version <the running version>`, with `--build-from "$CHECKOUT"` for a server installed from a checkout.

`backup` is a platform backup the restore path understands (section 12.5), kept; do not delete it until the person says. Then check:

```sh
# on the CLI machine
camp version --json
camp server doctor
```

`version` must be the new one. A published image is pulled when you give `--version` alone (it pulls `ghcr.io/onenomad-llc/basecamp-server:$NEW_VERSION`) or `--image`; nothing is published there yet, so it fails with exit 21 today: use `--build-from`.

The exit codes are the installer's (section 9, "Installer exit codes"): 0 success; 2 a version that is not three numbers, or no installed server; 21 the image could not be built or pulled (nothing changed); 26 another run is going; 29 the database could not be saved first (nothing changed); 33 a downgrade (below); 34 the new server failed and the old one is back; 35 the new server failed and the old one could not be put back.

A version older than the running one exits 33 and changes nothing. Do not add `--force`: it exists for the person who understands that the older server may refuse to start on a database a newer one changed (the upgrade then rolls back, as in 13.3).

### 13.3 When an upgrade fails

Exit 34: the new server did not become healthy (it crashed, or its database changes failed), or a Postgres or Caddy it recreated did not (`serverLog` then holds that container's last log lines). The installer put the old `compose.yml` back, recreated what it had changed from it, put the database back from the backup it took just before the switch (after the new image was built or pulled), started the old server image again, and checked it. No app stopped, except that a failed new Caddy leaves the apps' ports unanswered until the old one is back (about 8 seconds in the test, which breaks Caddy's start on purpose). The JSON carries the new server's last log lines:

```json
{"ok":false,"error":{"code":"upgrade_rolled_back","message":"...","hint":"..."},"upgrade":{"from":"0.1.0","to":"0.2.0","rolledBack":true,"backup":"/var/lib/nomad/data/backups/platform/bak_xxxxxxxx.dump","serverLog":"..."}}
```

Tell the person what `serverLog` says and that the old version is running (`camp server doctor`). Do not run the same upgrade again until the cause is fixed. What was written to the database between the backup and the rollback (a few seconds, mostly deploy and audit rows) is not in it.

Exit 35: stop. The message names the backup file and the commands to finish by hand: put the database back, set the image back in `/opt/nomad/.env`, start the server. Those commands change the database, so tell the person before running them. The apps run the whole time.

An upgrade that is interrupted after it has begun replacing things (Ctrl-C, `kill`, a dropped SSH session, a command that fails unexpectedly) puts the old version back the same way before it exits, with exit 34 or 35 and `rolledBack` in the JSON. A second signal does not stop the rollback. If the terminal is gone, what it says is in `/opt/nomad/upgrade-interrupted.log`: read it before anything else. Interrupted before that point (while the image builds, say), it exits 1 with nothing replaced, and running it again is safe.

The one case nothing can handle at the time is an upgrade killed outright (`kill -9`, the server losing power). It leaves the way back it had saved written down in `/opt/nomad/.upgrading`: the old image's name and the database copy taken just before the switch. Run the same upgrade again. If the server is not healthy, that run says so in a warning, leaves `nomad-server:previous` alone and keeps that database copy as the one a rollback puts back, so a second failure still goes back to the version before the first attempt (it saves the half-upgraded database beside it, and names it in `backup`). If the server is healthy, the earlier upgrade got through after all and the run is an ordinary upgrade. A note more than a day old is not used either (the run warns, and names the database copy the note pointed at): by then the server may have run on the new version and written data that copy lacks. Exit 35 leaves the same note in place, for the upgrade that is run after its by-hand steps.

`UNVERIFIED:` the upgrade and its rollback were run on a containerised install under Docker Desktop with an app answering throughout, from an image built from the checkout and from an image pulled from a registry on the same machine. They were not run on a real server, from `ghcr.io` (nothing is published there), with a database of real size (the backup and the restore take longer, and the apps are not touched while they run). A new version that changes the compose file's Postgres (a newer minor) and Caddy (a newer patch) was run in `apps/server/test/upgrade.compose.e2e.test.ts` against Docker Desktop with the real installer in a container: the data survived, Caddy served a small app's route again, a new Caddy that could not start was rolled back (exit 34), and a Postgres major change was refused (exit 28). Not run: a Postgres or Caddy that fails after it started healthy, a real registry for the new images, a published port reached from outside the host, and an upgrade from an installer that predates this one.

### 13.4 Updates from the dashboard

The dashboard can update the server to a newer published version. The server runs in a container and cannot replace itself, so a small part on the host does it: the updater. It runs the upgrade of 13.2, as `camp-admin upgrade --version <version>` does, with the same backup first and the same rollback (13.3). It takes the version from the request and nothing else. It never builds from a checkout, never uses another image and never forces an older version.

The installer sets it up at every install and every upgrade, on a server with systemd:

| What | Where |
|---|---|
| The runner | `/opt/nomad/updater.sh` |
| The unit that watches for a request | `/etc/systemd/system/nomad-updater.path` |
| The unit that runs the runner, as root | `/etc/systemd/system/nomad-updater.service` |
| The folder the server and the runner share | `/var/lib/nomad/data/update/`, readable by root only. The server sees it as `/var/lib/nomad/update/` |

The files in that folder hold `key=value` lines, one per line:

| File | Written by | What it holds |
|---|---|---|
| `updater` | the installer | `format=1`. It tells the server that this host acts on a request. Without it the dashboard cannot update the server |
| `request` | the server | `id`, `version` and `requested_at`. The runner removes it before it starts |
| `status` | the runner | `id`, `version`, `state` (`running`, `succeeded` or `failed`) and `started_at`. At the end also `finished_at`, `exit_code` (the installer's: section 9), `code` (the installer's `error.code`, when it failed) and `message`, one line for a person |
| `log` | the runner | the installer's output of the last run |

What happens: the server writes `request`. The path unit sees the file and starts the service. The runner takes the request away, checks it, writes `status` with `state=running`, runs the installer, and writes `status` again with how it ended. The server is replaced while the runner keeps running. While a run lasts, `request.taken`, `result` and the working copies of `status` and `log` are the runner's own, in `/var/lib/nomad/updater` (root only, outside the folder the server sees); the runner publishes `status` and `log` into the folder as a temp file renamed over the name, so a link planted there is replaced, never written through.

**The run that finishes an update.** The installer that carries out a dashboard update is the one already on the host, so a host step that the new release added (a firewall rule, an updater change) is done by the new installer only on the next run. Each installer writes `CAMP_HOST_LEVEL` (the number at the top of `install.sh`, now 2) to `.env`, and `compose.yml` passes it to the server, with 1 when the line is missing. A server that starts below the level it needs and has an updater writes one more request, for its own running version, once (it notes the version in `finish` in the update folder). The updater runs the installer the first run saved, which sets the host up and recreates the server at the new level. Until then the apps stay on the shared apps network and the server starts no project networks. If the run fails, or there is no updater, the dashboard, `camp server update` and `camp server doctor` give the command `sudo camp-admin upgrade --version <running version>`.

- A request must be exactly those three lines, with an id of letters, digits, `_` and `-`, a version such as `0.2.0` and a time. Anything else is refused: the runner removes it and runs nothing. When the id is usable, `status` says `state=failed` with `code=bad_request`.
- A failed update leaves the old version running, as in 13.3: `state=failed`, `exit_code=34`, and a message that says the old version is running again.
- A version older than the running one is refused by the installer: `exit_code=33`, nothing changed.
- A request for the version that is already running is not refused. The installer replaces the server with the same version again, as `camp-admin upgrade` does.
- Only one upgrade runs at a time. A request made while `camp-admin upgrade` is running ends `failed` with `exit_code=26`.
- A run that never finished, because the runner was killed outright or the server lost power, is marked `state=failed` with `code=interrupted` the next time the runner starts. The path unit starts it for that, after the kill or at the next boot. Run `sudo camp-admin doctor` before asking for the update again: 13.3 says what such an upgrade leaves behind.

Look at it on the server:

```sh
# on the server
sudo systemctl is-enabled nomad-updater.path
sudo cat /var/lib/nomad/data/update/status
sudo tail -n 40 /var/lib/nomad/data/update/log
sudo journalctl -u nomad-updater.service --no-pager -n 20
```

Do not write a `request` file yourself. To upgrade from the server, use `camp-admin upgrade` (13.2).

**A server installed before the updater existed** (from a checkout: every published release has it) gets it at its next upgrade with `--build-from` (13.2), because the checkout's own installer runs. Check with `sudo systemctl is-enabled nomad-updater.path`: it prints `enabled`.

**To turn it off**, so that nothing on the host acts on the dashboard:

```sh
# on the server
sudo systemctl disable --now nomad-updater.path
sudo rm -f /var/lib/nomad/data/update/updater
```

The first line stops the host from acting on a request. The second tells the server, so the dashboard stops offering the update. Later installs and upgrades leave it off, and remove the `updater` file if it is still there. `camp-admin upgrade` works as before. To turn it on again:

```sh
# on the server
sudo systemctl enable --now nomad-updater.path
printf 'format=1\n' | sudo tee /var/lib/nomad/data/update/updater >/dev/null
```

On a server without systemd the installer leaves the updater out and says so in a warning. `camp-admin upgrade` is the way there.

`UNVERIFIED:` the updater was run in a container, which has no systemd. The installer was shown a stand-in `systemctl`, and the runner was called directly: a good request, a failed upgrade with its rollback, a stop half way (SIGTERM to the runner and everything it runs), a run killed outright and the start after it, and requests that are refused. Not run: the path unit starting the service on a real server, for a request or after a run that was killed; `systemctl stop` or a reboot during an update; the installer re-enabling the units from inside the service they start; and Docker's command line with no `HOME` set (systemd sets none for this service).

## Published install

This section works for a version that has been published (the repository's releases page lists them; the first is `0.1.0-beta.1`): for any other there is no image under that name and no package on npm. The placeholders in the commands are in the table at the top.

The server, on a fresh server, in one line. The script comes from the release's tag, and with `--version` it downloads that tag's `compose.yml`, `camp-admin`, a copy of itself and the release's `image-digest` (all checked against its `SHA256SUMS`), pulls `<IMAGE-REF>` (the image the release published) and installs it. It needs `curl`:

```sh-future
curl -fsSL <INSTALL-URL> | sudo sh -s -- --json --version <VERSION> --public-url "$PUBLIC_URL"
```

Run it with `--dry-run` first, as in section 2: the checks run, and the files are downloaded to a temporary folder that is removed again. If it fails part way, run the same line again: it keeps what it made. On a server where Nomad Basecamp is already installed, `--version` upgrades it instead (section 13), and then it cannot also change the address.

The command line, on the CLI machine, in place of section 6.1 (Node 24 or newer):

```sh-future
npm install -g <NPM-PACKAGE>
```

With these, section 1.4 (getting the source onto the server) is not needed, `--version <VERSION>` takes the place of the `--build-from "$CHECKOUT"` flag in sections 1.5 and 2, and the line above takes the place of section 6.1.

## What was run, and what was not

Run for this guide, on Windows with Docker Desktop, in Linux containers:

- The installer's `--help`, and dry runs in `ubuntu:24.04`: a pass, too little memory, several failures at once, not root, and no `--public-url`.
- A real install (`--build-from`, `--public-url with an IP address`) against Docker Desktop's daemon, from an `ubuntu:24.04` container; then a second install with a different `--public-url`, a third with nothing to change, and a fourth with `--json`.
- `camp-admin status`, `setup-link` and `token create`, in text and `--json`, before and after setup, and with a bad flag.
- The owner's setup was done by a script that stood in for the person (a `POST` to the setup API).
- Section 6.1 exactly as written, in a fresh `ubuntu:24.04` container as root, and again as an ordinary user (download and checksum of Node, copy, `pnpm install`, the wrapper, `camp login --token-stdin`, `whoami`, a dry-run deploy from an app folder, and `whoami` from another folder), against a stand-in server that answers only the health and sign-in-check routes.
- The command line in a Linux container (Node 24.23.0, pnpm 10.34.6): `pnpm install --frozen-lockfile --filter @onenomad/cli...`, `camp login --token-stdin`, `whoami`, `version`, `projects create`, `deploy --create` (dry run and real), a second deploy, a failed deploy, the suggested fix, `rollback` (dry run and real), `deployments list` and `get`, `logs`, `apps list`, `apps get`, `apps set`, `tokens create` (refused with `forbidden` when it was session-only; now it answers `missing_scope` without the scope, not re-run), and project creation with a token limited to another project (refused).
- The sample app, with plain `node`, and through the platform.
- The installer's waits and locks, in `ubuntu:24.04` containers: Docker's apt packages installed by the installer while another apt process held both of apt's locks (it waited, then installed them; the daemon could not start there, no systemd); the background start and the polling in section 2 (the run survived the shell that started it, a second start was refused with exit 26, the lock was released); a clashing admin range followed by a retry (exit 22, then a good install); the update path with a different server image (database saved, five dumps kept) and the unhealthy server container with its database stopped; the backup command in section 11, with its dump restored into a scratch database.

Run for sections 7.1 to 7.3 (task 2.12), by the end-to-end test `e2e/phase-2.test.ts` on a stack the real installer made in `ubuntu:24.04` on Docker Desktop, with the real `camp` as a child process: `env set` of a plain and a secret variable from standard input (and the refusal of a value on the command line, exit 2), `env list` with the guide's token (secret hidden) and with a token that held `secrets:read` (secret shown), a deploy of a fixture that answers both values (it saw both, and neither the deploy's output, the stored build log nor the app's log held the secret); a preview from a folder with its own variable (own address, production unchanged, `previews list`, `previews rm` refused without `--yes` and done with it, the address no longer served); `domains add` (refused for the guide's token, exit 4), `domains list`, a `domains verify` that did not pass (exit 0, `check.passed` false), and `domains rm`. Not part of that run: a domain that verifies, and the GitHub flow (7.4), for the reasons in 7.3 and 7.4. The guide's test checks that every `camp` command in 7.1 to 7.4 is accepted by the real CLI, and that the error codes, reasons and exit codes in section 9 are the CLI's and the schema's.

Run for sections 7.5 and 7.6 (task 5.6), by `e2e/phase-5.test.ts` on the same kind of stack: a Next.js 16 fixture deployed twice with a cron job added before the first deploy (the container had `CRON_SECRET`), version 2 serving version 1's fetched data and an image cache hit, its own ISR page, version 1's assets and an RSC request answered by version 1 inside a one-minute skew window and by version 2 after it, a scheduled run and a run by hand recorded as `succeeded`, and a `vercel.json` cron becoming a job with that source. The guide's test checks every `camp` command in 7.5 and 7.6 against the CLI, and the claims about limits, outcomes and sources against the schema.

Run for section 12 (task 6.6), by `apps/server/test/restore.e2e.test.ts` against Docker Desktop: a project with an app live from an uploaded folder, a Postgres service with rows and a bucket with an object were backed up (platform, database, storage and sources, to local disk and to a real S3, which was a second Garage), the old server's database container and storage were removed, and a fresh platform database, data folder and key file were restored from the backup folder, then again from the off-server copy with the passphrase-locked key. The rows, the object, the key file and the queued build of the app were back; a wrong key and a server that was not new were refused with nothing changed. The guide's test checks that every `camp` and `camp-admin` command in section 12 is accepted, and its numbers against the code. Not run: two real servers, the wrapper's restart, the builds finishing after a restore, and a real S3 provider.

Not run, marked UNVERIFIED above: a real server with systemd (so the Docker daemon starting after its apt install, and the first-boot lock of cloud-init and unattended upgrades); `ufw` and iptables; a snap Docker (only a stand-in program was used); a cloud firewall; `scp` and `ssh` steps; Node's download on a real droplet's network; an install on a 2 GB server; the `camp login` browser path with elevated scopes; swap; fetching an app from a machine that cannot resolve `sslip.io`; and any install time on a real network. The first real server will be the 8 GB droplet in task 1.44.
