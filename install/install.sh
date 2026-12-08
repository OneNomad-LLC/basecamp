#!/bin/sh
# Nomad Basecamp installer. Turns a fresh Linux server into a working platform: Docker, then the server,
# Postgres and Caddy as containers, then prints a one-time setup link.
#
# POSIX sh, not bash, on purpose: the usual way to run an installer is `curl ... | sudo sh`, and `sh` is dash
# on Ubuntu and Debian. Everything is wrapped in functions and run by the last line, so a download that
# stops half way runs nothing. Child commands never read stdin, so they cannot eat the script when it is piped.
#
# Run `install.sh --help` for every flag and exit code. The file install/compose.yml must sit next to this
# script (or in the checkout given to --build-from).
set -eu

# ----------------------------------------------------------------------------------------------------------
# Settings that are meant to be edited, each in one place.
# ----------------------------------------------------------------------------------------------------------
# The server image to use when neither --image nor --build-from is given. There is no registry yet (open
# question), so this is empty and the script says so. Once one exists, put the pinned reference here,
# for example ghcr.io/example/nomad-server:0.1.0.
DEFAULT_IMAGE=""
# Where `--version <v>` pulls version <v> from when neither --image nor --build-from is given. The release workflow pushes it on a tag
# (docs/release.md); for a version that was never released the pull fails with exit 21, and --build-from <checkout> is the way.
PUBLISHED_IMAGE="ghcr.io/onenomad-llc/basecamp-server"
# Where a piped install (curl ... | sudo sh -s -- --version <v>) gets compose.yml, camp-admin and a copy of this script from: the same
# repository as the one-line command, at the tag v<v>.
RAW_BASE="https://raw.githubusercontent.com/OneNomad-LLC/basecamp"
# Where the release's SHA256SUMS (the checksums of the three install files, attached by the release workflow: docs/release.md) is downloaded from.
RELEASE_BASE="https://github.com/OneNomad-LLC/basecamp/releases/download"
LOCAL_IMAGE="nomad-server"   # the name a built image gets: nomad-server:<version>, and nomad-server:previous for the one before an upgrade
MIN_MEM_MB=3500        # "4 GB" servers report 3.7 to 3.9 GB of usable memory (about 3,800 MB); "2 GB" ones about 1,950 and "3 GB" ones about 2,900: both refused
MIN_DISK_MB=10240      # free space where Docker keeps its images
MIN_DATA_DISK_MB=1024  # free space where the data directory goes
MIN_DOCKER_MAJOR=24
READY_WAIT_SECONDS=180
CERT_WAIT_SECONDS=120  # domain mode: how long the dashboard's certificate may take (one issuance, and Caddy's first retry)
IP_CERT_WAIT_SECONDS=60  # IP mode with HTTPS: how long the address's certificate may take (about a second when Let's Encrypt can reach this server) before falling back to http
KEEP_DUMPS=5           # database dumps kept in <data dir>/backups, newest first
# How far this installer sets up the host (the firewall rules, the updater), written to the env file as CAMP_HOST_LEVEL. Raise it when a release
# adds a host-side step the server depends on: a server started by an older installer sees a lower number and waits for this one to run (REQUIRED_HOST_LEVEL in the server).
HOST_LEVEL=2

# Deployment-time names and paths. The CAMP_INSTALL_* variables exist so the script can be tested; an
# operator does not need them.
INSTALL_DIR="${CAMP_INSTALL_DIR:-/opt/nomad}"            # compose file and env file
BIN_DIR="${CAMP_INSTALL_BIN:-/usr/local/bin}"            # where camp-admin goes
# Four more settings are saved in the env file and settled by settle_saved_settings (below): the name prefix of every
# container, network and volume (CAMP_INSTALL_NAME, default nomad), the two published ports (CAMP_INSTALL_HTTP_PORT, 80, and
# CAMP_INSTALL_HTTPS_PORT, 443) and the first three bytes of the private /29 Caddy's admin API lives on
# (CAMP_INSTALL_ADMIN_NET, default 10.255.77).
# Server settings saved there too, which may change on any run (they only change what the server does at its next start):
# CAMP_PRUNE_IMAGE_LAYERS (default true; false where other software shares this server's Docker, because the server's start-up
# clear of unused layers is daemon-wide), CAMP_TLS_ISSUER (domain mode: acme, acme-staging or internal; default acme), the
# public URL (--public-url, so IP mode can become domain mode on a re-run), --server-ip and --acme-email. The test overrides
# CAMP_INSTALL_HOSTS (a file of "<ipv4> <name>" lines that stands in for DNS) is a test override like the CAMP_INSTALL_* ones.
DEFAULT_DATA_DIR="/var/lib/nomad"

# Exit codes. Documented in --help; keep both in step.
EX_USAGE=2
EX_NOT_ROOT=10
EX_OS=11
EX_ARCH=12
EX_MEMORY=13
EX_DISK=14
EX_PORTS=15
EX_DOCKER_INSTALL=16
EX_DOCKER_OLD=17
EX_NO_IMAGE=18
EX_NO_ADDRESS=19
EX_FILES=20
EX_IMAGE=21
EX_START=22
EX_NOT_READY=23
EX_BUILDER=24
EX_ADMIN=25
EX_BUSY=26
EX_DOCKER_SNAP=27
EX_PG_MAJOR=28
EX_BACKUP=29
EX_PULL=30
EX_DNS=31
EX_CERT=32
EX_DOWNGRADE=33
EX_ROLLED_BACK=34
EX_ROLLBACK_FAILED=35

# ----------------------------------------------------------------------------------------------------------
# Output
# ----------------------------------------------------------------------------------------------------------
DRY_RUN=0
JSON=0
REPORTED=0        # set once the run has said why it stopped (the JSON error and the message); on_exit says it if nothing did
LOCK_DIR=""
LOCK_HELD=0
FAILS=""          # dry run only: failures found so far, one per line: name|exit|message|hint
PLAN=""           # what would be done, one step per line

say() { printf '%s\n' "$*" >&2; }
step() { printf '==> %s\n' "$*" >&2; }
warn() { printf 'warning: %s\n' "$*" >&2; }
# A step the real run would take. dry_run_report prints them, and only when every check passed: a plan beside a
# failed check would read as if the install could go ahead.
plan() { PLAN="${PLAN}${PLAN:+
}$*"; }

json_str() { printf '%s' "$1" | tr -d '\n\r\t' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }
json_or_null() { if [ -n "$1" ]; then printf '"%s"' "$(json_str "$1")"; else printf 'null'; fi; }

usage() {
  cat <<'EOF'
Usage: install.sh [options]

Installs Nomad Basecamp on this server: Docker (if missing), then the server, Postgres and Caddy as
containers, then prints a one-time setup link for the owner. Never asks a question. Safe to run again.

Options:
  --dry-run            Run every check and print what would be done. Changes nothing, installs nothing.
  --json               Print one JSON object on stdout at the end. Progress goes to stderr.
  --public-url <url>   The address people will use. Three forms, which decide the mode:
                         https://<IPv4>      for example https://203.0.113.7. The default for a server with no domain
                                             (leave --public-url out). A short-lived Let's Encrypt certificate for the
                                             address; apps get https://<app>-<project>.<ip with dashes>.sslip.io with
                                             ordinary certificates, and plain http keeps answering on the same names.
                                             Needs ports 80 and 443 open to the internet. If the certificate does not
                                             arrive in time the install falls back to http://<IPv4> with a warning
                                             (not a failure), and the next run tries https again.
                         http://<IPv4>       Plain HTTP on purpose, no certificates; apps get
                                             http://<app>-<project>.<ip with dashes>.sslip.io. Kept on later runs.
                         https://<domain>    for example https://deploy.example.com. HTTPS with automatic
                                             certificates; apps get https://<app>-<project>.<domain> (one label below
                                             the domain). Needs two DNS records pointing here (see --server-ip) and
                                             ports 80 and 443 open to the internet.
                       No port, no IPv6 address and no http:// with a domain (a domain is only supported with HTTPS).
                       Default: https://<this server's address on its default route>. A run without --public-url on a server
                       saved as http://<IPv4> by an older version moves it to https the same way.
  --server-ip <ipv4>   Domain mode only: this server's public IPv4 address, which both DNS records must point at.
                       Default: the address on the default route, if it is a public one; else this flag is required.
  --acme-email <addr>  Domain mode only: a contact address for the certificate authority (expiry warnings). Default none.
  --image <ref>        Use this published server image.
  --build-from <path>  Build the server image here from a checkout of the source (needs <path>/apps/server/Dockerfile).
                       One of --image or --build-from is required the first time; later runs reuse the last.
  --data-dir <path>    Where uploads, logs and the encryption key live on this host. Default /var/lib/nomad.
  --version <v>        On a server with nothing installed: install version <v> (for example 0.1.0), pulling
                       ghcr.io/onenomad-llc/basecamp-server:<v> (or --image), and, when this script was piped from curl, fetching
                       compose.yml, camp-admin and a copy of this script for that version from
                       https://raw.githubusercontent.com/OneNomad-LLC/basecamp/v<v>/install/. That is the one-line install.
                       On a server that is installed: UPGRADE it to version <v> instead (camp-admin upgrade runs this; needs one
                       of --image or --build-from, and given alone <v> is pulled from the same image). It keeps the old image as
                       nomad-server:previous, builds or pulls the new one, saves the database just before the switch, replaces
                       only the server container, and waits for it to be healthy.
                       Postgres, Caddy and every app keep running, so apps keep answering. If the new server does not start, the
                       database is put back from the backup, the old server is started again, and it exits 34 with the new
                       server's last log lines. A version lower than the running one is refused (a migration cannot be undone)
                       unless --force. Cannot be combined with --public-url, --server-ip or --acme-email.
  --force              With --version on an installed server: allow an older version than the one running.
  -h, --help           Show this help.

Setting (environment variable, saved in /opt/nomad/.env, may change on any run):
  CAMP_TLS_ISSUER        Domain mode and IP mode with HTTPS: where certificates come from. acme (the default: Let's Encrypt),
                       acme-staging
                       (Let's Encrypt's rehearsal directory: certificates no browser trusts, a much higher rate limit)
                       or internal (Caddy's own authority: no DNS check, no outside traffic; for tests and for trying it
                       without DNS; browsers will not trust the certificates).

JSON output on success (stdout):
  {"ok":true,"publicUrl":"...","mode":"ip"|"domain","tls":"acme-ip"|"http-fallback"|"none"|"acme-domain","appsAddress":"...",
   "serverIp":"...or null","tlsIssuer":"...or null","dnsCheck":"passed"|"skipped"|null,"setupUrl":"...or null",
   "setupComplete":false,"keyFile":"...","dataDir":"...","version":"...","changed":["..."]}
                       (a dry run adds "dryRun":true and "plan":[...], has no setupUrl, and says what it will try in "tls")
  tls says how the server is reached: acme-ip (https://<IPv4>, the address's certificate is in place), http-fallback (https
  was tried, no certificate arrived in time, so publicUrl is http://<IPv4>: run again to retry), none (http on purpose) or
  acme-domain. publicUrl is the address that works now.
  appsAddress is the pattern of an app's address: https://<app>-<project>[-<hash>].<domain>, or
  https://<app>-<project>[-<hash>].<ip with dashes>.sslip.io in IP mode with HTTPS (an app's address is http:// until its
  own certificate is in, and answers on both), or http://<app>-<project>[-<hash>].<ip with dashes>.sslip.io.
On failure:
  {"ok":false,"error":{"code":"...","message":"...","hint":"..."}}   and the exit code below.
A dry run reports every failing check (the first one is "error", the rest are in "otherFailures").
An upgrade (--version) answers on success
  {"ok":true,"upgraded":true,"fromVersion":"...or null","version":"...","image":"...","previousImage":"nomad-server:previous",
   "backup":"<file on this host>","changed":["server"],"rolledBack":false}
and on failure the error object above plus "upgrade":{"from":...,"to":"...","rolledBack":true|false,"backup":"...or null","serverLog":"the new
server's last log lines, joined with |"}. A dry run adds "dryRun":true and "plan".

Exit codes:
   0  success (or a dry run where every check passed)
   1  unexpected failure: read the messages above it
   2  bad usage (a --public-url that has a port, is an IPv6 address or is http:// with a domain, for one), or the
      flags conflict with an existing install
  10  not running as root: run it with sudo
  11  unsupported operating system (supported: Ubuntu 22.04 and 24.04, Debian 12)
  12  unsupported CPU architecture (supported: x86-64 and arm64)
  13  too little memory (minimum 4 GB)
  14  too little free disk space (minimum 10 GB for Docker, 1 GB for the data directory)
  15  port 80 or 443 is already in use by something else
  16  Docker is missing and could not be installed (or would not start)
  17  Docker is too old (24 or newer), or its compose plugin is missing
  18  no server image: pass --image <ref> or --build-from <path>
  19  cannot work out this server's address: pass --public-url (and, for a domain, --server-ip)
  20  a required file is missing (compose.yml or camp-admin next to this script, or the Dockerfile)
  21  the server image could not be pulled or built
  22  the containers did not start
  23  the server did not become healthy in time
  24  the automatic builder image could not be prepared
  25  could not install camp-admin or get the setup link
  26  another run of this installer is already going (wait for it; only one runs at a time)
  27  Docker on this server comes from snap, which cannot work (remove it; the installer then installs Docker itself)
  28  this update would change Postgres to another major version, which cannot read the existing data (nothing was changed)
  29  the database could not be saved before the server was replaced (nothing was changed)
  30  the Postgres or Caddy image could not be pulled (a registry or network problem, not a container problem)
  31  domain mode: the domain does not resolve to this server's IPv4 address (the message says which record to
      create or fix; nothing was changed)
  32  domain mode: everything started, but no certificate for the domain was issued in time (ports 80 and 443,
      DNS or the authority's rate limit; the message says what to check; running again is safe)
  33  upgrade: that version is older than the one running (migrations cannot be undone); nothing was changed.
      Pass --force only if you mean it, and read the backup note in the guide first
  34  upgrade: the new server did not become healthy, or the upgrade was interrupted after it had begun replacing
      things (a signal, a dropped SSH session). The database was put back from the backup taken just before the
      switch and the old server is running again (the JSON error carries the new server's last log lines)
  35  upgrade: the new server did not become healthy (or the upgrade was interrupted) AND putting the old one back
      failed. The message names the backup file and the commands to finish by hand; the apps themselves were never
      stopped. Running the upgrade again keeps the way back this one saved

What it does, in order: checks the machine; installs Docker from Docker's official apt repository if it is
missing; creates the private networks and volumes; writes /opt/nomad/.env (readable by root only) and
compose.yml; starts Postgres, the server and Caddy; waits for the server's health route; prepares the
automatic builder image; installs camp-admin into /usr/local/bin; installs the updater (below); prints the setup
link. The only network
traffic is Docker's apt repository, image pulls, and the builder image. Nothing is reported anywhere. (In IP mode
app addresses resolve through the public sslip.io DNS service: a lookup of a name, nothing about this server is sent.
In domain mode this server asks DNS about the domain, and Caddy asks Let's Encrypt for one certificate per name. In IP mode with
HTTPS Caddy asks Let's Encrypt for the address's certificate and one per app name.)

The server expects Docker to itself: when it starts it removes unused image layers on this Docker, which would
also touch layers other software sharing this Docker keeps. Do not install it on a shared Docker.

Running it again keeps the database password and the encryption key, never recreates a volume, restarts only
what changed, and prints a new setup link only if setup is not complete.

The encryption key is created on first start at <data dir>/secrets/secret.key. Back it up. Without it
every stored secret (environment variable values, tokens' secrets, integration credentials) is lost.

Updates from the dashboard: on a server with systemd, every install and every upgrade writes /opt/nomad/updater.sh
and the units <name>-updater.path and <name>-updater.service (<name> is nomad). When the dashboard asks for an
update, the server writes <data dir>/data/update/request; the path unit sees the file and the service runs this
installer's upgrade to that published version (--version <v> and nothing else: no --build-from, --image or --force).
How it went is in <data dir>/data/update/status, and the installer's output in <data dir>/data/update/log. With no
systemd it is left out with a warning, and camp-admin upgrade is the way. To turn it off:
systemctl disable --now <name>-updater.path (later installs and upgrades leave it off).
EOF
}

# Stop with an error. In a dry run a failed check is recorded and the run goes on, so one dry run
# shows everything wrong with the server.
fail_now() { # name exit message hint
  REPORTED=1
  if [ "$JSON" = 1 ]; then
    printf '{"ok":false,"error":{"code":"%s","message":"%s","hint":"%s"}}\n' \
      "$(json_str "$1")" "$(json_str "$3")" "$(json_str "$4")"
  fi
  say "error: $3"
  say "  $4"
  exit "$2"
}
check_fail() { # name exit message hint
  if [ "$DRY_RUN" = 1 ]; then
    FAILS="${FAILS}${FAILS:+
}$1|$2|$3|$4"
    say "FAIL  $1: $3"
    say "      $4"
  else
    fail_now "$1" "$2" "$3" "$4"
  fi
}
ok() { say "ok    $*"; }

# ----------------------------------------------------------------------------------------------------------
# One run at a time, and what is said when a run stops without saying why
# ----------------------------------------------------------------------------------------------------------
# A real run takes a lock: a directory beside the install directory holding the process number (mkdir is atomic in
# POSIX sh; flock is not POSIX). A lock whose process is gone is stale and is replaced. A dry run takes no lock: it
# changes nothing, so it cannot collide with a real run, and it must be able to report while one is going; it says so
# when it sees one. The lock is released by on_exit on every way out, signals included.
lock_holder() { # prints the process number in the lock, when it is alive
  h="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
  if [ -n "$h" ] && kill -0 "$h" 2>/dev/null; then printf '%s' "$h"; fi
}
take_lock() {
  LOCK_DIR="${INSTALL_DIR}.lock"
  mkdir -p "$(dirname "$LOCK_DIR")" 2>/dev/null || true
  waited=0
  while ! mkdir "$LOCK_DIR" 2>/dev/null; do
    h="$(lock_holder)"
    if [ -n "$h" ]; then
      fail_now install_running $EX_BUSY "Another run of this installer is already going (process $h)." \
        "Wait for it to finish (its output file shows how far it is), then run this again if you still need to. If you know nothing is running, remove the folder $LOCK_DIR and run this again."
    fi
    # No live holder: either its owner died (stale), or it has just made the folder and not written its number yet.
    if [ -z "$(cat "$LOCK_DIR/pid" 2>/dev/null || true)" ] && [ "$waited" -lt 3 ]; then waited=$((waited + 1)); sleep 1; continue; fi
    rm -rf "$LOCK_DIR"
  done
  printf '%s\n' "$$" > "$LOCK_DIR/pid"
  LOCK_HELD=1
}
note_running_install() { # dry run: say so when a real run is going
  LOCK_DIR="${INSTALL_DIR}.lock"
  h="$(lock_holder)"
  if [ -n "$h" ]; then warn "another run of this installer is going (process $h). This dry run may report a half-finished state."; fi
  LOCK_DIR=""
}
on_exit() {
  rc=$?
  trap - EXIT
  if [ "$UP_SWITCHING" = 1 ] && [ "$rc" -ne 0 ]; then
    # An upgrade that had begun replacing things stopped without rolling back: a signal (Ctrl-C, a dropped SSH session) or a command no check
    # expected to fail. Left like that the new server stays, half started, and the next run would take it for the old one. So the old version
    # is put back here, as after a failed health check, while the lock is still held. In a subshell, because roll_back ends by exiting.
    trap '' INT TERM HUP PIPE
    # The terminal may be gone (that is what HUP and a broken pipe mean): then what is said from here on goes to a file.
    say "The upgrade stopped half way (status $rc)." || exec 2>>"$INSTALL_DIR/upgrade-interrupted.log"
    ( roll_back "it was interrupted or stopped unexpectedly, status $rc" ) || rc=$?
    REPORTED=1
  fi
  if [ "$LOCK_HELD" = 1 ]; then rm -rf "$LOCK_DIR"; LOCK_HELD=0; fi
  if [ -n "$FETCH_DIR" ]; then rm -rf "$FETCH_DIR"; fi
  if [ "$rc" -ne 0 ] && [ "$REPORTED" = 0 ]; then
    # Something failed that no check expected (a command under set -e), or the run was interrupted.
    if [ "$JSON" = 1 ]; then
      printf '{"ok":false,"error":{"code":"unexpected","message":"The installer stopped unexpectedly (status %s).","hint":"Read the messages above it on stderr, fix the cause, and run it again: it is safe to repeat."}}\n' "$rc"
    fi
    say "error: the installer stopped unexpectedly (status $rc)."
    say "  Read the messages above it, fix the cause, and run it again: it is safe to repeat. Nothing it had finished is undone, and it keeps the database password and the key."
    exit 1
  fi
  if [ "$rc" -ne 0 ] && [ "$UPGRADING" = 1 ] && [ "$DRY_RUN" = 0 ]; then
    case "$rc" in
      "$EX_ROLLED_BACK"|"$EX_ROLLBACK_FAILED") ;;   # the rollback said what state the server is in, and what to do
      *) if [ "$UP_SWITCHING" = 0 ]; then say "The upgrade stopped before it replaced anything: the old server is still running. Running the same upgrade again is safe."
         else say "error: the upgrade stopped half way, and putting the old version back stopped too (status $rc). Check 'docker ps' and 'docker logs ${SERVER}'. Running the same upgrade again keeps the way back this one saved (${UP_MARK} names it)."; fi ;;
    esac
  elif [ "$rc" -ne 0 ] && [ "$DRY_RUN" = 0 ] && [ -f "${ENV_FILE:-/nonexistent}" ]; then
    say "The install stopped part way. Run it again with the same flags: it keeps what was made and does the rest."
  fi
  exit "$rc"
}

# ----------------------------------------------------------------------------------------------------------
# Small helpers
# ----------------------------------------------------------------------------------------------------------
have() { command -v "$1" >/dev/null 2>&1; }
# A value that goes into the env file: docker compose reads it back, and a space, a quote, a backslash or a $ would change it.
plain_value() { case "$1" in *[[:space:]]*|*\"*|*\'*|*\\*|*\$*) return 1 ;; esac; }
run() { "$@" </dev/null >&2; }   # a child command: stdout to stderr, never reads stdin

env_get() { # key  (from the existing env file)
  [ -f "$ENV_FILE" ] || return 0
  # shortcut: an env file written before the rename to Nomad Basecamp saves its keys as ND_<name>; read those when the CAMP_<name>
  # key is missing (this run rewrites the file with the new keys). Drop it once every install has been run through this version.
  env_v="$(sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1)"
  [ -n "$env_v" ] || env_v="$(sed -n "s/^ND_${1#CAMP_}=//p" "$ENV_FILE" | tail -n 1)"
  printf '%s\n' "$env_v"
}
# A setting that tests override through CAMP_INSTALL_* and that is saved in the env file. Nothing given: the saved value
# wins, then the default, so a re-run does not quietly put the default back. A different value given for an existing
# install is refused: applying it would recreate containers on another range, port or name while the old ones run.
# "Installed" means the server has started at least once (the marker is written when it first answers) or its container
# exists. A run that stopped before that, for example on a range that clashes with another Docker network, saved its
# settings but never ran anything on them, so a retry may change them: that is the documented way out of exit 22.
install_started() { [ -f "$INSTALL_DIR/.started" ] || { have docker && docker inspect "$(env_get CAMP_NAME)-server" </dev/null >/dev/null 2>&1; }; }
settle() { # label variable given default env-key  (sets SETTLED)
  saved="$(env_get "$5")"
  if [ -n "$3" ] && [ -n "$saved" ] && [ "$3" != "$saved" ]; then
    if install_started; then
      fail_now usage $EX_USAGE "This server is already installed with $1 $saved, not $3." \
        "Run it without setting $2. To change it: stop the containers (docker compose -p $(env_get CAMP_NAME) --env-file $ENV_FILE down; the data volumes are kept), edit $5 in $ENV_FILE, and run this again."
    fi
    say "note: an earlier run saved $1 $saved but never started the server, so $3 replaces it."
  fi
  SETTLED="${3:-${saved:-$4}}"
}
settle_saved_settings() {
  settle "the name prefix" CAMP_INSTALL_NAME "${CAMP_INSTALL_NAME:-}" nomad CAMP_NAME; NAME="$SETTLED"
  settle "HTTP port" CAMP_INSTALL_HTTP_PORT "${CAMP_INSTALL_HTTP_PORT:-}" 80 CAMP_HTTP_PORT; HTTP_PORT="$SETTLED"
  settle "HTTPS port" CAMP_INSTALL_HTTPS_PORT "${CAMP_INSTALL_HTTPS_PORT:-}" 443 CAMP_HTTPS_PORT; HTTPS_PORT="$SETTLED"
  settle "the private admin network range" CAMP_INSTALL_ADMIN_NET "${CAMP_INSTALL_ADMIN_NET:-}" 10.255.77 CAMP_ADMIN_NET; ADMIN_NET="$SETTLED"
  # Not refused when it differs: changing it only changes what the server does at its next start. Given wins, then saved, then true.
  PRUNE_LAYERS="${CAMP_PRUNE_IMAGE_LAYERS:-${ND_PRUNE_IMAGE_LAYERS:-$(env_get CAMP_PRUNE_IMAGE_LAYERS)}}"; PRUNE_LAYERS="${PRUNE_LAYERS:-true}"
  case "$PRUNE_LAYERS" in
    true|false) ;;
    *) fail_now usage $EX_USAGE "CAMP_PRUNE_IMAGE_LAYERS must be true or false, but it is \"$PRUNE_LAYERS\"." \
         "Set CAMP_PRUNE_IMAGE_LAYERS=false where other software shares this server's Docker, or leave it unset." ;;
  esac
  # The range each project's own app network is carved from (/24s; the firewall script below names it). Not refused when it differs: a project that has its network keeps it.
  PROJECT_POOL="${CAMP_PROJECT_NETWORK_POOL:-$(env_get CAMP_PROJECT_NETWORK_POOL)}"; PROJECT_POOL="${PROJECT_POOL:-10.201.0.0/16}"
  case "$PROJECT_POOL" in
    [0-9]*.[0-9]*.[0-9]*.[0-9]*/[0-9]|[0-9]*.[0-9]*.[0-9]*.[0-9]*/1[0-9]|[0-9]*.[0-9]*.[0-9]*.[0-9]*/2[0-4]) ;;
    *) fail_now usage $EX_USAGE "CAMP_PROJECT_NETWORK_POOL must be an IPv4 range of /24 or larger such as 10.201.0.0/16, but it is \"$PROJECT_POOL\"." \n         "Leave it unset for 10.201.0.0/16, or give a private range nothing else on this server or its network uses." ;;
  esac
  # The same for where certificates come from. Only domain mode uses it; it is saved either way, so a later move to a domain keeps it.
  TLS_ISSUER="${CAMP_TLS_ISSUER:-${ND_TLS_ISSUER:-$(env_get CAMP_TLS_ISSUER)}}"; TLS_ISSUER="${TLS_ISSUER:-acme}"
  case "$TLS_ISSUER" in
    acme|acme-staging|internal) ;;
    *) fail_now usage $EX_USAGE "CAMP_TLS_ISSUER must be acme, acme-staging or internal, but it is \"$TLS_ISSUER\"." \
         "Leave it unset for Let's Encrypt, or set acme-staging to rehearse without its rate limit, or internal for Caddy's own test authority (no DNS needed, browsers will not trust it)." ;;
  esac
}
os_get() { # key
  sed -n "s/^$1=//p" "$OS_RELEASE" 2>/dev/null | tail -n 1 | tr -d '"'
}
random_hex() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }

container_running() { [ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null || true)" = "true" ]; }
container_state() { docker inspect -f '{{.Id}} {{.State.StartedAt}}' "$1" 2>/dev/null || echo none; }

# ----------------------------------------------------------------------------------------------------------
# Arguments
# ----------------------------------------------------------------------------------------------------------
PUBLIC_URL_FLAG=""
IMAGE_FLAG=""
BUILD_FROM=""
DATA_DIR_FLAG=""
SERVER_IP_FLAG=""
ACME_EMAIL_FLAG=""
VERSION_FLAG=""   # --version: an upgrade of an installed server, or the version to install on a bare one
FETCH_DIR=""      # a piped run: where compose.yml, camp-admin and install.sh were downloaded to (removed on exit)
FORCE=0
UPGRADING=0
UP_SWITCHING=0    # an upgrade has begun replacing things and has neither finished nor been rolled back: on_exit puts the old version back

parse_args() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --dry-run) DRY_RUN=1 ;;
      --json) JSON=1 ;;
      -h|--help) usage; exit 0 ;;
      --public-url|--image|--build-from|--data-dir|--server-ip|--acme-email|--version)
        [ $# -ge 2 ] || fail_now usage $EX_USAGE "$1 needs a value." "Run install.sh --help."
        case "$1" in
          --public-url) PUBLIC_URL_FLAG="$2" ;;
          --image) IMAGE_FLAG="$2" ;;
          --build-from) BUILD_FROM="$2" ;;
          --data-dir) DATA_DIR_FLAG="$2" ;;
          --server-ip) SERVER_IP_FLAG="$2" ;;
          --acme-email) ACME_EMAIL_FLAG="$2" ;;
          --version) VERSION_FLAG="$2" ;;
        esac
        shift ;;
      --public-url=*) PUBLIC_URL_FLAG="${1#*=}" ;;
      --image=*) IMAGE_FLAG="${1#*=}" ;;
      --build-from=*) BUILD_FROM="${1#*=}" ;;
      --data-dir=*) DATA_DIR_FLAG="${1#*=}" ;;
      --server-ip=*) SERVER_IP_FLAG="${1#*=}" ;;
      --acme-email=*) ACME_EMAIL_FLAG="${1#*=}" ;;
      --version=*) VERSION_FLAG="${1#*=}" ;;
      --force) FORCE=1 ;;
      *) fail_now usage $EX_USAGE "Unknown option \"$1\"." "Run install.sh --help for the list of options." ;;
    esac
    shift
  done
  if [ -n "$IMAGE_FLAG" ] && [ -n "$BUILD_FROM" ]; then
    fail_now usage $EX_USAGE "--image and --build-from cannot be used together." "Pick one: a published image, or a local build."
  fi
  if [ -n "$BUILD_FROM" ] && [ -d "$BUILD_FROM" ]; then BUILD_FROM="$(cd "$BUILD_FROM" && pwd)"; fi
  if [ "$FORCE" = 1 ] && [ -z "$VERSION_FLAG" ]; then
    fail_now usage $EX_USAGE "--force only goes with --version." "It allows an upgrade to an older version. Run install.sh --help."
  fi
}

# --version means an upgrade when this server is installed (or --build-from points at a checkout of the new version), and an install
# of that published version when nothing is installed here: so the one-line command and a re-run of it after a part-way failure
# (the env file exists, the server never started) both install, and camp-admin upgrade (always on an installed server) upgrades.
decide_version_mode() {
  [ -n "$VERSION_FLAG" ] || return 0
  version_ok "$VERSION_FLAG" || fail_now usage $EX_USAGE "\"$VERSION_FLAG\" is not a version." "Use three numbers, for example --version 0.2.0 (a suffix such as -rc1 is allowed)."
  if [ -n "$BUILD_FROM" ] || { [ -f "$ENV_FILE" ] && install_started; }; then
    UPGRADING=1
    if [ -n "$PUBLIC_URL_FLAG$SERVER_IP_FLAG$ACME_EMAIL_FLAG" ]; then
      fail_now usage $EX_USAGE "--version upgrades the server that is installed and cannot also change its address." \
        "Leave out --public-url, --server-ip and --acme-email, or run the installer without --version to change them."
    fi
  fi
}

# ----------------------------------------------------------------------------------------------------------
# Checks
# ----------------------------------------------------------------------------------------------------------
check_root() {
  if [ "$(id -u)" != 0 ]; then
    check_fail not_root $EX_NOT_ROOT "This script must run as root." "Run it again with sudo, for example: sudo sh install.sh"
  else ok "running as root"; fi
}

check_os() {
  OS_RELEASE="${CAMP_INSTALL_OS_RELEASE:-/etc/os-release}"
  OS_ID="$(os_get ID)"; OS_VERSION="$(os_get VERSION_ID)"; OS_CODENAME="$(os_get VERSION_CODENAME)"
  case "$OS_ID:$OS_VERSION" in
    ubuntu:22.04|ubuntu:24.04|debian:12) ok "operating system ${OS_ID} ${OS_VERSION} (${OS_CODENAME})" ;;
    *) check_fail unsupported_os $EX_OS "Unsupported operating system: ${OS_ID:-unknown} ${OS_VERSION:-unknown}." \
         "Use a fresh Ubuntu 22.04, Ubuntu 24.04 or Debian 12 server." ;;
  esac
  ARCH="${CAMP_INSTALL_ARCH:-$(uname -m)}"
  case "$ARCH" in
    x86_64|amd64|aarch64|arm64) ok "architecture $ARCH" ;;
    *) check_fail unsupported_arch $EX_ARCH "Unsupported CPU architecture: $ARCH." "Use an x86-64 or arm64 server." ;;
  esac
}

check_memory() {
  mem="${CAMP_INSTALL_MEM_MB:-$(awk '/^MemTotal:/ { print int($2 / 1024) }' /proc/meminfo 2>/dev/null || true)}"
  if [ -z "$mem" ]; then
    check_fail memory_unknown $EX_MEMORY "Cannot read how much memory this server has." "Check that /proc/meminfo is readable, or use a normal Linux server."
  elif [ "$mem" -lt "$MIN_MEM_MB" ]; then
    check_fail too_little_memory $EX_MEMORY "This server has ${mem} MB of memory; the minimum is 4 GB." \
      "Use a server with at least 4 GB of memory (or add swap and a larger plan). Nothing was changed."
  else ok "memory ${mem} MB"; fi
}

free_mb() { # path: free MB on the filesystem holding the nearest existing parent
  p="$1"
  while [ ! -e "$p" ] && [ "$p" != "/" ]; do p="$(dirname "$p")"; done
  df -Pk "$p" 2>/dev/null | awk 'NR == 2 { print int($4 / 1024) }'
}
check_disk() {
  docker_root="/var/lib/docker"; [ -d "$docker_root" ] || docker_root="/var/lib"
  d1="${CAMP_INSTALL_DISK_MB:-$(free_mb "$docker_root")}"
  d2="${CAMP_INSTALL_DISK_MB:-$(free_mb "$DATA_DIR")}"
  if [ -z "$d1" ] || [ -z "$d2" ]; then
    check_fail disk_unknown $EX_DISK "Cannot read the free disk space." "Check that df works on this server."
  elif [ "$d1" -lt "$MIN_DISK_MB" ]; then
    check_fail too_little_disk $EX_DISK "Only ${d1} MB free where Docker keeps its images; the minimum is ${MIN_DISK_MB} MB." \
      "Free some space or use a bigger disk."
  elif [ "$d2" -lt "$MIN_DATA_DISK_MB" ]; then
    check_fail too_little_disk $EX_DISK "Only ${d2} MB free for the data directory ${DATA_DIR}; the minimum is ${MIN_DATA_DISK_MB} MB." \
      "Free some space or pass --data-dir on a bigger disk."
  else ok "disk ${d1} MB free for Docker, ${d2} MB free for data"; fi
}

port_in_use() { # port (decimal): is anything listening on it?
  hex="$(printf '%04X' "$1")"
  cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | awk -v want=":$hex" '$4 == "0A" && substr($2, length($2) - 3) == substr(want, 2) { found = 1 } END { exit !found }'
}
check_ports() {
  # On a re-run the ports are ours: the existing Caddy container is the one listening.
  if have docker && container_running "${NAME}-caddy"; then ok "ports ${HTTP_PORT} and ${HTTPS_PORT} are held by this install's Caddy"; return; fi
  busy=""
  for pt in "$HTTP_PORT" "$HTTPS_PORT"; do
    if port_in_use "$pt"; then busy="${busy}${busy:+ and }$pt"; fi
  done
  if [ -n "$busy" ]; then
    check_fail ports_in_use $EX_PORTS "Port ${busy} is already in use by another program." \
      "Stop whatever listens there (for example a web server: ss -ltnp 'sport = :80'), then run this again. Caddy needs ports 80 and 443."
  else ok "ports ${HTTP_PORT} and ${HTTPS_PORT} are free"; fi
}

DOCKER_PRESENT=0
docker_is_snap() {
  p="$(command -v docker)"
  case "$p" in /snap/*|/var/lib/snapd/*) return 0 ;; esac
  case "$(readlink -f "$p" 2>/dev/null || true)" in /snap/*|/usr/bin/snap|/var/lib/snapd/*) return 0 ;; esac
  have snap && snap list docker </dev/null >/dev/null 2>&1
}
check_docker() {
  if ! have docker; then
    if [ "$DRY_RUN" = 1 ]; then
      ok "Docker is not installed; it would be installed"
      plan "install Docker Engine and the compose plugin from https://download.docker.com/linux/${OS_ID} (${OS_CODENAME}, stable) with apt"
    else
      install_docker
    fi
    return
  fi
  DOCKER_PRESENT=1
  if docker_is_snap; then
    check_fail docker_snap $EX_DOCKER_SNAP "Docker on this server comes from snap." \
      "Snap's Docker cannot read /opt or bind /var/lib (its confinement), so the install would start and then fail in confusing ways. Ask the person; if no containers on this server matter, remove it (snap remove docker) and run this again: the installer then installs Docker from Docker's own apt repository."
    return
  fi
  if ! docker info </dev/null >/dev/null 2>&1; then
    if [ "$DRY_RUN" = 1 ]; then
      ok "Docker is installed but not answering; the real run would try to start it"
      plan "start the Docker service (systemctl enable --now docker)"
      return
    fi
    if have systemctl; then systemctl enable --now docker </dev/null >&2 2>&1 || true; fi
    docker info </dev/null >/dev/null 2>&1 || { check_fail docker_not_running $EX_DOCKER_INSTALL "Docker is installed but the daemon is not answering." \
      "Start it (systemctl start docker) and check 'docker info', then run this again."; return; }
  fi
  dv="$(docker version --format '{{.Server.Version}}' 2>/dev/null || true)"
  major="${dv%%.*}"
  case "$major" in ''|*[!0-9]*) major=0 ;; esac
  if [ "$major" -lt "$MIN_DOCKER_MAJOR" ]; then
    check_fail docker_too_old $EX_DOCKER_OLD "Docker ${dv:-unknown} is too old; ${MIN_DOCKER_MAJOR} or newer is needed." \
      "If Docker came from Docker's repository: apt-get install --only-upgrade docker-ce docker-ce-cli. If it came from the distribution (the docker.io package), remove it (apt-get remove docker.io) when no containers matter, and run this again: the installer then installs Docker from Docker's own repository."
  elif ! docker compose version </dev/null >/dev/null 2>&1; then
    check_fail compose_missing $EX_DOCKER_OLD "Docker ${dv} has no compose plugin." \
      "Docker's own repository has it as the package docker-compose-plugin (https://docs.docker.com/engine/install/). The distribution's docker.io has no plugin by that name (Ubuntu 24.04 calls it docker-compose-v2, Debian 12 has none): if Docker came from the distribution, remove it (apt-get remove docker.io) when no containers matter, and run this again so the installer installs Docker from Docker's repository."
  else ok "Docker ${dv} with compose"; fi
}

# A new cloud server runs cloud-init and unattended upgrades in its first minutes, and both hold apt's locks. apt-get install
# and upgrade wait for the dpkg lock when told to (-o DPkg::Lock::Timeout, checked on Ubuntu 24.04); apt-get update does
# not wait for the lists lock whatever the option says (checked too), so it is tried again here while its message says
# the lock is taken. Both give up after about ten minutes.
APT_WAIT_SECONDS=600
apt_get() { apt-get -o "DPkg::Lock::Timeout=$APT_WAIT_SECONDS" -o Acquire::Retries=3 "$@" </dev/null; }
apt_update() {
  tries=0
  while :; do
    out="$(apt_get update -y 2>&1)" && { printf '%s\n' "$out" >&2; return 0; }
    rc=$?
    printf '%s\n' "$out" >&2
    case "$out" in *"Could not get lock"*) ;; *) return "$rc" ;; esac
    tries=$((tries + 1))
    [ "$tries" -lt $((APT_WAIT_SECONDS / 10)) ] || return "$rc"
    say "waiting for another apt process to finish (try $tries of $((APT_WAIT_SECONDS / 10)))"
    sleep 10
  done
}

install_docker() {
  step "Installing Docker from Docker's official apt repository (${OS_ID} ${OS_CODENAME})"
  have apt-get || { check_fail docker_install $EX_DOCKER_INSTALL "apt-get is not available, so Docker cannot be installed here." "Install Docker Engine 24 or newer and the compose plugin yourself, then run this again."; return; }
  export DEBIAN_FRONTEND=noninteractive
  {
    apt_update &&
    apt_get install -y ca-certificates curl &&
    install -m 0755 -d /etc/apt/keyrings &&
    curl -fsSL --proto '=https' --tlsv1.2 --connect-timeout 20 --max-time 120 --retry 3 --retry-delay 2 "https://download.docker.com/linux/${OS_ID}/gpg" -o /etc/apt/keyrings/docker.asc </dev/null &&
    chmod a+r /etc/apt/keyrings/docker.asc &&
    printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/%s %s stable\n' \
      "$(dpkg --print-architecture)" "$OS_ID" "$OS_CODENAME" > /etc/apt/sources.list.d/docker.list &&
    apt_update &&
    apt_get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  } >&2 || { fail_now docker_install $EX_DOCKER_INSTALL "Installing Docker failed." \
    "Read the apt output above. It waited up to ${APT_WAIT_SECONDS} seconds for another apt process (a new server's first updates) before giving up. Fix the cause (network, a locked apt that stays locked, disk space), then run this again: it is safe to repeat."; }
  have systemctl && { systemctl enable --now docker </dev/null >&2 2>&1 || true; }
  docker info </dev/null >/dev/null 2>&1 || fail_now docker_install $EX_DOCKER_INSTALL "Docker was installed but its daemon will not start." \
    "Check 'systemctl status docker' and 'journalctl -u docker', then run this again."
  DOCKER_PRESENT=1
  ok "Docker installed"
}

# A database volume without its env file means the password is lost. Making a new password would lock the
# server out of its own data, so stop and say how to recover.
check_existing_data() {
  if [ ! -f "$ENV_FILE" ] && have docker && docker volume inspect "${NAME}_pgdata" </dev/null >/dev/null 2>&1; then
    check_fail existing_data $EX_USAGE "A database volume ${NAME}_pgdata exists but $ENV_FILE does not, so the database password is unknown."       "Restore $ENV_FILE from a backup. Only if that data is not wanted: docker compose -p ${NAME} down -v, then run this again."
  fi
}

# ----------------------------------------------------------------------------------------------------------
# Where the files come from, what to run, what address to use
# ----------------------------------------------------------------------------------------------------------
# A piped run (curl ... | sudo sh -s -- --version 0.1.0 ...): the three install files for that version, from the repository's tag, checked against the
# release's SHA256SUMS before any is used (an upgrade replaces compose.yml and camp-admin as root). Changes nothing on the server (a dry run does it too,
# and reports a failure the same way); the copy of this script is kept for camp-admin upgrade (keep_installer).
fetch_release_files() {
  FETCH_DIR="$(mktemp -d)" || fail_now files_missing $EX_FILES "Could not make a temporary folder to download the install files into." "Check that /tmp is writable, then run this again."
  fetch_url="$RAW_BASE/v$VERSION_FLAG/install"
  have curl || { check_fail files_missing $EX_FILES "curl is not installed, so compose.yml and camp-admin for version $VERSION_FLAG cannot be downloaded." "Install curl (apt-get install -y curl), then run this again."; return 0; }
  for f in compose.yml camp-admin install.sh; do
    curl -fsSL --proto '=https' --tlsv1.2 --connect-timeout 20 --max-time 60 --retry 3 --retry-delay 2 -o "$FETCH_DIR/$f" "$fetch_url/$f" </dev/null ||
      { check_fail files_missing $EX_FILES "Could not download $fetch_url/$f." "Check the version (a release v$VERSION_FLAG must exist in the repository) and that this server can reach raw.githubusercontent.com, then run this again."; return 0; }
  done
  sums_url="$RELEASE_BASE/v$VERSION_FLAG/SHA256SUMS"
  curl -fsSL --proto '=https' --tlsv1.2 --connect-timeout 20 --max-time 60 --retry 3 --retry-delay 2 -o "$FETCH_DIR/SHA256SUMS" "$sums_url" </dev/null ||
    { check_fail files_missing $EX_FILES "Could not download $sums_url, the checksums of the install files." "Check the version (the release v$VERSION_FLAG must have a SHA256SUMS attached) and that this server can reach github.com, then run this again."; return 0; }
  have sha256sum || { check_fail files_missing $EX_FILES "sha256sum is not installed, so the downloaded files cannot be checked." "Install coreutils (it is part of every Ubuntu and Debian), then run this again."; return 0; }
  # A release made with an image-digest file lists it in SHA256SUMS: then it is required and checked like the rest. An older release does not.
  sum_files="compose.yml camp-admin install.sh"; FETCH_IMAGE=""
  if awk '{ n = $2; sub(/^\*/, "", n); if (n == "image-digest") found = 1 } END { exit !found }' "$FETCH_DIR/SHA256SUMS"; then
    sum_files="$sum_files image-digest"
    curl -fsSL --proto '=https' --tlsv1.2 --connect-timeout 20 --max-time 60 --retry 3 --retry-delay 2 -o "$FETCH_DIR/image-digest" "$RELEASE_BASE/v$VERSION_FLAG/image-digest" </dev/null ||
      { check_fail files_missing $EX_FILES "Could not download $RELEASE_BASE/v$VERSION_FLAG/image-digest, which the release's SHA256SUMS lists." "Check that this server can reach github.com, then run this again."; return 0; }
  fi
  for f in $sum_files; do
    want="$(awk -v f="$f" '{ n = $2; sub(/^\*/, "", n); if (n == f) print $1 }' "$FETCH_DIR/SHA256SUMS")"
    got="$(sha256sum "$FETCH_DIR/$f" | awk '{ print $1 }')"
    [ -n "$want" ] && [ "$want" = "$got" ] ||
      { check_fail files_checksum $EX_FILES "The downloaded $f does not match the release's SHA256SUMS (expected ${want:-no entry}, got $got)." "Nothing was changed. Run this again; if it keeps failing, do not use these files: the download may have been tampered with or the release is incomplete."; return 0; }
  done
  SRC_COMPOSE="$FETCH_DIR/compose.yml"; SRC_ADMIN="$FETCH_DIR/camp-admin"
  ok "downloaded compose.yml, camp-admin and install.sh for version $VERSION_FLAG from $fetch_url and checked them against $sums_url"
  if [ -f "$FETCH_DIR/image-digest" ]; then
    FETCH_IMAGE="$(sed -n 1p "$FETCH_DIR/image-digest")"; hex="${FETCH_IMAGE#"$PUBLISHED_IMAGE"@sha256:}"
    case "$hex" in
      *[!0-9a-f]*|'') hex="" ;;
    esac
    { [ "$FETCH_IMAGE" = "$PUBLISHED_IMAGE@sha256:$hex" ] && [ "${#hex}" -eq 64 ]; } ||
      { FETCH_IMAGE=""; check_fail files_checksum $EX_FILES "The release's image-digest file does not hold $PUBLISHED_IMAGE@sha256:<64 hex digits>." "Nothing was changed. Do not use this release's files; tell the maintainers."; return 0; }
    ok "the server image is pinned by digest: $FETCH_IMAGE (listed in the release's SHA256SUMS)"
  else
    warn "release v$VERSION_FLAG has no image-digest file (it was made before releases pinned the image), so the image is pulled by its tag, $PUBLISHED_IMAGE:$VERSION_FLAG, which is not checked against anything."
  fi
}

resolve_sources() {
  HERE=""
  # Run as `curl ... | sh`, $0 is "sh", not a file: then the files come from --build-from, or are downloaded for --version.
  if [ -f "$0" ]; then HERE="$(cd "$(dirname "$0")" && pwd)"; fi
  SRC_COMPOSE=""; SRC_ADMIN=""
  for d in "$HERE" "${BUILD_FROM:+$BUILD_FROM/install}"; do
    [ -n "$d" ] || continue
    if [ -z "$SRC_COMPOSE" ] && [ -f "$d/compose.yml" ]; then SRC_COMPOSE="$d/compose.yml"; fi
    if [ -z "$SRC_ADMIN" ] && [ -f "$d/camp-admin" ]; then SRC_ADMIN="$d/camp-admin"; fi
  done
  if { [ -z "$SRC_COMPOSE" ] || [ -z "$SRC_ADMIN" ]; } && [ -z "$HERE" ] && [ -n "$VERSION_FLAG" ]; then fetch_release_files; fi
  if [ -z "$SRC_COMPOSE" ] || [ -z "$SRC_ADMIN" ]; then
    check_fail files_missing $EX_FILES "compose.yml and camp-admin were not found next to this script${BUILD_FROM:+ or in $BUILD_FROM/install}." \
      "Run install.sh from a copy of the install/ folder (it holds install.sh, compose.yml and camp-admin), or piped from curl with --version <v>, which downloads them."
  else ok "install files found in $(dirname "$SRC_COMPOSE")"; fi

  # The image: a flag wins, then what the last install used, then the built-in default.
  IMAGE="$(env_get CAMP_IMAGE)"
  IMAGE_MODE="reuse"
  if [ -n "$IMAGE_FLAG" ]; then IMAGE="$IMAGE_FLAG"; IMAGE_MODE="pull"
  elif [ -n "$BUILD_FROM" ]; then
    IMAGE="nomad-server:local"; IMAGE_MODE="build"
    if [ ! -f "$BUILD_FROM/apps/server/Dockerfile" ]; then
      check_fail files_missing $EX_FILES "$BUILD_FROM/apps/server/Dockerfile does not exist." "--build-from must point at a checkout of the Nomad Basecamp source."
    fi
  elif [ -n "$VERSION_FLAG" ]; then IMAGE="${FETCH_IMAGE:-$PUBLISHED_IMAGE:$VERSION_FLAG}"; IMAGE_MODE="pull"
  elif [ -z "$IMAGE" ] && [ -n "$DEFAULT_IMAGE" ]; then IMAGE="$DEFAULT_IMAGE"; IMAGE_MODE="pull"
  fi
  if [ -z "$IMAGE" ]; then
    check_fail no_image $EX_NO_IMAGE "No server image to use: no version or image was given." \
      "Pass --version <version> for a published release, --image <reference> for another image, or --build-from <path to a checkout> to build it here."
  elif ! plain_value "$IMAGE"; then
    check_fail usage $EX_USAGE "The image name \"$IMAGE\" has a space, a quote, a backslash or a dollar sign, which the env file cannot hold." \
      "Give the image as one plain reference, for example --image ghcr.io/example/nomad-server:0.1.0."
  else ok "server image: ${IMAGE} (${IMAGE_MODE})"; fi
}

private_ip() { case "$1" in 10.*|192.168.*|127.*|169.254.*|172.1[6-9].*|172.2[0-9].*|172.3[0-1].*|100.6[4-9].*|100.[7-9][0-9].*|100.1[0-2][0-9].*) return 0 ;; *) return 1 ;; esac; }

ipv4_ok() { # a.b.c.d, each part 0 to 255, nothing else
  case "$1" in ''|*[!0-9.]*|.*|*.|*..*) return 1 ;; esac
  old_ifs="$IFS"; IFS=.; set -f
  # shellcheck disable=SC2086  # split on the dots on purpose; globbing is off
  set -- $1
  IFS="$old_ifs"; set +f
  [ $# -eq 4 ] || return 1
  for part in "$@"; do [ "${#part}" -le 3 ] && [ "$part" -le 255 ] || return 1; done
}

resolve_public_url() {
  PUBLIC_URL="$PUBLIC_URL_FLAG"
  [ -n "$PUBLIC_URL" ] || PUBLIC_URL="$(env_get CAMP_PUBLIC_BASE_URL)"
  if [ -z "$PUBLIC_URL" ]; then
    addr="$(default_route_address)"
    if [ -z "$addr" ]; then
      check_fail no_address $EX_NO_ADDRESS "Cannot work out this server's address." "Pass the address people will use, for example --public-url http://203.0.113.7"
      PUBLIC_URL="http://unknown"
    else
      PUBLIC_URL="http://$addr"
      if private_ip "$addr"; then
        warn "the address found, $addr, is a private one. If this server sits behind NAT (many clouds do), run again with --public-url https://<its public address>."
      fi
    fi
  fi
  case "$PUBLIC_URL" in
    http://*|https://*) ;;
    *) check_fail usage $EX_USAGE "--public-url must start with http:// or https://, but it is \"$PUBLIC_URL\"." "Example: --public-url http://203.0.113.7"; PUBLIC_URL="http://unknown" ;;
  esac
  PUBLIC_URL="${PUBLIC_URL%/}"
  SCHEME="${PUBLIC_URL%%://*}"
  PUBLIC_HOST="${PUBLIC_URL#*://}"; PUBLIC_HOST="${PUBLIC_HOST%%[/?#]*}"
  # The form is the mode (see the settings in docs/agents/INSTALL.md, section 3):
  #   https://<IPv4>    IP mode with HTTPS (IP_TLS=1): a certificate for the address, apps at https://<app>-<project>.<ip with dashes>.sslip.io.
  #                     This is the default for a server with no domain.
  #   http://<IPv4>     IP mode, plain HTTP on purpose (IP_PLAIN=1, saved so a re-run keeps it) when given with --public-url. From the
  #                     saved URL of an install made before HTTPS, or of one that fell back to http, it means the default: try https.
  #   https://<domain>  domain mode: HTTPS with automatic certificates, apps at <app>-<project>.<domain>.
  # Not a port (the addresses the server reports carry none), not IPv6 and not http:// with a name (a domain is only supported with HTTPS).
  supported="Three forms work: https://<IPv4 address>, for example --public-url https://203.0.113.7 (the default), http://<IPv4 address> for plain HTTP, for example --public-url http://203.0.113.7, and https://<domain>, for example --public-url https://deploy.example.com. Ports and IPv6 addresses come in a later version."
  bad=""; MODE=ip; IP_TLS=0; IP_PLAIN=""; IP_FELL_BACK=0
  case "$PUBLIC_HOST" in
    \[*) bad="is an IPv6 address, which the installer does not support yet" ;;
    *:*) bad="has a port, and the addresses this version reports carry no port" ;;
    *[!0-9.]*) ;;
    *) ipv4_ok "$PUBLIC_HOST" || bad="is not an IPv4 address" ;;
  esac
  case "$PUBLIC_HOST" in
    \[*|*:*) ;;
    *)
      if [ -n "$bad" ]; then :
      elif ipv4_ok "$PUBLIC_HOST"; then
        IP_TLS=1
        # An install an older version made (its env file has no CAMP_IP_PLAIN yet, and saved http://<this address>) was told to use http by
        # the flag every run passed: that is the upgrade this is, not a choice, so the flag does not keep it on http. The next run's flag is.
        old_ip_install=0
        if [ -f "$ENV_FILE" ] && ! grep -q '^CAMP_IP_PLAIN=' "$ENV_FILE" && [ "$(env_get CAMP_PUBLIC_BASE_URL)" = "http://$PUBLIC_HOST" ]; then old_ip_install=1; fi
        if [ "$SCHEME" = http ] && { [ "$(env_get CAMP_IP_PLAIN)" = 1 ] || { [ -n "$PUBLIC_URL_FLAG" ] && [ "$old_ip_install" = 0 ]; }; }; then IP_TLS=0; IP_PLAIN=1; fi
        [ "$IP_TLS" = 0 ] || SCHEME=https
      else
        MODE=domain
        PUBLIC_HOST="$(printf '%s' "$PUBLIC_HOST" | tr '[:upper:]' '[:lower:]')"
        if [ "$SCHEME" = http ]; then
          bad="is a domain name over plain http. A domain is only supported with HTTPS (browsers send people to https:// anyway, and always for .dev names), so use https://$PUBLIC_HOST"
        elif ! domain_ok "$PUBLIC_HOST"; then
          bad="is not a usable domain name (lower-case letters, digits and hyphens in labels of at most 63 characters, at least two labels, 189 characters at most; an internationalised name must be given in its xn-- form)"
        fi
      fi ;;
  esac
  if [ -n "$bad" ]; then
    check_fail usage $EX_USAGE "The public address \"$PUBLIC_URL\" ${bad}." "$supported"
    PUBLIC_URL="http://unknown"; PUBLIC_HOST="unknown"; MODE=ip; IP_TLS=0; IP_PLAIN=""
  else
    PUBLIC_URL="${SCHEME}://${PUBLIC_HOST}"
  fi
  if [ "$IP_TLS" = 1 ]; then ok "public address: ${PUBLIC_URL} (ip mode, with a certificate for the address)"
  else ok "public address: ${PUBLIC_URL} (${MODE} mode)"; fi
}

# A DNS name: lower-case letters, digits and hyphens, labels of 1 to 63 characters that neither start nor end with a hyphen, at
# least two labels, and at most 189 characters so that an app's label of up to 63 characters and a dot fit in front (253 in all).
domain_ok() {
  [ "${#1}" -le 189 ] || return 1
  case "$1" in *.*) ;; *) return 1 ;; esac
  case "$1" in *[!a-z0-9.-]*|.*|*.|*..*|-*|*.-*|*-.*|*-) return 1 ;; esac
  old_ifs="$IFS"; IFS=.; set -f
  # shellcheck disable=SC2086  # split on the dots on purpose; globbing is off
  set -- $1
  IFS="$old_ifs"; set +f
  for label in "$@"; do [ "${#label}" -le 63 ] || return 1; done
}

default_route_address() { # this server's address on its default route; nothing is sent
  addr=""
  if have ip; then addr="$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n 1)"; fi
  if [ -z "$addr" ] && have hostname; then addr="$(hostname -I 2>/dev/null | awk '{ print $1 }')"; fi
  printf '%s' "$addr"
}

# What the mode needs besides the public URL. IP mode: nothing (and the domain-only flags are refused, not ignored, so a typo
# does not look like it worked). Domain mode: this server's public IPv4 address, which both DNS records must point at, and an
# optional contact address for the certificate authority. Both are saved and may change on any run.
resolve_mode_settings() {
  SERVER_IP=""; ACME_EMAIL=""; DNS_CHECK=""
  if [ "$MODE" = ip ]; then
    [ -z "$SERVER_IP_FLAG" ] || check_fail usage $EX_USAGE "--server-ip is for a domain install (--public-url https://<domain>), and this one is by IP address." "Leave it out: the address in --public-url is this server's address."
    [ -z "$ACME_EMAIL_FLAG" ] || check_fail usage $EX_USAGE "--acme-email is for a domain install (--public-url https://<domain>), and this one is by IP address." "Leave it out."
    APPS_ADDRESS="http://<app>-<project>[-<hash>].$(printf '%s' "$PUBLIC_HOST" | tr . -).sslip.io"
    [ "$IP_TLS" = 0 ] || APPS_ADDRESS="https://${APPS_ADDRESS#http://}"
    return
  fi
  APPS_ADDRESS="https://<app>-<project>[-<hash>].${PUBLIC_HOST}"
  SERVER_IP="${SERVER_IP_FLAG:-$(env_get CAMP_SERVER_IP)}"
  if [ -z "$SERVER_IP" ]; then
    addr="$(default_route_address)"
    if [ -z "$addr" ] || private_ip "$addr"; then
      check_fail no_address $EX_NO_ADDRESS "Cannot tell this server's public IPv4 address${addr:+: the address on its default route, $addr, is a private one (this server is behind NAT)}." \
        "Pass it with --server-ip <IPv4 address>: the public address from the cloud provider's console. Both DNS records must point at it."
      SERVER_IP="0.0.0.0"
    else SERVER_IP="$addr"; fi
  fi
  ipv4_ok "$SERVER_IP" || { check_fail usage $EX_USAGE "--server-ip \"$SERVER_IP\" is not an IPv4 address." "Example: --server-ip 203.0.113.7"; SERVER_IP="0.0.0.0"; }
  ACME_EMAIL="${ACME_EMAIL_FLAG:-$(env_get CAMP_ACME_EMAIL)}"
  if [ -n "$ACME_EMAIL" ]; then
    case "$ACME_EMAIL" in
      *@*.*) plain_value "$ACME_EMAIL" || { check_fail usage $EX_USAGE "--acme-email \"$ACME_EMAIL\" has a space, a quote, a backslash or a dollar sign." "Example: --acme-email ops@example.com"; ACME_EMAIL=""; } ;;
      *) check_fail usage $EX_USAGE "--acme-email \"$ACME_EMAIL\" is not an email address." "Example: --acme-email ops@example.com"; ACME_EMAIL="" ;;
    esac
  fi
  ok "domain mode: $PUBLIC_HOST and *.$PUBLIC_HOST must point at $SERVER_IP; certificates from $TLS_ISSUER${ACME_EMAIL:+, contact $ACME_EMAIL}"
}

# The IPv4 (or, with "6", the IPv6) addresses a name has, one per line, as this server's resolver sees them. The test override
# is a file of "<address> <name>" lines.
resolve_addresses() { # name [6]
  if [ -n "${CAMP_INSTALL_HOSTS:-}" ]; then
    if [ "${2:-4}" = 6 ]; then awk -v n="$1" '$2 == n && $1 ~ /:/ { print $1 }' "$CAMP_INSTALL_HOSTS" 2>/dev/null
    else awk -v n="$1" '$2 == n && $1 !~ /:/ { print $1 }' "$CAMP_INSTALL_HOSTS" 2>/dev/null; fi
    return 0
  fi
  if [ "${2:-4}" = 6 ]; then getent ahostsv6 "$1" </dev/null 2>/dev/null | awk '$1 !~ /^::ffff:/ { print $1 }' | sort -u
  else getent ahostsv4 "$1" </dev/null 2>/dev/null | awk '{ print $1 }' | sort -u; fi
}

# What is wrong with one name's record, in words, or nothing when it points only at this server.
dns_problem() { # name
  got="$(resolve_addresses "$1" | tr '\n' ' ' | sed 's/ $//')"
  if [ -z "$got" ]; then printf '%s has no A record' "$1"
  elif [ "$got" != "$SERVER_IP" ]; then printf '%s resolves to %s, not to %s' "$1" "$got" "$SERVER_IP"
  fi
}

# Before anything is changed: the certificate authority will ask the internet for these names, so they must lead here. Two
# records: the dashboard's name, and a wildcard for the apps (one name under it is checked: no app can have this label).
check_dns() {
  [ "$MODE" = domain ] || return 0
  if [ "$TLS_ISSUER" = internal ]; then
    DNS_CHECK=skipped
    ok "DNS check skipped: CAMP_TLS_ISSUER=internal makes certificates without a certificate authority, so nothing here proves $PUBLIC_HOST reaches this server"
    return
  fi
  if [ -z "${CAMP_INSTALL_HOSTS:-}" ] && ! have getent; then
    check_fail dns $EX_DNS "Cannot check DNS: this server has no getent command." "Install libc-bin (it is part of every Ubuntu and Debian), then run this again."
    return
  fi
  probe="nd-dns-check.${PUBLIC_HOST}"
  p1="$(dns_problem "$PUBLIC_HOST")"; p2="$(dns_problem "$probe")"
  if [ -n "$p1" ] || [ -n "$p2" ]; then
    check_fail dns $EX_DNS "The domain does not lead to this server (${SERVER_IP}), so no certificate can be issued: ${p1}${p1:+${p2:+; }}${p2:+${p2} (the wildcard record *.${PUBLIC_HOST} is missing or wrong; ${probe} is a name under it)}." \
      "At the DNS provider, create two A records pointing at ${SERVER_IP}: ${PUBLIC_HOST} and *.${PUBLIC_HOST} (the wildcard, for the apps). Make them DNS only: a proxied ('orange cloud') record answers with the provider's address and the certificate authority never reaches this server. Remove any AAAA record that does not point here. Wait for the records to be visible (a name asked about before it existed can be remembered as missing for up to an hour), then run this again. Nothing was changed."
    return
  fi
  for n in "$PUBLIC_HOST" "$probe"; do
    v6="$(resolve_addresses "$n" 6 | tr '\n' ' ' | sed 's/ $//')"
    [ -z "$v6" ] || warn "$n also has an IPv6 address ($v6). The certificate authority tries IPv6 first: it must lead to this server too, or be removed."
  done
  DNS_CHECK=passed
  ok "DNS: $PUBLIC_HOST and *.$PUBLIC_HOST (checked with $probe) point at $SERVER_IP"
}

resolve_data_dir() {
  existing="$(env_get CAMP_DATA_DIR)"
  DATA_DIR="${DATA_DIR_FLAG:-${existing:-$DEFAULT_DATA_DIR}}"
  case "$DATA_DIR" in
    /*) ;;
    *) fail_now usage $EX_USAGE "--data-dir must be an absolute path, but it is \"$DATA_DIR\"." "Example: --data-dir /srv/nomad" ;;
  esac
  DATA_DIR="${DATA_DIR%/}"
  plain_value "$DATA_DIR" || fail_now usage $EX_USAGE "--data-dir \"$DATA_DIR\" has a space, a quote, a backslash or a dollar sign, which the env file cannot hold." \
    "Use a plain path, for example --data-dir /srv/nomad."
  if [ -n "$existing" ] && [ "$existing" != "$DATA_DIR" ]; then
    fail_now usage $EX_USAGE "This server is already installed with data in $existing, not $DATA_DIR." \
      "Run it without --data-dir. To move the data, stop the containers, move the directory, edit CAMP_DATA_DIR in $ENV_FILE, and run this again."
  fi
  KEY_FILE="$DATA_DIR/secrets/secret.key"
}

# ----------------------------------------------------------------------------------------------------------
# Doing it
# ----------------------------------------------------------------------------------------------------------
compose() { docker compose -p "$NAME" --env-file "$ENV_FILE" -f "$INSTALL_DIR/compose.yml" "$@" </dev/null >&2; }

# ---- The automatic builder's confinement (task 1.52; the reasoning is in docs/builder-confinement.md) ----
# Three host-side parts the server cannot do for itself: an AppArmor profile for the builder container, its own Docker
# network with a fixed interface name, and firewall rules for that interface. The seccomp profile needs nothing here:
# the server passes it to Docker with each build.
BUILDER_APPARMOR=""   # the profile's name once loaded; empty when this host has no AppArmor
builder_apparmor_on() { [ "$(cat /sys/module/apparmor/parameters/enabled 2>/dev/null || true)" = Y ]; }
# Docker's own default profile (docker-default) with one difference: `deny mount` becomes `mount` and `pivot_root`,
# which rootless BuildKit needs inside the user namespace it creates. Everything else docker-default denies stays denied.
install_builder_apparmor() {
  [ "${CAMP_INSTALL_BUILDER_HOST_RULES:-}" != skip ] || return 0
  builder_apparmor_on || { ok "AppArmor is not active on this server: the builder keeps Docker's default confinement"; return 0; }
  have apparmor_parser || fail_now builder_apparmor $EX_START "AppArmor is active but apparmor_parser is not installed, so the builder's profile cannot be loaded." \
    "Install it (apt-get install apparmor), then run this again."
  profile="/etc/apparmor.d/${NAME}-builder"
  sed "s/@NAME@/${NAME}-builder/" > "$profile.new" <<'EOF'
abi <abi/3.0>,
#include <tunables/global>

profile @NAME@ flags=(attach_disconnected,mediate_deleted) {
  #include <abstractions/base>

  network,
  deny network ax25,
  deny network ipx,
  deny network appletalk,
  deny network netrom,
  deny network rose,
  deny network econet,
  deny network atmsvc,
  deny network irda,
  deny network wanpipe,
  deny network isdn,
  deny network caif,
  deny network alg,
  deny network vsock,
  capability,
  file,
  umount,

  deny @{PROC}/* w,
  deny @{PROC}/{[^1-9/],[^1-9/][^0-9/],[^1-9s/][^0-9y/][^0-9s/],[^1-9/][^0-9/][^0-9/][^0-9/]*}/** w,
  deny @{PROC}/sys/[^k]** w,
  deny @{PROC}/sys/kernel/{?,??,[^s][^h][^m]**} w,
  deny @{PROC}/sysrq-trigger rwklx,
  deny @{PROC}/kcore rwklx,

  # The one change from docker-default (which has "deny mount,"): rootless BuildKit mounts inside its own user namespace.
  mount,
  pivot_root,

  deny /sys/[^f]*/** wklx,
  deny /sys/f[^s]*/** wklx,
  deny /sys/fs/[^c]*/** wklx,
  deny /sys/fs/c[^g]*/** wklx,
  deny /sys/fs/cg[^r]*/** wklx,
  deny /sys/firmware/** rwklx,
  deny /sys/devices/virtual/powercap/** rwklx,
  deny /sys/kernel/security/** rwklx,

  signal (receive) peer=unconfined,
  signal (receive) peer=runc,
  signal (receive) peer=crun,
  signal (send,receive) peer=@NAME@,
  ptrace (trace,tracedby,read,readby) peer=@NAME@,
}
EOF
  mv "$profile.new" "$profile"
  run apparmor_parser -r -W "$profile" ||
    fail_now builder_apparmor $EX_START "AppArmor refused the builder's profile ($profile)." "Read the output above, then run this again."
  BUILDER_APPARMOR="${NAME}-builder"
  ok "AppArmor profile ${BUILDER_APPARMOR} loaded"
}

# The builder's network: its own bridge, so a build step cannot reach the database, the server's API or Caddy's admin
# address (Docker keeps separate bridges apart). The interface name must match builderBridgeName() in
# apps/server/src/build/railpack.ts, because the firewall rules below name it.
create_builder_network() {
  if docker network inspect "$BUILD_NET" </dev/null >/dev/null 2>&1; then ok "network ${BUILD_NET} exists"; return 0; fi
  run docker network create --label "com.nomad-deploy.managed=true" -o "com.docker.network.bridge.name=${BUILD_BR}" "$BUILD_NET" ||
    fail_now start $EX_START "Could not create the Docker network ${BUILD_NET}." "Check 'docker network ls', then run this again."
  ok "network ${BUILD_NET} created"
}

# What a Docker network cannot do: a build step reaches the cloud provider's metadata address (169.254.169.254, which hands
# out credentials) and the host's own listening ports through the bridge's gateway. Rules for the builder's interface
# only (other containers are not touched): drop traffic to the link-local range and to the private ranges 10/8, 172.16/12 and
# 192.168/16 except the build network's own subnet (DOCKER-USER, which Docker never flushes; task 1.54),
# and drop everything the builder sends to the host itself (INPUT). Replies to the builder's own connections are not INPUT.
# One thing for the apps too: what the project networks (and the shared apps network) send to the link-local range is dropped, so an app cannot
# read the cloud's metadata (user-data, and on some clouds credentials). Nothing else of theirs is touched: the internet, Caddy, their databases and the server's API.
# An upgrade runs this again (upgrade_main), which is how a rule added here reaches a server that is already installed.
# CAMP_INSTALL_BUILDER_HOST_RULES=skip leaves them and the AppArmor profile out (the install tests, which run this script inside a container).
install_builder_firewall() {
  if [ "${CAMP_INSTALL_BUILDER_HOST_RULES:-}" = skip ]; then warn "CAMP_INSTALL_BUILDER_HOST_RULES=skip: builds and apps on this server can reach the cloud metadata address, and builds the server's own ports"; return 0; fi
  have iptables || fail_now builder_firewall $EX_START "iptables is not installed, so the builder cannot be walled off from the cloud metadata address." \
    "Install it (apt-get install iptables), then run this again."
  fw="$INSTALL_DIR/builder-firewall.sh"
  cat > "$fw.new" <<EOF
#!/bin/sh
# Written by install.sh, run again at every boot by ${NAME}-builder-firewall.service. Safe to run twice.
set -eu
BR=${BUILD_BR}
# iptables -C exits 1 when the rule is missing; anything else (the ruleset changed under it while Docker starts) is asked again, so a
# rule that is there is not added twice.
rule() {
  chain=\$1; shift; tries=0
  while :; do
    iptables -w -C "\$chain" "\$@" 2>/dev/null && return 0
    [ \$? -ne 1 ] && [ \$tries -lt 5 ] || break
    tries=\$((tries + 1)); sleep 1
  done
  iptables -w -I "\$chain" 1 "\$@"
}
# The build network's own IPv4 subnet is the one private range a build may reach (task 1.54).
NET=\$(docker network inspect ${BUILD_NET} -f '{{range .IPAM.Config}}{{println .Subnet}}{{end}}' | grep -m1 '\.') || NET=
[ -n "\$NET" ] || { echo "cannot read the subnet of ${BUILD_NET}" >&2; exit 1; }
# Each rule goes in at the top, so the last one added (the subnet's RETURN) ends up first.
rule DOCKER-USER -i "\$BR" -d 169.254.0.0/16 -j DROP
rule DOCKER-USER -i "\$BR" -d 192.168.0.0/16 -j DROP
rule DOCKER-USER -i "\$BR" -d 172.16.0.0/12 -j DROP
rule DOCKER-USER -i "\$BR" -d 10.0.0.0/8 -j DROP
rule DOCKER-USER -i "\$BR" -d 100.64.0.0/10 -j DROP
# This server's own web entrance, as anyone on the internet reaches it: a connection a build made to ports 80 or 443 that Docker
# forwarded to a published port (Caddy). Without it a build cannot fetch from another app on the same server (its content API, say).
rule DOCKER-USER -i "\$BR" -p tcp -m conntrack --ctstate DNAT -m multiport --dports 80,443 -j RETURN
rule DOCKER-USER -i "\$BR" -d "\$NET" -j RETURN
rule INPUT -i "\$BR" -j DROP
# Apps: no cloud metadata address (169.254.169.254) or anything else link-local. Their bridges have no fixed names, so the rules name the
# range every project network is carved from (${PROJECT_POOL}), which covers every app however many projects there are, and the subnet of
# ${APPS_NET} (Caddy, the server and Garage; apps of an older version until the server has moved them). DNS (port 53) stays open: on some clouds
# the resolver is at that address.
APPS=\$(docker network inspect ${APPS_NET} -f '{{range .IPAM.Config}}{{println .Subnet}}{{end}}' | grep -m1 '\.') || APPS=
[ -n "\$APPS" ] || { echo "cannot read the subnet of ${APPS_NET}" >&2; exit 1; }
for SRC in "\$APPS" ${PROJECT_POOL}; do
  rule DOCKER-USER -s "\$SRC" -d 169.254.0.0/16 -p tcp ! --dport 53 -j DROP
  rule DOCKER-USER -s "\$SRC" -d 169.254.0.0/16 -p udp ! --dport 53 -j DROP
done
EOF
  chmod 755 "$fw.new"; mv "$fw.new" "$fw"
  run sh "$fw" || fail_now builder_firewall $EX_START "The builder's firewall rules could not be added." \
    "Read the output above. Docker must be running with its iptables integration on (the DOCKER-USER chain must exist). Then run this again."
  if have systemctl && [ -d /run/systemd/system ]; then
    cat > "/etc/systemd/system/${NAME}-builder-firewall.service" <<EOF
[Unit]
Description=Firewall rules for the ${NAME} automatic builder's network
After=docker.service
Wants=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=$fw

[Install]
WantedBy=multi-user.target
EOF
    run systemctl daemon-reload && run systemctl enable "${NAME}-builder-firewall.service" ||
      warn "could not enable ${NAME}-builder-firewall.service: the firewall rules are in place now but will not come back after a reboot"
  else
    warn "no systemd here: the builder's firewall rules are in place now; run $fw again after every reboot"
  fi
  ok "builder firewall rules in place for ${BUILD_BR}, and apps cannot reach the cloud metadata address"
}

# ---- Updates asked for from the dashboard ----
# The server runs in a container and cannot replace itself, so a runner on this host does it. The server writes the file
# <data dir>/data/update/request (it sees the folder as /var/lib/nomad/update); ${NAME}-updater.path sees the file and starts
# ${NAME}-updater.service, which runs $INSTALL_DIR/updater.sh: this installer's upgrade to that published version (--version <v>, what
# camp-admin upgrade runs, and nothing else). The files in that folder are key=value lines, one per line, a value running to the end of its line:
#   updater  written here once the units are on: format=1. It tells the server that this host acts on a request.
#   request  the server's: id (letters, digits, _ and -, 64 at most), version, requested_at.
#   status   the runner's: id, version, state (running, succeeded or failed), started_at; when finished also finished_at, exit_code (the
#            installer's), code (the installer's JSON error code, when failed) and message (one line for a person).
#   log      the installer's output of the last run.
# (request.taken, result and the working copies of status and log are the runner's own: they live in <data dir>/updater, which is root's
# and outside the shared folder, because the server's root could plant a symlink in the shared one. The runner publishes status and log into
# the shared folder only as a temp file renamed over the name.) A run that never finished, because the runner was killed
# outright or the server lost power, is marked failed with code=interrupted when the runner next starts, which the path unit sees to.
# The shared folder is root's alone on the host, but the server runs as root in its container, so nothing the runner does with it trusts it.
# Every install and upgrade writes all of it again, which is how a server installed before this gets it: from the first upgrade run by an
# installer that has it. Nothing here stops a run: each problem is a warning, and camp-admin upgrade works without any of it.
write_updater_script() { # file
  {
    printf '#!/bin/sh\n# Written by install.sh, run by %s-updater.service when the dashboard asks for an update. See install_updater in install.sh.\n' "$NAME"
    printf "INSTALLER='%s'\nDIR='%s'\nWORK='%s'\n" "$INSTALL_DIR/install.sh" "$DATA_DIR/data/update" "$DATA_DIR/updater"
    cat <<'EOF'
set -eu
# DIR is shared with the server container, whose root can put a symlink anywhere in it (and in place of DIR itself). So this root script
# never opens a name in DIR for writing: it works in $WORK (root's, outside the shared folder) and publishes a finished file into DIR as a
# temp file renamed over the name, which replaces a symlink instead of following it.
if [ -L "$WORK" ] || { [ -e "$WORK" ] && { [ ! -d "$WORK" ] || [ "$(stat -c %u "$WORK")" != 0 ]; }; }; then
  echo "updater: $WORK is a link or not root's; nothing was run" >&2
  exit 1
fi
mkdir -p "$WORK" && chmod 700 "$WORK"
taken="$WORK/request.taken"
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
version_ok() { # the installer's own rule: version_ok in install.sh
  case "$1" in ''|*[!0-9A-Za-z.-]*) return 1 ;; esac
  v_core="${1%%-*}"
  case "$v_core" in *[!0-9.]*|.*|*.|*..*) return 1 ;; esac
  [ "$(printf '%s' "$v_core" | tr -cd . | wc -c | tr -d ' ')" = 2 ]
}
publish() { # name: stdin becomes $DIR/name
  [ -d "$DIR" ] && [ ! -L "$DIR" ] || return 1
  p_tmp="$(mktemp "$DIR/.$1.XXXXXX")" || return 1
  cat > "$p_tmp" && mv -fT "$p_tmp" "$DIR/$1" || { rm -f "$p_tmp"; return 1; }
}
status() { # state [exit-code error-code message]
  ( umask 077
    { printf 'id=%s\nversion=%s\nstate=%s\nstarted_at=%s\n' "$id" "$version" "$1" "$started"
      [ "$1" = running ] || printf 'finished_at=%s\nexit_code=%s\n' "$(now)" "$2"
      [ -z "${3:-}" ] || printf 'code=%s\n' "$3"
      [ -z "${4:-}" ] || printf 'message=%s\n' "$4"
    } > "$WORK/status.new" ) && publish status < "$WORK/status.new"
}

# A status that still says "running" when this starts is from a run that never finished (killed outright, or the server lost power). Nothing
# else would ever correct it, and the dashboard would wait for good. $taken is kept for as long as a run lasts, and the path unit watches
# for it too: so this is started again after such a run, and at the next boot. What that run left goes first, so this cannot repeat.
rm -rf "$taken" "$WORK/result" "$WORK/log"
if [ ! -L "$DIR/status" ] && grep -q '^state=running$' "$DIR/status" 2>/dev/null; then
  was() { sed -n "s/^$1=//p" "$DIR/status" | head -n 1; }
  id="$(was id)"; version="$(was version)"; started="$(was started_at)"
  status failed 1 interrupted "The update to version $version was interrupted before it finished: the updater was killed, or the server restarted. Check the server with camp-admin doctor, then run the update again."
  echo "update $id: marked as failed: it was interrupted before it finished" >&2
fi

# The request is taken (renamed) before anything else, so the path unit does not start this again for it and a bad request is never tried twice.
# Its values are data: each is checked against a fixed set of characters, and then only printed or passed on as one quoted argument.
[ -e "$DIR/request" ] || [ -L "$DIR/request" ] || exit 0
[ -d "$DIR" ] && [ ! -L "$DIR" ] || { echo "updater: $DIR is a link; nothing was run" >&2; exit 1; }
mv -fT "$DIR/request" "$taken"
tick=""
trap '[ -z "$tick" ] || kill "$tick" 2>/dev/null; rm -rf "$taken" "$WORK/result"' EXIT

# Exactly three lines, one each of id, version and requested_at, and nothing else.
id=""; version=""; at=""; lines=0; good=1; started="$(now)"
if [ -f "$taken" ] && [ ! -L "$taken" ] && [ "$(wc -c < "$taken")" -le 512 ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    lines=$((lines + 1))
    case "$line" in
      id=*) id="${line#id=}" ;;
      version=*) version="${line#version=}" ;;
      requested_at=*) at="${line#requested_at=}" ;;
      *) good=0 ;;
    esac
  done < "$taken"
fi
[ "$lines" = 3 ] || good=0
case "$id" in ''|*[!A-Za-z0-9_-]*) id="" ;; esac
[ "${#id}" -le 64 ] || id=""
version_ok "$version" && [ "${#version}" -le 64 ] || { version=""; good=0; }
case "$at" in *[!0-9TZ:.+-]*) good=0 ;; [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]*) ;; *) good=0 ;; esac
[ "${#at}" -le 40 ] || good=0
if [ -z "$id" ] || [ "$good" = 0 ]; then
  # Without a usable id there is nothing to tie a status to, so the last one is left as it is.
  [ -z "$id" ] || status failed 2 bad_request "The update request was not valid, so nothing was run. It must be three lines: id, version and requested_at."
  echo "refused an update request that was not valid (three lines: id, version, requested_at); nothing was run" >&2
  exit 2
fi
[ -f "$INSTALLER" ] || {
  status failed 20 files_missing "The installer $INSTALLER is not on this server, so the update could not run. Upgrade once by hand: docs/agents/INSTALL.md, section 13."
  echo "update $id: $INSTALLER is missing; nothing was run" >&2
  exit 20
}

status running
( umask 077; : > "$WORK/log"; : > "$WORK/result" )
publish log < "$WORK/log" || true
# The dashboard reads the log while the run lasts: a copy is published every few seconds.
( while sleep 2; do publish log < "$WORK/log" || true; done ) &
tick=$!
echo "update $id: upgrading to version $version; the output is in $DIR/log" >&2
# A stop (systemctl stop, a shutdown) reaches the installer too, and it puts the old version back before it exits. This script must outlive
# it to write how it ended. A handler, not '': an ignored signal would be passed on, and the installer could not catch it.
trap : INT TERM HUP
rc=0
sh "$INSTALLER" --json --version "$version" </dev/null >>"$WORK/result" 2>>"$WORK/log" || rc=$?
kill "$tick" 2>/dev/null || true; tick=""
result="$(tail -n 1 "$WORK/result")"
cat "$WORK/result" >> "$WORK/log"
publish log < "$WORK/log" || true
if [ "$rc" = 0 ]; then
  status succeeded 0 "" "The server is now version $version."
else
  # The installer's one JSON line: {"ok":false,"error":{"code":"...","message":"...","hint":"..."},...}, with \" and \\ in the message.
  code="$(printf '%s\n' "$result" | sed -n 's/^{"ok":false,"error":{"code":"\([a-z_]*\)".*/\1/p')"
  message="$(printf '%s\n' "$result" | sed -n 's/^{"ok":false,"error":{"code":"[a-z_]*","message":"\([^"\\]*\(\\.[^"\\]*\)*\)".*/\1/p' | sed 's/\\\(.\)/\1/g')"
  if [ -z "$message" ] && [ "$rc" = 34 ]; then message="The update to version $version failed, and the old version is running again."; fi
  [ -n "$message" ] || message="The update to version $version stopped without saying why (exit code $rc). The log has what it did."
  status failed "$rc" "$code" "$message"
fi
echo "update $id: finished with exit code $rc" >&2
exit "$rc"
EOF
  } > "$1"
}
write_updater_units() {
  cat > "/etc/systemd/system/${NAME}-updater.path" <<EOF &&
[Unit]
Description=Watches for an update of the ${NAME} server asked for from its dashboard

[Path]
PathExists=$DATA_DIR/data/update/request
PathExists=$DATA_DIR/updater/request.taken

[Install]
WantedBy=multi-user.target
EOF
  cat > "/etc/systemd/system/${NAME}-updater.service" <<EOF
[Unit]
Description=Updates the ${NAME} server to the version its dashboard asked for
After=docker.service
Wants=docker.service

[Service]
Type=oneshot
ExecStart=$INSTALL_DIR/updater.sh
# Stopped half way, the upgrade puts the old version back before it exits (the database, then the old server): it gets the time.
TimeoutStopSec=600
EOF
}
install_updater() {
  if ! { have systemctl && [ -d /run/systemd/system ]; }; then
    warn "no systemd here: the dashboard cannot update this server (nothing would act on its request). Upgrade it with camp-admin upgrade."
    return 0
  fi
  up="$INSTALL_DIR/updater.sh"; up_dir="$DATA_DIR/data/update"
  if [ "$DRY_RUN" = 1 ]; then
    plan "install the updater, which runs this installer's upgrade when the dashboard asks for one: $up and the systemd units ${NAME}-updater.path (it watches for $up_dir/request) and ${NAME}-updater.service; a ${NAME}-updater.path that was turned off stays off"
    return 0
  fi
  # Turned off by a person (systemctl disable --now ${NAME}-updater.path) stays off: the files are kept current, nothing is enabled.
  up_off=0
  if [ -f "/etc/systemd/system/${NAME}-updater.path" ] && ! systemctl is-enabled --quiet "${NAME}-updater.path" </dev/null >/dev/null 2>&1; then up_off=1; fi
  # The script is moved into place, never written over: it may be the one running this upgrade.
  # The server container can put a link where the update folder goes: nothing is written through one.
  if [ -L "$DATA_DIR/data" ] || [ -L "$up_dir" ]; then
    warn "$up_dir (or $DATA_DIR/data) is a symbolic link, so the updater was not installed: the dashboard cannot update this server. Remove the link, then run this again. camp-admin upgrade still works."
    return 0
  fi
  mkdir -p "$up_dir" && chmod 700 "$up_dir" && write_updater_script "$up.new" && chmod 755 "$up.new" && mv "$up.new" "$up" && write_updater_units && run systemctl daemon-reload ||
    { rm -f "$up_dir/updater"; warn "could not install the updater ($up and the units ${NAME}-updater.path and ${NAME}-updater.service): the dashboard cannot update this server. camp-admin upgrade still works."; return 0; }
  if [ "$up_off" = 1 ]; then
    rm -f "$up_dir/updater"
    ok "updates from the dashboard are turned off on this server (${NAME}-updater.path is disabled) and stay off. To turn them on again: systemctl enable --now ${NAME}-updater.path, and put the line format=1 in $up_dir/updater (the next upgrade writes it too)"
    return 0
  fi
  run systemctl enable --now "${NAME}-updater.path" && up_mk="$(mktemp "$up_dir/.updater.XXXXXX")" && printf 'format=1\n' > "$up_mk" && mv -fT "$up_mk" "$up_dir/updater" ||
    { rm -f "$up_dir/updater" "${up_mk:-}"; warn "could not enable ${NAME}-updater.path: the dashboard cannot update this server. camp-admin upgrade still works."; return 0; }
  ok "updates from the dashboard are on: ${NAME}-updater.path watches for $up_dir/request"
}

# The server container mounts this folder on its own (compose.yml), so its root can write in it but cannot rename or replace it: the host-root
# updater checks and writes there. It must exist before the container starts (docker would otherwise create it as root with mode 755).
ensure_update_dir() {
  [ ! -L "$DATA_DIR/data" ] && [ ! -L "$DATA_DIR/data/update" ] ||
    fail_now files_missing $EX_FILES "$DATA_DIR/data/update (or $DATA_DIR/data) is a symbolic link, so the server cannot be started with it mounted." "Nothing was changed. Remove the link (this installer does not make it), then run this again."
  mkdir -p "$DATA_DIR/data/update" && chmod 700 "$DATA_DIR/data/update"
}

write_files() {
  step "Writing the install files in $INSTALL_DIR"
  mkdir -p "$INSTALL_DIR" "$DATA_DIR/data"
  # Uploaded sources, build logs and the key's folder: root only (the server runs as root; nothing else reads them).
  mkdir -p "$DATA_DIR/secrets"
  chmod 700 "$DATA_DIR" "$DATA_DIR/data" "$DATA_DIR/secrets"
  chmod 755 "$INSTALL_DIR"
  ensure_update_dir

  install_builder_apparmor
  PASSWORD="$(env_get CAMP_POSTGRES_PASSWORD)"
  [ -n "$PASSWORD" ] || PASSWORD="$(random_hex)"
  new="$INSTALL_DIR/.env.new"
  ( umask 077
    cat > "$new" <<EOF
# Written by install.sh. Readable by root only: it holds the database password. Do not share it.
CAMP_NAME=$NAME
CAMP_IMAGE=$IMAGE
CAMP_POSTGRES_PASSWORD=$PASSWORD
CAMP_PUBLIC_BASE_URL=$PUBLIC_URL
CAMP_DATA_DIR=$DATA_DIR
CAMP_HTTP_PORT=$HTTP_PORT
CAMP_HTTPS_PORT=$HTTPS_PORT
CAMP_ADMIN_NET=$ADMIN_NET
CAMP_PRUNE_IMAGE_LAYERS=$PRUNE_LAYERS
CAMP_PROJECT_NETWORK_POOL=$PROJECT_POOL
CAMP_TLS_ISSUER=$TLS_ISSUER
CAMP_IP_PLAIN=$IP_PLAIN
CAMP_SERVER_IP=$SERVER_IP
CAMP_ACME_EMAIL=$ACME_EMAIL
CAMP_BUILDER_APPARMOR=$BUILDER_APPARMOR
CAMP_HOST_LEVEL=$HOST_LEVEL
EOF
  )
  if [ -f "$ENV_FILE" ] && cmp -s "$new" "$ENV_FILE"; then rm -f "$new"; ok "env file unchanged"
  else mv "$new" "$ENV_FILE"; chmod 600 "$ENV_FILE"; ok "env file written (mode 600)"; fi
  if [ -f "$INSTALL_DIR/compose.yml" ] && cmp -s "$SRC_COMPOSE" "$INSTALL_DIR/compose.yml"; then ok "compose.yml unchanged"
  else cp "$SRC_COMPOSE" "$INSTALL_DIR/compose.yml"; ok "compose.yml written"; fi
}

# Postgres cannot open data written by another major version. Running this installer from a newer checkout whose
# compose file names another major would recreate the container on the old volume and the database would not start,
# so refuse before anything is changed.
pg_major_of() { sed -n 's/^[[:space:]]*image:[[:space:]]*postgres:\([0-9][0-9]*\).*/\1/p' "$1" | head -n 1; }
check_postgres_major() {
  [ -f "${SRC_COMPOSE:-}" ] || return 0
  have docker || return 0
  running_image="$(docker inspect -f '{{.Config.Image}}' "$POSTGRES" </dev/null 2>/dev/null || true)"
  [ -n "$running_image" ] || return 0
  cur="${running_image#*:}"; cur="${cur%%[!0-9]*}"
  new="$(pg_major_of "$SRC_COMPOSE")"
  if [ -n "$cur" ] && [ -n "$new" ] && [ "$cur" != "$new" ]; then
    check_fail postgres_major $EX_PG_MAJOR "This update would change Postgres from version $cur to $new, and Postgres $new cannot open the data Postgres $cur wrote in the volume ${NAME}_pgdata." \
      "Nothing was changed. Do not run this version on this server. Either stay on the version installed now, or move the data deliberately: make a backup (docs/agents/INSTALL.md, section 11), dump the database with pg_dump from the running Postgres $cur, and load it into a new volume under Postgres $new. This installer does not do that for you."
  else ok "Postgres stays on version ${cur:-?}"; fi
}

# Before the server container is replaced with one running a different image, which runs its database migrations forward
# on start (no way back), save the database: <data dir>/backups/nomad-<date>-<time>.dump, mode 600, newest KEEP_DUMPS kept.
backup_before_upgrade() {
  have_img="$(docker inspect -f '{{.Image}}' "$SERVER" </dev/null 2>/dev/null || true)"
  [ -n "$have_img" ] || return 0   # no server yet: a first install, nothing to save
  new_img="$(docker image inspect -f '{{.Id}}' "$IMAGE" </dev/null 2>/dev/null || true)"
  [ "$have_img" != "$new_img" ] || return 0
  step "Updating the server: $(docker inspect -f '{{.Config.Image}}' "$SERVER" </dev/null 2>/dev/null) (${have_img#sha256:}) -> $IMAGE (${new_img#sha256:}) on this server. Saving the database first"
  wait_healthy "$POSTGRES" || fail_now backup $EX_BACKUP "Postgres is not healthy, so the database cannot be saved before the update." "Nothing was changed. Read the log above (docker logs ${POSTGRES}), then run this again."
  mkdir -p "$DATA_DIR/backups" && chmod 700 "$DATA_DIR/backups"
  dump="$DATA_DIR/backups/nomad-$(date +%Y%m%d-%H%M%S).dump"
  if ! ( umask 077; docker exec "$POSTGRES" pg_dump -U nomad -d nomad -Fc </dev/null > "$dump" ) || [ ! -s "$dump" ]; then
    rm -f "$dump"
    fail_now backup $EX_BACKUP "The database could not be saved before the update." "Nothing was changed: the old server is still running. Check free disk space in $DATA_DIR and 'docker logs ${POSTGRES}', then run this again."
  fi
  chmod 600 "$dump"
  # The names sort by date, so the glob lists the oldest first: remove from the front until KEEP_DUMPS are left.
  total=0
  for f in "$DATA_DIR"/backups/nomad-*.dump; do [ -e "$f" ] && total=$((total + 1)); done
  for f in "$DATA_DIR"/backups/nomad-*.dump; do
    [ "$total" -gt "$KEEP_DUMPS" ] || break
    rm -f "$f"; total=$((total - 1))
  done
  ok "database saved to $dump (the newest $KEEP_DUMPS dumps are kept)"
}

get_image() {
  case "$IMAGE_MODE" in
    build)
      step "Building the server image from $BUILD_FROM"
      # The image carries the product version (the root package.json's) as the server's version and as a second tag, nomad-server:<version>.
      bv="$(checkout_version)"
      if [ -n "$bv" ]; then
        run docker build --build-arg "CAMP_VERSION=$bv" -f "$BUILD_FROM/apps/server/Dockerfile" -t "$IMAGE" -t "$LOCAL_IMAGE:$bv" "$BUILD_FROM"
      else
        run docker build -f "$BUILD_FROM/apps/server/Dockerfile" -t "$IMAGE" "$BUILD_FROM"
      fi || fail_now image_build $EX_IMAGE "Building the server image failed." "Read the build output above, fix the cause, and run this again."
      ;;
    pull)
      step "Pulling $IMAGE"
      run docker pull "$IMAGE" ||
        fail_now image_pull $EX_IMAGE "Pulling $IMAGE failed." "Check the image name and that this server can reach its registry, then run this again."
      ;;
    *)
      docker image inspect "$IMAGE" </dev/null >/dev/null 2>&1 ||
        fail_now image_missing $EX_IMAGE "The image $IMAGE from the last install is not on this server." "Run again with --image or --build-from."
      ;;
  esac
}

# Postgres and Caddy are pulled here, not inside "docker compose up", so a registry failure is reported as that and not as
# a network or container problem. Only images that are not on this server are pulled: a re-run works without the registry.
pull_platform_images() { # [compose file: the installed one by default; an upgrade passes the new version's, before it is put in place]
  imgs="$(docker compose -p "$NAME" --env-file "$ENV_FILE" -f "${1:-$INSTALL_DIR/compose.yml}" config --images </dev/null 2>/dev/null | sort -u)" ||
    fail_now start $EX_START "Docker could not read the compose file." "Read the compose output with 'docker compose -p ${NAME} --env-file ${ENV_FILE} -f ${INSTALL_DIR}/compose.yml config', then run this again."
  for img in $imgs; do
    [ "$img" != "${IMAGE:-}" ] || continue
    docker image inspect "$img" </dev/null >/dev/null 2>&1 && continue
    step "Pulling $img"
    run docker pull "$img" ||
      fail_now platform_pull $EX_PULL "Pulling $img failed." "Check that this server can reach its registry (Docker Hub), and its disk space and clock, then run this again: it is safe to repeat."
  done
}

wait_healthy() { # container
  i=0
  while [ "$i" -lt "$READY_WAIT_SECONDS" ]; do
    st="$(docker inspect -f '{{.State.Health.Status}}' "$1" 2>/dev/null || echo missing)"
    [ "$st" = "healthy" ] && return 0
    if [ "$(docker inspect -f '{{.State.Status}}' "$1" 2>/dev/null || echo missing)" = "exited" ]; then break; fi
    i=$((i + 2)); sleep 2
  done
  say "--- last log lines of $1"
  docker logs --tail 30 "$1" </dev/null >&2 2>&1 || true
  return 1
}

# Caddy has no route to the server itself, only to apps, so the server's own address is routed here once, to the server's fixed address on the admin network (so Caddy is seen at one known address, which CAMP_TRUST_PROXY names)
# (by host name). shortcut: written by the installer and not by the server; move it into the server's
# start-up when it learns the public address matters for more than this.
set_control_route() {
  docker exec -e CAMP_CTRL_HOST="$PUBLIC_HOST" -e CAMP_CTRL_DIAL="${ADMIN_NET}.3:3000" "$SERVER" node -e '
const base = process.env.CAMP_CADDY_ADMIN_URL, host = process.env.CAMP_CTRL_HOST, dial = process.env.CAMP_CTRL_DIAL;
const h = { origin: new URL(base).origin, connection: "close" };
const req = async (m, p, b) => { const r = await fetch(base + p, { method: m, headers: b ? { ...h, "content-type": "application/json" } : h, body: b && JSON.stringify(b) }); return { s: r.status, t: await r.text() }; };
const route = { "@id": "nd-control", match: [{ host: [host] }], handle: [{ handler: "reverse_proxy", upstreams: [{ dial }] }], terminal: true };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 60; i++) {
  try {
    if ((await req("GET", "/config/apps/http/servers/nd")).s === 200) {
      const cur = await req("GET", "/id/nd-control");
      if (cur.s === 404) { if ((await req("POST", "/config/apps/http/servers/nd/routes", route)).s < 300) process.exit(0); }
      else { const j = JSON.parse(cur.t); if (j.match[0].host[0] === host && j.handle[0].upstreams[0].dial === dial) process.exit(0); if ((await req("PATCH", "/id/nd-control", route)).s < 300) process.exit(0); }
    }
  } catch {}
  await sleep(1000);
}
process.exit(1);
' </dev/null >&2
}

# Domain mode: Caddy asks the certificate authority for the dashboard's name as soon as it has a route (set_control_route), and
# the first one takes seconds (the account, then the challenge: Caddy asks the internet for http://<name>/.well-known/..., which
# is why the DNS record and port 80 matter). Waiting here, with the server's own probe (the one that gates a deploy), means the
# setup link this run prints works the moment it is shown, and a problem is named now and not by a browser's error page.
wait_certificate() {
  [ "$MODE" = domain ] || [ "$IP_TLS" = 1 ] || return 0
  secs="${1:-$CERT_WAIT_SECONDS}"
  step "Waiting for the certificate for ${PUBLIC_HOST} (up to ${secs} seconds the first time)"
  docker exec -e CAMP_CERT_HOST="$PUBLIC_HOST" -e CAMP_CERT_WAIT="$secs" "$SERVER" node -e '
import("./src/http/env.ts").then(async ({ readSettings }) => {
  const s = readSettings(process.env);
  const { waitUntilHealthy } = await import("./src/deploy/health.ts");
  const o = await waitUntilHealthy({ url: s.caddyHttpsUrl + "/v1/health", host: process.env.CAMP_CERT_HOST, tls: { trusted: s.tlsIssuer === "acme" }, startupMs: Number(process.env.CAMP_CERT_WAIT) * 1000, intervalMs: 1000, requestTimeoutMs: 5000 });
  console.error(o.result === "healthy" ? "certificate in place" : "last try saw " + JSON.stringify(o.saw));
  process.exit(o.result === "healthy" ? 0 : 1);
}, (e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
' </dev/null >&2
}

# IP mode with HTTPS, and the address got no certificate in time. Let's Encrypt cannot reach every server (a firewall in front of ports 80
# and 443 is the usual reason), and the install is otherwise fine over http, so this is a warning and not a failure: the saved URL becomes
# http and the server is recreated to read it (it then serves plain http again, apps included). Only a http:// given with --public-url on
# purpose is kept as a choice (CAMP_IP_PLAIN), so the next run tries https again.
fall_back_to_http() {
  warn "no certificate for ${PUBLIC_HOST} arrived within ${IP_CERT_WAIT_SECONDS} seconds, so this server stays on http://${PUBLIC_HOST} for now. Let's Encrypt cannot reach every server: check that ports 80 and 443 reach this server from the internet (the cloud provider's firewall: this installer cannot see it), and Caddy's own account of why: docker logs ${CADDY} 2>&1 | grep -i -E 'obtain|acme|error' | tail -n 20. Run this installer again to retry: it is safe to repeat."
  IP_TLS=0; IP_FELL_BACK=1; PUBLIC_URL="http://${PUBLIC_HOST}"; APPS_ADDRESS="http://${APPS_ADDRESS#https://}"
  sed -i "s|^CAMP_PUBLIC_BASE_URL=.*|CAMP_PUBLIC_BASE_URL=${PUBLIC_URL}|" "$ENV_FILE"
  compose up -d server || fail_now start $EX_START "Could not restart the server on http after the certificate did not arrive." "Read the output above, then run this again."
  wait_healthy "$SERVER" || fail_now not_ready $EX_NOT_READY "The server did not become healthy within ${READY_WAIT_SECONDS} seconds after falling back to http." "Read the server's log above (docker logs ${SERVER}), then run this again."
  set_control_route || fail_now not_ready $EX_NOT_READY "Caddy did not accept the route to the server." "Check 'docker logs ${CADDY}' and 'docker logs ${SERVER}', then run this again."
}

json_field() { # json key  (string values only)
  printf '%s' "$1" | sed -n "s/.*\"$2\":\"\\([^\"]*\\)\".*/\\1/p" | head -n 1
}

# The mode's part of the JSON output, shared by a real run and a dry run.
mode_json() {
  tls_json=null; tls_kind=none
  if [ "$MODE" = domain ]; then tls_json="$(json_or_null "$TLS_ISSUER")"; tls_kind=acme-domain
  elif [ "${IP_TLS:-0}" = 1 ]; then tls_json="$(json_or_null "$TLS_ISSUER")"; tls_kind=acme-ip
  elif [ "${IP_FELL_BACK:-0}" = 1 ]; then tls_kind=http-fallback; fi
  printf '"mode":"%s","tls":"%s","appsAddress":"%s","serverIp":%s,"tlsIssuer":%s,"dnsCheck":%s' \
    "$MODE" "$tls_kind" "$(json_str "$APPS_ADDRESS")" "$(json_or_null "$SERVER_IP")" "$tls_json" "$(json_or_null "$DNS_CHECK")"
}

finish() { # setup_url setup_complete version changed
  if [ "$JSON" = 1 ]; then
    printf '{"ok":true,"publicUrl":"%s",%s,"setupUrl":%s,"setupComplete":%s,"keyFile":"%s","dataDir":"%s","version":%s,"changed":[%s]}\n' \
      "$(json_str "$PUBLIC_URL")" "$(mode_json)" "$(json_or_null "$1")" "$2" "$(json_str "$KEY_FILE")" "$(json_str "$DATA_DIR")" "$(json_or_null "$3")" "$4"
    return
  fi
  printf '\nNomad Basecamp is running.\n\n'
  printf '  Dashboard:  %s\n' "$PUBLIC_URL"
  printf '  Apps:       %s\n' "$APPS_ADDRESS"
  if [ "$2" = true ]; then
    printf '  Setup:      already complete. Sign in as the owner at the dashboard.\n'
  else
    printf '  Setup link: %s\n' "$1"
    printf '              Open it in a browser to create the owner account. It works once.\n'
  fi
  printf '  Key file:   %s\n' "$KEY_FILE"
  printf '              BACK THIS FILE UP somewhere safe, off this server. If it is lost, every stored\n'
  printf '              secret is lost with it, and no one can recover them.\n'
  printf '  Data:       %s (uploads, logs). The database is in the Docker volume %s_pgdata.\n' "$DATA_DIR" "$NAME"
  if [ "$2" = true ]; then
    printf '\nNext: create a token for the CLI or an agent: camp-admin token create --name <name>\n'
    printf 'More on this server: camp-admin status\n'
  else
    printf '\nNext: open the setup link, create the owner account, then log the CLI in.\n'
    printf 'More on this server: camp-admin status   |   camp-admin token create --name <name>\n'
  fi
}

dry_run_report() {
  say ""
  if [ -n "$FAILS" ]; then
    first="$(printf '%s\n' "$FAILS" | head -n 1)"
    name="${first%%|*}"; rest="${first#*|}"; code="${rest%%|*}"; rest="${rest#*|}"; msg="${rest%%|*}"; hint="${rest#*|}"
    others=""
    n="$(printf '%s\n' "$FAILS" | wc -l | tr -d ' ')"
    if [ "$JSON" = 1 ]; then
      i=2
      while [ "$i" -le "$n" ]; do
        l="$(printf '%s\n' "$FAILS" | sed -n "${i}p")"
        lname="${l%%|*}"; lr="${l#*|}"; lcode="${lr%%|*}"; lr="${lr#*|}"; lmsg="${lr%%|*}"; lhint="${lr#*|}"
        others="${others}${others:+,}{\"code\":\"$(json_str "$lname")\",\"exitCode\":$lcode,\"message\":\"$(json_str "$lmsg")\",\"hint\":\"$(json_str "$lhint")\"}"
        i=$((i + 1))
      done
      printf '{"ok":false,"dryRun":true,"error":{"code":"%s","message":"%s","hint":"%s"},"otherFailures":[%s]}\n' \
        "$(json_str "$name")" "$(json_str "$msg")" "$(json_str "$hint")" "$others"
    fi
    names="$(printf '%s\n' "$FAILS" | sed 's/|.*//' | tr '\n' ' ' | sed -e 's/ $//' -e 's/ /, /g')"
    say "Dry run: $n check(s) failed ($names). Nothing would be done until they pass: fix them and run the dry run again."
    say "Nothing was changed. Exit code $code."
    REPORTED=1
    exit "$code"
  fi
  say "Dry run: every check passed. Nothing was changed. This is what a real run would do:"
  old_ifs="$IFS"; IFS='
'
  for s in $PLAN; do printf '  would: %s\n' "$s" >&2; done
  IFS="$old_ifs"
  say "The encryption key would be created at $KEY_FILE on first start. Back it up: losing it loses every stored secret."
  if [ "$JSON" = 1 ]; then
    steps=""
    old_ifs="$IFS"; IFS='
'
    for s in $PLAN; do steps="${steps}${steps:+,}\"$(json_str "$s")\""; done
    IFS="$old_ifs"
    printf '{"ok":true,"dryRun":true,"publicUrl":"%s",%s,"setupUrl":null,"setupComplete":null,"keyFile":"%s","dataDir":"%s","version":null,"plan":[%s]}\n' \
      "$(json_str "$PUBLIC_URL")" "$(mode_json)" "$(json_str "$KEY_FILE")" "$(json_str "$DATA_DIR")" "$steps"
  fi
  exit 0
}

# ----------------------------------------------------------------------------------------------------------
# Upgrading to a named version (F26): install.sh --version <v>, which is what camp-admin upgrade runs
# ----------------------------------------------------------------------------------------------------------
# Why it is the installer and not a command in the server container: replacing the server container cannot be done by the process
# running inside it, and the installer already owns the lock, the exit codes, the image build and pull, and the compose helpers.
# camp-admin upgrade is a thin wrapper that runs the copy of this script kept in the install directory.
#
# The order, and why: (1) refuse a downgrade, because migrations only run forward; (2) keep the image now running as nomad-server:previous,
# then get the new image and every image the new compose.yml names BEFORE touching anything, so a failed build or pull changes nothing;
# (3) save the database, and wait for it, because a failed start may have run migrations: last of the preparation, immediately before the
# first thing that is replaced, because the old server keeps serving while the image builds (minutes) and a rollback puts the database back
# to this copy, so whatever is written after it is lost; (4) put the new compose.yml in place; (5) recreate Postgres when its
# definition changed (same major only: check_postgres_major refuses the rest before anything is touched), then the server (--no-deps; the app
# containers are not Compose's, so apps keep serving, Caddy sends them requests directly); (6) wait for health, which means the new server
# applied its migrations; (7) recreate Caddy when its definition changed, last, so the apps' only gap is Caddy's own restart (its routes come
# back from the config it saved in the caddy_config volume, checked by counting them); (8) on any failure, put the old compose.yml back,
# recreate what was changed, put the database back from (3), start the old server image, check it.
# "Changed" is Compose's own answer: the hash of the service's rendered config (image, command, environment, ports, volumes, networks) against
# the one it stored on the running container, so a release that an older installer only half applied is found too.

compose_drift() { # compose file: the names of postgres and caddy whose container is not what that file defines (a missing container is not reported)
  d_hashes="$(docker compose -p "$NAME" --env-file "$ENV_FILE" -f "$1" config --hash="postgres,caddy" </dev/null 2>/dev/null)" || return 0
  for d_svc in postgres caddy; do
    d_want="$(printf '%s\n' "$d_hashes" | sed -n "s/^$d_svc //p")"
    d_have="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.config-hash"}}' "$NAME-$d_svc" </dev/null 2>/dev/null || true)"
    [ -z "$d_want" ] || [ -z "$d_have" ] || [ "$d_want" = "$d_have" ] || printf '%s ' "$d_svc"
  done
}
in_list() { case " $2 " in *" $1 "*) return 0 ;; esac; return 1; }
changed_json() { # the services recreated, in order, as JSON strings
  cj=""; for cs in $1; do cj="${cj}${cj:+,}\"$cs\""; done; printf '%s' "$cj"
}

version_ok() { # a plain x.y.z, optionally with a -suffix (docker tags cannot hold a +)
  case "$1" in ''|*[!0-9A-Za-z.-]*) return 1 ;; esac
  v_core="${1%%-*}"
  case "$v_core" in *[!0-9.]*|.*|*.|*..*) return 1 ;; esac
  [ "$(printf '%s' "$v_core" | tr -cd . | wc -c | tr -d ' ')" = 2 ]
}
# Prints -1, 0 or 1 for a < b, a = b, a > b. The numbers compare as numbers; a suffix (0.2.0-rc1) sorts below the same number without
# one. shortcut: two suffixes compare as text (rc10 sorts below rc9), fine while releases are 0.x.y or x.y.z-rcN with one digit; use a real
# prerelease comparison when a project publishes more than nine candidates.
version_cmp() {
  c_a="${1%%-*}"; c_b="${2%%-*}"; p_a="${1#"$c_a"}"; p_b="${2#"$c_b"}"
  n=1
  while [ "$n" -le 3 ]; do
    x="$(printf '%s' "$c_a" | cut -d. -f"$n")"; y="$(printf '%s' "$c_b" | cut -d. -f"$n")"
    case "$x" in ''|*[!0-9]*) x=0 ;; esac
    case "$y" in ''|*[!0-9]*) y=0 ;; esac
    if [ "$x" -gt "$y" ]; then printf '1\n'; return 0; fi
    if [ "$x" -lt "$y" ]; then printf -- '-1\n'; return 0; fi
    n=$((n + 1))
  done
  if [ "$p_a" = "$p_b" ]; then printf '0\n'
  elif [ -z "$p_a" ]; then printf '1\n'
  elif [ -z "$p_b" ]; then printf -- '-1\n'
  elif [ "$(expr "$p_a" \> "$p_b")" = 1 ]; then printf '1\n'
  else printf -- '-1\n'; fi
}

checkout_version() { sed -n 's/^  "version": "\([^"]*\)".*/\1/p' "$BUILD_FROM/package.json" 2>/dev/null | head -n 1; }
server_version() { # the running server's own answer; empty when it does not answer
  docker exec "$SERVER" node -e 'fetch("http://127.0.0.1:"+(process.env.CAMP_PORT||3000)+"/v1/health").then((r)=>r.text()).then(console.log)' </dev/null 2>/dev/null | sed -n 's/.*"version":"\([^"]*\)".*/\1/p'
}
env_set() { # key value: change one line of the saved env file (mode 600 kept)
  new="$INSTALL_DIR/.env.new"
  ( umask 077; { grep -v "^$1=" "$ENV_FILE" || true; printf '%s=%s\n' "$1" "$2"; } > "$new" )
  mv "$new" "$ENV_FILE"; chmod 600 "$ENV_FILE"
}
keep_installer() { # a copy of this script in the install directory, for camp-admin upgrade (a piped run keeps the downloaded copy)
  # The copy downloaded for a published version comes first, whatever is running: camp-admin upgrade runs the kept copy itself, and without
  # this that copy would stay the first install's for good. Moved into place, never written over: the kept copy may be the script running now.
  if [ -n "$FETCH_DIR" ] && [ -f "$FETCH_DIR/install.sh" ]; then
    cmp -s "$FETCH_DIR/install.sh" "$INSTALL_DIR/install.sh" 2>/dev/null || { cp "$FETCH_DIR/install.sh" "$INSTALL_DIR/install.sh.new" && chmod 755 "$INSTALL_DIR/install.sh.new" && mv "$INSTALL_DIR/install.sh.new" "$INSTALL_DIR/install.sh"; } || true
    return 0
  fi
  [ -f "$0" ] || return 0
  [ "$(cd "$(dirname "$0")" && pwd)/$(basename "$0")" != "$INSTALL_DIR/install.sh" ] || return 0
  cmp -s "$0" "$INSTALL_DIR/install.sh" 2>/dev/null || { cp "$0" "$INSTALL_DIR/install.sh" && chmod 755 "$INSTALL_DIR/install.sh"; } || true
}

# The platform backup the restore path understands (the server's own job: <data dir>/backups/platform/<id>.dump, copied off the server
# too when a target is set), waited for. When the server cannot do it (it is not healthy), a plain pg_dump of the same database to
# <data dir>/backups/nomad-<time>.dump, as an update has always done. Sets BACKUP_FILE (a path on this host).
take_backup() {
  BACKUP_FILE=""; ROLLBACK_FILE=""
  if [ "$(docker inspect -f '{{.State.Health.Status}}' "$SERVER" 2>/dev/null || true)" = healthy ]; then
    out="$(docker exec "$SERVER" node src/admin/cli.ts backup --json </dev/null 2>/dev/null || true)"
    f="$(json_field "$out" file)"
    case "$f" in /var/lib/nomad/*) [ -s "$DATA_DIR/data/${f#/var/lib/nomad/}" ] && BACKUP_FILE="$DATA_DIR/data/${f#/var/lib/nomad/}" ;; esac
    [ -n "$BACKUP_FILE" ] || warn "The server could not make the backup itself."
  fi
  # The file a rollback restores is always the installer's own pg_dump of THIS install's Postgres container, found by its name: it never
  # depends on the server finding the right container (two installs on one Docker), and it is taken just before the switch.
  wait_healthy "$POSTGRES" || fail_now backup $EX_BACKUP "Postgres is not healthy, so the database cannot be saved before the upgrade." "Nothing was changed. Read the log above (docker logs ${POSTGRES}), then run this again."
  mkdir -p "$DATA_DIR/backups" && chmod 700 "$DATA_DIR/backups"
  ROLLBACK_FILE="$DATA_DIR/backups/nomad-$(date +%Y%m%d-%H%M%S).dump"
  if ! ( umask 077; docker exec "$POSTGRES" pg_dump -U nomad -d nomad -Fc </dev/null > "$ROLLBACK_FILE" ) || [ ! -s "$ROLLBACK_FILE" ]; then
    rm -f "$ROLLBACK_FILE"
    fail_now backup $EX_BACKUP "The database could not be saved before the upgrade." "Nothing was changed: the old server is still running. Check free disk space in $DATA_DIR and 'docker logs ${POSTGRES}', then run this again."
  fi
  [ -n "$BACKUP_FILE" ] || BACKUP_FILE="$ROLLBACK_FILE"
  ok "database saved to $BACKUP_FILE (and, for a rollback, to $ROLLBACK_FILE)"
}

# Puts the database back from `$1`, in one transaction: the new version's schema changes are dropped with the rest, then the dump's own
# objects are created (a plain pg_restore --clean would leave the tables the new migrations added, and a second try at the same
# upgrade would fail on them). A failure changes nothing.
restore_database() {
  docker cp "$1" "$POSTGRES:/tmp/upgrade.dump" </dev/null >/dev/null 2>&1 || return 1
  rc=0
  # The SQL is written out whole first: a pg_restore that dies half way must not feed a part of it to a psql that would commit it.
  docker exec "$POSTGRES" sh -c "set -e; { printf 'DROP SCHEMA IF EXISTS public CASCADE;\nDROP SCHEMA IF EXISTS drizzle CASCADE;\nCREATE SCHEMA public;\n'; pg_restore --no-owner -f - /tmp/upgrade.dump; } > /tmp/upgrade.sql; psql -U nomad -d nomad -1 -q -v ON_ERROR_STOP=1 -f /tmp/upgrade.sql >/dev/null" </dev/null >&2 || rc=$?
  docker exec "$POSTGRES" rm -f /tmp/upgrade.dump /tmp/upgrade.sql </dev/null >/dev/null 2>&1 || true
  return $rc
}

# Healthy, or not: the container is healthy; or it exited, or Docker has restarted it twice (a server that dies at start is restarted by
# the restart policy, so "exited" alone is seen too late). On failure the log's last lines are kept in LOG_TAIL and shown.
LOG_TAIL=""
wait_upgraded() { # container
  i=0
  while [ "$i" -lt "$READY_WAIT_SECONDS" ]; do
    st="$(docker inspect -f '{{.State.Health.Status}} {{.State.Status}} {{.RestartCount}}' "$1" 2>/dev/null || echo "missing missing 0")"
    hs="${st%% *}"; rest="${st#* }"; ss="${rest%% *}"; rcount="${rest#* }"
    [ "$hs" = healthy ] && return 0
    case "$ss" in exited|dead|missing) break ;; esac
    [ "$rcount" -lt 2 ] || break
    i=$((i + 2)); sleep 2
  done
  LOG_TAIL="$(docker logs --tail 30 "$1" 2>&1 </dev/null || true)"
  say "--- last log lines of $1"
  say "$LOG_TAIL"
  return 1
}

upgrade_fail() { # name exit message hint rolled_back  (the JSON carries what happened to the database and the old server)
  REPORTED=1
  if [ "$JSON" = 1 ]; then
    printf '{"ok":false,"error":{"code":"%s","message":"%s","hint":"%s"},"upgrade":{"from":%s,"to":"%s","rolledBack":%s,"backup":%s,"serverLog":"%s"}}\n' \
      "$(json_str "$1")" "$(json_str "$3")" "$(json_str "$4")" "$(json_or_null "$UP_FROM")" "$(json_str "$VERSION_FLAG")" "$5" "$(json_or_null "${BACKUP_FILE:-}")" \
      "$(printf '%s' "$LOG_TAIL" | tr '\n' '|' | cut -c1-2000 | tr -d '\r\t' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')"
  fi
  say "error: $3"
  say "  $4"
  exit "$2"
}

# How many routes Caddy serves, counted from inside its own container (the server may not be there: a rollback removes it first); empty when Caddy
# does not answer. Routes are the apps' and the dashboard's: they come back by themselves because Caddy resumes the config it saved in the
# caddy_config volume, and counting them is how a Caddy that came up empty is told from one that came up whole.
caddy_routes() {
  c_out="$(docker exec "$CADDY" wget -q -O- "http://${ADMIN_NET}.2:2019/config/apps/http/servers/nd/routes" </dev/null 2>/dev/null)" || return 0
  printf '%s' "$c_out" | grep -o '"@id"' | wc -l | tr -d ' '
}
# Caddy has no health check: it is back when it runs, has not restarted, and serves as many routes as before ($1), or when that is not known (empty) at least one: an
# installed server always has the dashboard's route, so a Caddy that answers with none came up empty.
wait_caddy() { # routes_before
  i=0
  while [ "$i" -lt 60 ]; do
    st="$(docker inspect -f '{{.State.Status}} {{.RestartCount}}' "$CADDY" 2>/dev/null || echo "missing 0")"
    case "${st%% *}" in exited|dead|missing) break ;; esac
    [ "${st#* }" -lt 2 ] || break
    n="$(caddy_routes)"
    if [ -n "$n" ] && [ "$n" -ge 1 ] && { [ -z "$1" ] || [ "$n" = "$1" ]; }; then return 0; fi
    i=$((i + 2)); sleep 2
  done
  LOG_TAIL="$(docker logs --tail 30 "$CADDY" 2>&1 </dev/null || true)"
  say "--- last log lines of $CADDY"
  say "$LOG_TAIL"
  return 1
}

# Put the old version back: the old compose file, what was recreated from the new one (Postgres, then Caddy: the old server needs both), the database
# from the backup, the old image under its old name, then the old server.
roll_back() { # why
  # Once begun it runs to its end, once: a signal is ignored, and so is a message that cannot be written because the terminal went away (under
  # set -e that would stop it half way, with the server removed). It always ends in an exit, so nothing else runs with these changed.
  UP_SWITCHING=0; trap '' INT TERM HUP PIPE; set +e
  step "The upgrade failed: putting the old version back"
  # The new server container goes first, for good: no restart policy may start it again against a database that is being replaced
  # (its start-up would reconcile routes with what it sees there).
  docker update --restart=no "$SERVER" </dev/null >/dev/null 2>&1 || true
  docker rm -f "$SERVER" </dev/null >/dev/null 2>&1 || true
  # Checked, now that a failure no longer stops the script: with the new image's name left in the env file, the "old" server started below would be the new one.
  { [ ! -f "$INSTALL_DIR/compose.yml.pre-upgrade" ] || cp "$INSTALL_DIR/compose.yml.pre-upgrade" "$INSTALL_DIR/compose.yml"; } && env_set CAMP_IMAGE "$UP_OLD_REF" ||
    upgrade_fail upgrade_rollback_failed $EX_ROLLBACK_FAILED "The upgrade failed ($1), and the old compose.yml and image name could not be written back in $INSTALL_DIR." \
      "The server is stopped; the apps still run. Check the disk space there. Then, by hand: copy $INSTALL_DIR/compose.yml.pre-upgrade over compose.yml if it is there, set CAMP_IMAGE=$UP_OLD_REF in $ENV_FILE (the old image is also $LOCAL_IMAGE:previous), put the database back from $ROLLBACK_FILE (docs/agents/INSTALL.md, section on upgrades), and start the server: docker compose -p $NAME --env-file $ENV_FILE -f $INSTALL_DIR/compose.yml up -d --no-deps server." false
  docker tag "$LOCAL_IMAGE:previous" "$UP_OLD_REF" </dev/null >/dev/null 2>&1 || true
  by_hand="Run docker compose -p $NAME --env-file $ENV_FILE -f $INSTALL_DIR/compose.yml up -d --no-deps postgres caddy server after fixing the cause (the old compose.yml is back in place)."
  if in_list postgres "$UP_APPLIED"; then
    { compose up -d --no-deps postgres && wait_upgraded "$POSTGRES"; } || upgrade_fail upgrade_rollback_failed $EX_ROLLBACK_FAILED "The upgrade failed ($1), and the old Postgres did not come back." \
      "The server is stopped; the apps still run. The saved database copy is $ROLLBACK_FILE. Read 'docker logs ${POSTGRES}'. $by_hand" false
  fi
  if in_list caddy "$UP_APPLIED"; then
    { compose up -d --no-deps caddy && wait_caddy ""; } || upgrade_fail upgrade_rollback_failed $EX_ROLLBACK_FAILED "The upgrade failed ($1), and the old Caddy did not come back." \
      "The apps are not served until Caddy runs. Read 'docker logs ${CADDY}'. $by_hand" false
    ok "Caddy is back on its old definition"
  fi
  if ! restore_database "$ROLLBACK_FILE"; then
    upgrade_fail upgrade_rollback_failed $EX_ROLLBACK_FAILED "The upgrade failed ($1), and the database could not be put back from the backup." \
      "The server is stopped; the apps still run. The saved copy is $ROLLBACK_FILE. Put it back by hand: docker cp $ROLLBACK_FILE ${POSTGRES}:/tmp/b.dump, then in ${POSTGRES} drop the schemas public and drizzle and run pg_restore --no-owner on it (docs/agents/INSTALL.md, section on upgrades). Then $by_hand" false
  fi
  ok "database put back from $ROLLBACK_FILE"
  compose up -d --no-deps server || true
  if wait_healthy "$SERVER"; then
    rm -f "$UP_MARK"   # the way back was taken: the next run is an ordinary upgrade
    ok "the old server (version ${UP_FROM:-unknown}) is running again"
    upgrade_fail upgrade_rolled_back $EX_ROLLED_BACK "The upgrade to version $VERSION_FLAG failed ($1), so the old version ${UP_FROM:-} is running again with its database as it was just before the switch." \
      "The apps kept answering (Caddy's restart, when it was part of this upgrade, took a few seconds). The failing container's last log lines are above (and in the JSON). Fix the cause, or ask for a fixed release, then run the upgrade again. The backup is kept: $BACKUP_FILE." true
  fi
  upgrade_fail upgrade_rollback_failed $EX_ROLLBACK_FAILED "The upgrade failed ($1), the database was put back, but the old server did not come up either." \
    "The apps still run. Read 'docker logs ${SERVER}'. The old image is $LOCAL_IMAGE:previous; the database is back to $ROLLBACK_FILE's state. $by_hand" false
}

upgrade_main() {
  version_ok "$VERSION_FLAG" || fail_now usage $EX_USAGE "\"$VERSION_FLAG\" is not a version." "Use three numbers, for example --version 0.2.0 (a suffix such as -rc1 is allowed)."
  [ -f "$ENV_FILE" ] && install_started || fail_now usage $EX_USAGE "There is no installed server here to upgrade (no $ENV_FILE)." "Install first, without --version: docs/agents/INSTALL.md, section 2."
  resolve_data_dir
  if [ "$DRY_RUN" = 1 ]; then step "Dry run: checking the upgrade, changing nothing"; else step "Checking the server before the upgrade"; fi
  check_root
  if [ "$DRY_RUN" = 1 ]; then note_running_install; else take_lock; fi
  have docker && docker info </dev/null >/dev/null 2>&1 || check_fail docker_not_running $EX_DOCKER_INSTALL "Docker is not answering." "Start it (systemctl start docker), then run this again."

  UP_OLD_REF="$(env_get CAMP_IMAGE)"
  container_running "$SERVER" || check_fail not_ready $EX_NOT_READY "The server container ${SERVER} is not running, so its version and its health are unknown." \
    "Start it first (docker compose -p ${NAME} --env-file ${ENV_FILE} -f ${INSTALL_DIR}/compose.yml up -d), look at 'docker logs ${SERVER}', then run this again."
  # The version Docker recorded for the container (its image's label) first: a compromised server could report any version about itself and so
  # pass the downgrade guard below. The server's own answer is only for an image from before the label.
  UP_FROM="$(docker inspect -f '{{index .Config.Labels "com.nomad-deploy.version"}}' "$SERVER" 2>/dev/null || true)"
  version_ok "$UP_FROM" || UP_FROM="$(server_version)"
  # An upgrade that was killed outright after it began replacing things (no handler ran), or whose rollback failed, left the way back it had
  # saved written down in $UP_MARK. While the server is not healthy that is still the only good way back, so this run uses it and makes no new
  # one: by now the container may hold the broken image and the database may be half migrated. A healthy server means that upgrade got through
  # after all (or was put right by hand): the note is stale, and this is an ordinary upgrade. So is a note more than a day old: the server
  # may have run for weeks since and only now be unhealthy for another reason, and its database must not go back to a copy that old.
  UP_MARK="$INSTALL_DIR/.upgrading"; UP_RESUME=0
  up_ref="$(sed -n 's/^image=//p' "$UP_MARK" 2>/dev/null || true)"; up_kept="$(sed -n 's/^dump=//p' "$UP_MARK" 2>/dev/null || true)"
  if [ -n "$up_ref" ] && [ -z "$(find "$UP_MARK" -mmin -1440 2>/dev/null)" ]; then
    warn "an upgrade that did not finish left a note more than a day old ($UP_MARK). It is not used: this is an ordinary upgrade. The database copy that upgrade saved is still ${up_kept:-unknown}."
  elif [ -n "$up_ref" ] && [ -s "${up_kept:-/nonexistent}" ] && [ "$(docker inspect -f '{{.State.Health.Status}}' "$SERVER" 2>/dev/null || true)" != healthy ]; then
    UP_RESUME=1; UP_OLD_REF="$up_ref"; UP_FROM="$(sed -n 's/^from=//p' "$UP_MARK")"
    warn "an earlier upgrade from version ${UP_FROM:-unknown} did not finish, and the server is not healthy. This run keeps the way back that one saved (the image $LOCAL_IMAGE:previous and the database copy $up_kept) and makes no new one from the half-upgraded state."
  fi
  if [ -n "$UP_FROM" ]; then
    c="$(version_cmp "$VERSION_FLAG" "$UP_FROM")"
    if [ "$c" = -1 ] && [ "$FORCE" = 0 ]; then
      check_fail downgrade $EX_DOWNGRADE "Version $VERSION_FLAG is older than the running $UP_FROM. A newer version's database changes cannot be undone by an older server." \
        "Nothing was changed. If you really mean it, add --force: the database is saved first, and the older server may refuse to start on a newer database (then the upgrade is rolled back)."
    elif [ "$c" = 0 ]; then ok "version $VERSION_FLAG is already running: the server is rebuilt and replaced all the same"
    else ok "upgrading from $UP_FROM to $VERSION_FLAG"; fi
  else warn "the running version is unknown (an image from before versions); upgrading anyway."; fi

  # Where the new image comes from, and the files that go with it.
  SRC_COMPOSE=""; SRC_ADMIN=""
  if [ -n "$BUILD_FROM" ]; then
    UP_MODE=build; UP_IMAGE="$LOCAL_IMAGE:$VERSION_FLAG"
    [ -f "$BUILD_FROM/apps/server/Dockerfile" ] || check_fail files_missing $EX_FILES "$BUILD_FROM/apps/server/Dockerfile does not exist." "--build-from must point at a checkout of the Nomad Basecamp source."
    SRC_COMPOSE="$BUILD_FROM/install/compose.yml"; SRC_ADMIN="$BUILD_FROM/install/camp-admin"
    bv="$(checkout_version)"
    [ -z "$bv" ] || [ "$bv" = "$VERSION_FLAG" ] || warn "the checkout's package.json says version $bv; the image is built and named $VERSION_FLAG as asked."
  else
    UP_MODE=pull; UP_IMAGE="${IMAGE_FLAG:-$PUBLISHED_IMAGE:$VERSION_FLAG}"
    plain_value "$UP_IMAGE" || check_fail usage $EX_USAGE "The image name \"$UP_IMAGE\" has a space, a quote, a backslash or a dollar sign." "Give the image as one plain reference."
  fi

  # A published version brings its own compose.yml (a new volume or setting, such as the access log's): fetch and check it now, before anything is changed (a dry run too), so it can be applied below.
  # A build takes it from the checkout; an --image of the caller's own has no release to fetch it from, and then compose.yml stays as it is.
  if [ "$UP_MODE" = pull ] && [ -z "${IMAGE_FLAG:-}" ]; then fetch_release_files; UP_IMAGE="${FETCH_IMAGE:-$UP_IMAGE}"; fi

  # What the new compose.yml changes in the containers that are not the server's. Postgres on another major is refused here, before anything is touched.
  check_postgres_major
  UP_DRIFT="$(compose_drift "${SRC_COMPOSE:-$INSTALL_DIR/compose.yml}")"
  for d in postgres caddy; do
    in_list "$d" "$UP_DRIFT" || continue
    want_img="$(docker compose -p "$NAME" --env-file "$ENV_FILE" -f "${SRC_COMPOSE:-$INSTALL_DIR/compose.yml}" config --images "$d" </dev/null 2>/dev/null | head -n 1)"
    ok "the $d container is not what compose.yml defines (it runs $(docker inspect -f '{{.Config.Image}}' "$NAME-$d" </dev/null 2>/dev/null || echo "?"), the file says ${want_img:-?}): it is recreated by this upgrade"
  done

  if [ "$DRY_RUN" = 1 ]; then
    [ "${CAMP_INSTALL_BUILDER_HOST_RULES:-}" = skip ] || plan "write ${INSTALL_DIR}/builder-firewall.sh again and run it: the iptables rules for the builder's network, and the ones that keep apps from the cloud metadata range 169.254.0.0/16 (rules already there are left as they are)"
    if [ "$UP_RESUME" = 1 ]; then plan "leave $LOCAL_IMAGE:previous as it is: the image from before the upgrade that did not finish"; else plan "keep the image now running as $LOCAL_IMAGE:previous"; fi
    if [ "$UP_MODE" = build ]; then plan "build the server image $UP_IMAGE from $BUILD_FROM/apps/server/Dockerfile (version $VERSION_FLAG)"; else plan "pull the server image $UP_IMAGE"; fi
    plan "pull every image the new compose.yml names that is not on this server yet, before anything is changed (exit $EX_PULL, nothing changed, when one cannot be pulled)"
    plan "save the platform database, last before anything is replaced (camp-admin backup: the server's own backup job, waited for; then pg_dump into $DATA_DIR/backups, the copy a rollback puts back)"
    [ "$UP_RESUME" = 0 ] || plan "a rollback puts back $up_kept all the same, the copy the upgrade that did not finish saved: the one made now is of the half-upgraded state"
    plan "put the new version's compose.yml in place when it differs (downloaded for a published version, taken from the checkout for a build; the old one is kept for a rollback)"
    in_list postgres "$UP_DRIFT" && plan "recreate Postgres (${POSTGRES}) first, same major, and wait until it is healthy: its definition changed. The database volume is kept; the server and every app that uses it lose their connection for those seconds"
    plan "make sure $DATA_DIR/data/update exists (mode 700): the server container mounts it on its own, so it cannot be swapped for a link"
    plan "recreate the server container (${SERVER}) with the new image"
    in_list caddy "$UP_DRIFT" && plan "recreate Caddy (${CADDY}) last, after the new server is healthy: its definition changed. Its saved config and certificates are kept (volumes); the apps' ports stop answering for the seconds it takes to restart, and it must come back with the same routes"
    in_list caddy "$UP_DRIFT" || plan "${CADDY} is not touched, so apps keep answering"
    in_list postgres "$UP_DRIFT" || plan "${POSTGRES} is not touched"
    plan "every app container is left running"
    plan "wait up to ${READY_WAIT_SECONDS}s for the server's health route (the new server applies its database migrations at start)"
    plan "if the new server, or what was recreated, does not come up healthy: put the old compose.yml back, recreate what was changed from it, put the database back from the backup, start the old server image again, check it, and exit $EX_ROLLED_BACK with the failing container's last log lines"
    install_updater
    if [ -n "$FAILS" ]; then dry_run_report; fi
    say "Dry run: every check passed. Nothing was changed. This is what the upgrade would do:"
    old_ifs="$IFS"; IFS='
'
    steps=""
    for s in $PLAN; do printf '  would: %s\n' "$s" >&2; steps="${steps}${steps:+,}\"$(json_str "$s")\""; done
    IFS="$old_ifs"
    [ "$JSON" != 1 ] || printf '{"ok":true,"dryRun":true,"upgrade":{"from":%s,"to":"%s","image":"%s","mode":"%s"},"changed":[%s],"plan":[%s]}\n' "$(json_or_null "$UP_FROM")" "$(json_str "$VERSION_FLAG")" "$(json_str "$UP_IMAGE")" "$UP_MODE" \
      "$(changed_json "$(in_list postgres "$UP_DRIFT" && printf 'postgres ')server$(in_list caddy "$UP_DRIFT" && printf ' caddy')")" "$steps"
    exit 0
  fi

  # ---- for real from here
  # The host's firewall rules are this script's, so an upgrade is how a rule added since the install (apps and the metadata address) reaches a
  # server that is already installed. They only add drops, they are the same for the old version and the new, and nothing is replaced yet.
  create_builder_network
  install_builder_firewall
  env_set CAMP_HOST_LEVEL "$HOST_LEVEL" # after the firewall, before the server is recreated: it reads the level at start

  UP_OLD_ID="$(docker inspect -f '{{.Image}}' "$SERVER" </dev/null 2>/dev/null || true)"
  [ -n "$UP_OLD_ID" ] || fail_now not_ready $EX_NOT_READY "Cannot tell which image the server runs." "Look at 'docker inspect ${SERVER}', then run this again."
  # Before the build: building the same name again moves the tag, and the old image must stay reachable. Not after an upgrade that did not
  # finish: the tag still names the image from before it, and the container may hold the broken one.
  [ "$UP_RESUME" = 1 ] || run docker tag "$UP_OLD_ID" "$LOCAL_IMAGE:previous" || fail_now image_build $EX_IMAGE "Could not tag the running image as $LOCAL_IMAGE:previous." "Check 'docker image ls' and the disk space, then run this again."

  if [ "$UP_MODE" = build ]; then
    step "Building the server image $UP_IMAGE from $BUILD_FROM"
    run docker build --build-arg "CAMP_VERSION=$VERSION_FLAG" -f "$BUILD_FROM/apps/server/Dockerfile" -t "$UP_IMAGE" "$BUILD_FROM" ||
      fail_now image_build $EX_IMAGE "Building the server image failed. Nothing was changed: the old server is still running." "Read the build output above, fix the cause, and run this again."
  else
    step "Pulling $UP_IMAGE"
    run docker pull "$UP_IMAGE" ||
      fail_now image_pull $EX_IMAGE "Pulling $UP_IMAGE failed. Nothing was changed: the old server is still running." "Check the image name and that this server can reach its registry (a version that was never released has no image at $PUBLISHED_IMAGE: use --build-from <checkout>), then run this again."
  fi
  label="$(docker image inspect -f '{{index .Config.Labels "com.nomad-deploy.version"}}' "$UP_IMAGE" </dev/null 2>/dev/null || true)"
  if [ -n "$label" ] && [ "$label" != "$VERSION_FLAG" ]; then
    fail_now image_pull $EX_IMAGE "The image $UP_IMAGE says it is version $label, not $VERSION_FLAG. Nothing was changed." "Use the image of the version you asked for, or ask for version $label."
  fi

  # Every image the new compose.yml names, before anything is replaced: a registry that does not answer must not leave a half-applied upgrade.
  [ ! -f "${SRC_COMPOSE:-}" ] || pull_platform_images "$SRC_COMPOSE"
  UP_ROUTES="$(caddy_routes)"
  # Replacing Caddy is judged by getting the same routes back: with no count to compare to (it did not answer, or answered with none: an installed server always has the
  # dashboard's route) any Caddy would pass. So it is not replaced, and nothing has been changed yet.
  if in_list caddy "$UP_DRIFT" && { [ -z "$UP_ROUTES" ] || [ "$UP_ROUTES" -lt 1 ]; }; then
    fail_now not_ready $EX_NOT_READY "Caddy did not say how many routes it serves, so it cannot be replaced safely. Nothing was changed." "Check 'docker logs ${CADDY}', make sure it answers, then run the upgrade again."
  fi

  # The backup is the last of the preparation, immediately before the first thing that is replaced: the old server has been serving all the
  # while the image was built or pulled, and a rollback puts the database back to this copy.
  ensure_update_dir
  step "Saving the database"
  take_backup
  if [ "$UP_RESUME" = 1 ]; then ROLLBACK_FILE="$up_kept"; ok "a rollback would put back $ROLLBACK_FILE, the copy the upgrade that did not finish saved"; fi

  # From here things are replaced, and a run that stops for any reason puts the old version back (on_exit). The way back is written down
  # first, for the one case no handler sees: a run that is killed outright. The next run reads it (above).
  ( umask 077; printf 'from=%s\nimage=%s\ndump=%s\n' "$UP_FROM" "$UP_OLD_REF" "$ROLLBACK_FILE" > "$UP_MARK" )
  UP_APPLIED=""; UP_SWITCHING=1
  # The files that go with the new version, when there is a checkout to take them from; both are put back on a rollback. The old compose.yml
  # an unfinished upgrade kept is the one to go back to; any other copy still lying here is stale (that upgrade's server came up all the same).
  [ "$UP_RESUME" = 1 ] || rm -f "$INSTALL_DIR/compose.yml.pre-upgrade"
  if [ -f "${SRC_COMPOSE:-}" ] && ! cmp -s "$SRC_COMPOSE" "$INSTALL_DIR/compose.yml"; then
    [ -f "$INSTALL_DIR/compose.yml.pre-upgrade" ] || cp "$INSTALL_DIR/compose.yml" "$INSTALL_DIR/compose.yml.pre-upgrade"
    cp "$SRC_COMPOSE" "$INSTALL_DIR/compose.yml"; ok "compose.yml updated"
  fi

  if in_list postgres "$UP_DRIFT"; then
    step "Replacing Postgres (same major version; the database volume is kept)"
    UP_APPLIED="postgres"
    if ! compose up -d --no-deps postgres; then LOG_TAIL=""; roll_back "docker compose could not start the new Postgres"; fi
    if ! wait_upgraded "$POSTGRES"; then roll_back "the new Postgres did not become healthy"; fi
    ok "Postgres healthy on its new definition"
  fi

  step "Replacing the server with $VERSION_FLAG (the apps keep running)"
  env_set CAMP_IMAGE "$UP_IMAGE"
  UP_APPLIED="$UP_APPLIED${UP_APPLIED:+ }server"
  if ! compose up -d --no-deps server; then
    LOG_TAIL=""; roll_back "docker compose could not start it"
  fi
  step "Waiting for the new server to answer its health route (it runs its database migrations first)"
  if ! wait_upgraded "$SERVER"; then roll_back "it did not become healthy"; fi
  docker exec "$SERVER" test -f /secrets/secret.key </dev/null || { LOG_TAIL=""; roll_back "it did not find the encryption key"; }
  got="$(server_version)"
  [ "$got" = "$VERSION_FLAG" ] || warn "the server reports version \"$got\", not $VERSION_FLAG (an image built without the version, or published under another one)."
  ok "server healthy, version $got (Caddy keeps its route to it)"

  if in_list caddy "$UP_DRIFT"; then
    step "Replacing Caddy (the apps' ports do not answer while it restarts; its saved routes and certificates are kept)"
    UP_APPLIED="$UP_APPLIED caddy"
    UP_CADDY_FROM="$(date +%s)"
    if ! compose up -d --no-deps caddy; then LOG_TAIL=""; roll_back "docker compose could not start the new Caddy"; fi
    if ! wait_caddy "$UP_ROUTES"; then roll_back "the new Caddy did not come back with its ${UP_ROUTES:-saved} routes"; fi
    PUBLIC_HOST="$(env_get CAMP_PUBLIC_BASE_URL)"; PUBLIC_HOST="${PUBLIC_HOST#*://}"; PUBLIC_HOST="${PUBLIC_HOST%%[/?#]*}"
    if ! set_control_route; then LOG_TAIL=""; roll_back "the new Caddy did not accept the route to the server"; fi
    ok "Caddy healthy on its new definition, serving ${UP_ROUTES:-its} routes again after about $(( $(date +%s) - UP_CADDY_FROM )) seconds"
  fi
  # The new version is up: nothing from here on is a reason to go back, so the way back is put away.
  UP_SWITCHING=0; rm -f "$UP_MARK" "$INSTALL_DIR/compose.yml.pre-upgrade"
  # The copy this upgrade saved joins the install's dumps: keep the newest KEEP_DUMPS, as an install does (the names sort by date, so the glob lists the oldest first).
  total=0
  for f in "$DATA_DIR"/backups/nomad-*.dump; do [ -e "$f" ] && total=$((total + 1)); done
  for f in "$DATA_DIR"/backups/nomad-*.dump; do
    [ "$total" -gt "$KEEP_DUMPS" ] || break
    rm -f "$f"; total=$((total - 1))
  done

  if [ -f "${SRC_ADMIN:-}" ] && ! cmp -s "$SRC_ADMIN" "$BIN_DIR/camp-admin" 2>/dev/null; then
    mkdir -p "$BIN_DIR"; { cp "$SRC_ADMIN" "$BIN_DIR/camp-admin" && chmod 755 "$BIN_DIR/camp-admin"; } || warn "could not update camp-admin in $BIN_DIR."
  fi
  keep_installer
  install_updater   # after keep_installer: the updater runs the kept copy
  if [ "$JSON" = 1 ]; then
    printf '{"ok":true,"upgraded":true,"fromVersion":%s,"version":%s,"image":"%s","previousImage":"%s","backup":"%s","changed":[%s],"rolledBack":false}\n' \
      "$(json_or_null "$UP_FROM")" "$(json_or_null "$got")" "$(json_str "$UP_IMAGE")" "$LOCAL_IMAGE:previous" "$(json_str "$BACKUP_FILE")" "$(changed_json "$UP_APPLIED")"
  else
    printf '\nNomad Basecamp is now version %s (it was %s).\n\n  Backup taken first: %s\n  Old image kept as:  %s:previous\n  Replaced: %s. The apps kept running%s.\n' "$got" "${UP_FROM:-unknown}" "$BACKUP_FILE" "$LOCAL_IMAGE" "$UP_APPLIED" \
      "$(in_list caddy "$UP_APPLIED" && printf ' (their ports were unanswered for the seconds Caddy took to restart)')"
  fi
  exit 0
}

main() {
  trap on_exit EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
  trap 'exit 141' PIPE   # the reader of the output went away (an SSH session without a terminal): untrapped, it would kill the script with no on_exit
  parse_args "$@"
  ENV_FILE="$INSTALL_DIR/.env"
  settle_saved_settings
  SERVER="${NAME}-server"; POSTGRES="${NAME}-postgres"; CADDY="${NAME}-caddy"; APPS_NET="${NAME}-apps"
  BUILD_NET="${NAME}-build"; BUILD_BR="bb-$(printf '%s' "$BUILD_NET" | cut -c1-12)"
  LOCAL_IMAGE="${NAME}-server"   # nomad-server for a normal install; another name keeps two installs on one Docker (the tests) from sharing tags
  decide_version_mode
  if [ "$UPGRADING" = 1 ]; then upgrade_main; fi
  if [ "$DRY_RUN" = 1 ]; then step "Dry run: checking this server, changing nothing"; else step "Checking this server"; fi

  resolve_data_dir
  check_root
  if [ "$DRY_RUN" = 1 ]; then note_running_install; else take_lock; fi
  check_os
  check_memory
  check_disk
  check_ports
  check_docker
  check_existing_data
  resolve_sources
  resolve_public_url
  resolve_mode_settings
  check_dns
  check_postgres_major

  if [ "$DRY_RUN" = 1 ]; then
    installed=""; [ -f "$ENV_FILE" ] && installed=1
    if [ -n "$installed" ]; then
      plan "keep the existing database password and encryption key, the name ${NAME}, ports ${HTTP_PORT} and ${HTTPS_PORT} and the private admin network ${ADMIN_NET}.0/29; only change what differs, with docker compose up -d"
      plan "when the server container runs a different image from the one to be used (an update): save the database first to $DATA_DIR/backups (mode 600, the newest ${KEEP_DUMPS} kept), then replace it; a change of Postgres's major version is refused"
    else
      plan "create the directories $DATA_DIR/data, $DATA_DIR/data/update and $DATA_DIR/secrets (mode 700) and $INSTALL_DIR"
      plan "write $ENV_FILE (mode 600, with a new random database password that is never printed) and $INSTALL_DIR/compose.yml"
    fi
    plan "create the Docker network ${APPS_NET} (Caddy, the server and the storage join it; each project's apps get a network of their own from ${PROJECT_POOL}, made by the server when the project first deploys)"
    plan "confine the automatic builder: create the Docker network ${BUILD_NET} (interface ${BUILD_BR}) for it alone; add iptables rules for that interface only (drop its traffic to the cloud metadata range 169.254.0.0/16, to private addresses 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16 and 100.64.0.0/10 other than its own subnet, and to this server's own ports), and two each for the apps' networks (${APPS_NET} and the range ${PROJECT_POOL} the project networks are carved from: drop their traffic to 169.254.0.0/16, DNS excepted), from ${INSTALL_DIR}/builder-firewall.sh, run again at boot by the systemd unit ${NAME}-builder-firewall.service; where AppArmor is active, load the profile ${NAME}-builder (Docker's default with mount and pivot_root allowed) in /etc/apparmor.d"
    case "$IMAGE_MODE" in
      build) plan "build the server image $IMAGE from $BUILD_FROM/apps/server/Dockerfile" ;;
      pull) plan "pull the server image $IMAGE" ;;
      *) plan "reuse the server image $IMAGE" ;;
    esac
    plan "start ${POSTGRES} (postgres:17.6-alpine, not published), ${SERVER} (migrations run on start), ${CADDY} (caddy:2.11.2-alpine, ports ${HTTP_PORT} and ${HTTPS_PORT})"
    plan "wait up to ${READY_WAIT_SECONDS}s for the server's health route (/v1/health)"
    plan "route ${PUBLIC_HOST} to the server through Caddy (over the private admin network, which is the only address the server trusts forwarded headers from)"
    if [ "$MODE" = domain ]; then
      plan "domain mode: Caddy serves HTTPS on port 443 and redirects port 80 to it; it gets one certificate per name (${PUBLIC_HOST} now, each app's address when the app is first deployed) from ${TLS_ISSUER}, kept in the volume ${NAME}_caddy_data; apps are served at ${APPS_ADDRESS}"
      plan "wait up to ${CERT_WAIT_SECONDS}s for the certificate for ${PUBLIC_HOST}; if the server is already set up and was installed by IP address, its apps move to their new addresses when it restarts (their old addresses stop answering)"
    fi
    if [ "$IP_TLS" = 1 ]; then
      plan "IP mode with HTTPS: Caddy gets Let's Encrypt's short-lived certificate for ${PUBLIC_HOST} (from ${TLS_ISSUER}, kept in the volume ${NAME}_caddy_data) and serves https://${PUBLIC_HOST}, redirecting http on that address to it once the certificate is in; apps are served at ${APPS_ADDRESS}, each with an ordinary certificate, and plain http keeps answering on the same names with no redirect"
      plan "wait up to ${IP_CERT_WAIT_SECONDS}s for the certificate for ${PUBLIC_HOST}; if it does not arrive (Let's Encrypt cannot reach every server), warn and fall back to http://${PUBLIC_HOST}: not a failure, and the next run tries https again. An install by IP address that is already set up moves to https the same way, and the CLI and browsers that use http://${PUBLIC_HOST} are redirected"
    fi
    plan "prepare the automatic builder image (downloads BuildKit and Railpack, once)"
    plan "install camp-admin to $BIN_DIR/camp-admin"
    install_updater
    plan "print the setup link (or say setup is complete)"
    dry_run_report
  fi

  # ---- for real from here
  step "Preparing the server"
  [ "$DOCKER_PRESENT" = 1 ] || have docker || fail_now docker_install $EX_DOCKER_INSTALL "Docker is not available." "Install Docker and run this again."
  write_files
  if docker network inspect "$APPS_NET" </dev/null >/dev/null 2>&1; then ok "network ${APPS_NET} exists"
  else
    run docker network create --label "com.nomad-deploy.managed=true" "$APPS_NET" ||
      fail_now start $EX_START "Could not create the Docker network ${APPS_NET}." "Check 'docker network ls' and that Docker is running, then run this again."
    ok "network ${APPS_NET} created"
  fi
  create_builder_network
  install_builder_firewall
  get_image
  pull_platform_images

  before_pg="$(container_state "$POSTGRES")"; before_server="$(container_state "$SERVER")"; before_caddy="$(container_state "$CADDY")"
  step "Starting Postgres"
  compose up -d postgres ||
    fail_now start $EX_START "Could not start Postgres." "Read the output above. If it names the network ${ADMIN_NET}.0/29, set CAMP_INSTALL_ADMIN_NET to a free private range and run again."
  step "Starting the server (it runs its database migrations)"
  backup_before_upgrade
  compose up -d server || fail_now start $EX_START "Could not start the server container." "Read the output above, then run this again."
  step "Starting Caddy"
  compose up -d caddy || fail_now start $EX_START "Could not start Caddy." "Read the output above (a port conflict names the port), then run this again."

  step "Waiting for the server to answer its health route"
  wait_healthy "$SERVER" || fail_now not_ready $EX_NOT_READY "The server did not become healthy within ${READY_WAIT_SECONDS} seconds." \
    "Read the server's log above (docker logs ${SERVER}). A common cause is a bad CAMP_ setting or an unreachable database. Run this again after fixing it."
  set_control_route || fail_now not_ready $EX_NOT_READY "Caddy did not accept the route to the server." "Check 'docker logs ${CADDY}' and 'docker logs ${SERVER}', then run this again."
  docker exec "$SERVER" test -f /secrets/secret.key </dev/null || fail_now not_ready $EX_NOT_READY "The server started but has not created its encryption key." "Check 'docker logs ${SERVER}'."
  : > "$INSTALL_DIR/.started" # from here on the saved name, ports and range are the install's (see settle)
  ok "server healthy, address routed, encryption key present"

  step "Preparing the automatic builder image (first install only; this downloads BuildKit and Railpack)"
  docker exec "$SERVER" node -e 'import("./src/build/railpack.ts").then((m) => m.ensureBuilderImage((l) => console.error(l))).then(() => process.exit(0), (e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); })' </dev/null >&2 ||
    fail_now builder $EX_BUILDER "Could not prepare the automatic builder image." "Read the output above (it needs to download from Docker Hub, ghcr.io and GitHub), then run this again: it is safe to repeat."
  ok "builder image ready"

  if [ "$IP_TLS" = 1 ]; then
    if wait_certificate "$IP_CERT_WAIT_SECONDS"; then ok "certificate for ${PUBLIC_HOST} in place"; else fall_back_to_http; fi
  else
    wait_certificate || fail_now certificate $EX_CERT "The server is running, but no certificate for ${PUBLIC_HOST} was issued within ${CERT_WAIT_SECONDS} seconds, so https://${PUBLIC_HOST} does not work yet." \
      "Check, in this order: that ports 80 and 443 reach this server from the internet (the cloud provider's firewall: this installer cannot see it); that ${PUBLIC_HOST} still resolves to ${SERVER_IP} from outside, with a DNS only record; and Caddy's own account of why: 'docker logs ${CADDY} 2>&1 | grep -i -E \"obtain|acme|error\" | tail -n 20' (a rate limit is named there). Then run this again: it is safe to repeat, and it only retries the certificate. Nothing else is wrong with the install."
    [ "$MODE" != domain ] || ok "certificate for ${PUBLIC_HOST} in place"
  fi

  step "Installing camp-admin"
  mkdir -p "$BIN_DIR"
  if [ -f "$BIN_DIR/camp-admin" ] && cmp -s "$SRC_ADMIN" "$BIN_DIR/camp-admin"; then ok "camp-admin unchanged"
  else
    { cp "$SRC_ADMIN" "$BIN_DIR/camp-admin" && chmod 755 "$BIN_DIR/camp-admin"; } ||
      fail_now admin $EX_ADMIN "Could not install camp-admin into $BIN_DIR." "Check that the directory is writable."
    ok "camp-admin installed at $BIN_DIR/camp-admin"
  fi

  # The wrapper was called nd-admin before the rename. Remove it only if this installer put it there.
  if [ -f "$BIN_DIR/nd-admin" ] && grep -q 'run the server-only admin command inside the running server container' "$BIN_DIR/nd-admin"; then
    rm -f "$BIN_DIR/nd-admin"; ok "removed the old nd-admin (it is camp-admin now)"
  fi

  step "Getting the setup link"
  admin() { CAMP_SERVER_CONTAINER="$SERVER" "$BIN_DIR/camp-admin" "$@" </dev/null; }
  status_json="$(admin status --json 2>/dev/null)" || fail_now admin $EX_ADMIN "camp-admin status failed." "Run 'camp-admin status' by hand to see why, then run this again."
  SETUP_URL=""; SETUP_COMPLETE=false
  case "$status_json" in *'"setupComplete":true'*) SETUP_COMPLETE=true ;; esac
  if [ "$SETUP_COMPLETE" = false ]; then
    link_json="$(admin setup-link --json 2>/dev/null)" || fail_now admin $EX_ADMIN "camp-admin setup-link failed." "Run 'camp-admin setup-link' by hand to see why."
    case "$link_json" in
      *'"status":"setup_complete"'*) SETUP_COMPLETE=true ;;
      *) SETUP_URL="$(json_field "$link_json" url)"
         [ -n "$SETUP_URL" ] || fail_now admin $EX_ADMIN "camp-admin printed no setup link." "Run 'camp-admin setup-link' by hand to see why." ;;
    esac
  fi

  VERSION="$(server_version)"
  keep_installer
  install_updater

  changed=""
  [ "$before_pg" = "$(container_state "$POSTGRES")" ] || changed="${changed}${changed:+,}\"postgres\""
  [ "$before_server" = "$(container_state "$SERVER")" ] || changed="${changed}${changed:+,}\"server\""
  [ "$before_caddy" = "$(container_state "$CADDY")" ] || changed="${changed}${changed:+,}\"caddy\""
  [ -n "$changed" ] || say "Nothing needed changing: every container was already running the right version."
  finish "$SETUP_URL" "$SETUP_COMPLETE" "$VERSION" "$changed"
}

# CAMP_INSTALL_SOURCE_ONLY=1 (tests): define the functions and stop, so a test can call one of them.
[ -n "${CAMP_INSTALL_SOURCE_ONLY:-}" ] || main "$@"
