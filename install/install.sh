#!/bin/sh
# Nomad Deploy installer. Turns a fresh Linux server into a working platform: Docker, then the server,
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
MIN_MEM_MB=1800        # "2 GB" servers report about 1.9 GB of usable memory
MIN_DISK_MB=10240      # free space where Docker keeps its images
MIN_DATA_DISK_MB=1024  # free space where the data directory goes
MIN_DOCKER_MAJOR=24
READY_WAIT_SECONDS=180
KEEP_DUMPS=5           # database dumps kept in <data dir>/backups, newest first

# Deployment-time names and paths. The ND_INSTALL_* variables exist so the script can be tested; an
# operator does not need them.
INSTALL_DIR="${ND_INSTALL_DIR:-/opt/nomad}"            # compose file and env file
BIN_DIR="${ND_INSTALL_BIN:-/usr/local/bin}"            # where nd-admin goes
# Four more settings are saved in the env file and settled by settle_saved_settings (below): the name prefix of every
# container, network and volume (ND_INSTALL_NAME, default nomad), the two published ports (ND_INSTALL_HTTP_PORT, 80, and
# ND_INSTALL_HTTPS_PORT, 443) and the first three bytes of the private /29 Caddy's admin API lives on
# (ND_INSTALL_ADMIN_NET, default 10.255.77).
# One server setting is saved there too and may change on any run: ND_PRUNE_IMAGE_LAYERS (default true; false where
# other software shares this server's Docker, because the server's start-up clear of unused layers is daemon-wide).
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

Installs Nomad Deploy on this server: Docker (if missing), then the server, Postgres and Caddy as
containers, then prints a one-time setup link for the owner. Never asks a question. Safe to run again.

Options:
  --dry-run            Run every check and print what would be done. Changes nothing, installs nothing.
  --json               Print one JSON object on stdout at the end. Progress goes to stderr.
  --public-url <url>   The address people will use: http:// and this server's IPv4 address, for example
                       http://203.0.113.7. No port, no IPv6 address and no domain name yet (the automatic app
                       addresses are built from the IPv4 address; domain names come in a later version).
                       Default: http://<this server's address on its default route>.
  --image <ref>        Use this published server image.
  --build-from <path>  Build the server image here from a checkout of the source (needs <path>/apps/server/Dockerfile).
                       One of --image or --build-from is required the first time; later runs reuse the last.
  --data-dir <path>    Where uploads, logs and the encryption key live on this host. Default /var/lib/nomad.
  -h, --help           Show this help.

JSON output on success (stdout):
  {"ok":true,"publicUrl":"...","setupUrl":"...or null","setupComplete":false,"keyFile":"...","dataDir":"...",
   "version":"...","changed":["..."]}      (a dry run adds "dryRun":true and "plan":[...], and has no setupUrl)
On failure:
  {"ok":false,"error":{"code":"...","message":"...","hint":"..."}}   and the exit code below.
A dry run reports every failing check (the first one is "error", the rest are in "otherFailures").

Exit codes:
   0  success (or a dry run where every check passed)
   1  unexpected failure: read the messages above it
   2  bad usage (a --public-url that is a domain name, has a port or is an IPv6 address, for one), or the
      flags conflict with an existing install
  10  not running as root: run it with sudo
  11  unsupported operating system (supported: Ubuntu 22.04 and 24.04, Debian 12)
  12  unsupported CPU architecture (supported: x86-64 and arm64)
  13  too little memory (minimum 2 GB)
  14  too little free disk space (minimum 10 GB for Docker, 1 GB for the data directory)
  15  port 80 or 443 is already in use by something else
  16  Docker is missing and could not be installed (or would not start)
  17  Docker is too old (24 or newer), or its compose plugin is missing
  18  no server image: pass --image <ref> or --build-from <path>
  19  cannot work out this server's address: pass --public-url
  20  a required file is missing (compose.yml or nd-admin next to this script, or the Dockerfile)
  21  the server image could not be pulled or built
  22  the containers did not start
  23  the server did not become healthy in time
  24  the automatic builder image could not be prepared
  25  could not install nd-admin or get the setup link
  26  another run of this installer is already going (wait for it; only one runs at a time)
  27  Docker on this server comes from snap, which cannot work (remove it; the installer then installs Docker itself)
  28  this update would change Postgres to another major version, which cannot read the existing data (nothing was changed)
  29  the database could not be saved before the server was replaced (nothing was changed)
  30  the Postgres or Caddy image could not be pulled (a registry or network problem, not a container problem)

What it does, in order: checks the machine; installs Docker from Docker's official apt repository if it is
missing; creates the private networks and volumes; writes /opt/nomad/.env (readable by root only) and
compose.yml; starts Postgres, the server and Caddy; waits for the server's health route; prepares the
automatic builder image; installs nd-admin into /usr/local/bin; prints the setup link. The only network
traffic is Docker's apt repository, image pulls, and the builder image. Nothing is reported anywhere. (App
addresses resolve through the public sslip.io DNS service: a lookup of a name, nothing about this server is sent.)

The server expects Docker to itself: when it starts it removes unused image layers on this Docker, which would
also touch layers other software sharing this Docker keeps. Do not install it on a shared Docker.

Running it again keeps the database password and the encryption key, never recreates a volume, restarts only
what changed, and prints a new setup link only if setup is not complete.

The encryption key is created on first start at <data dir>/secrets/secret.key. Back it up. Without it
every stored secret (environment variable values, tokens' secrets, integration credentials) is lost.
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
  if [ "$LOCK_HELD" = 1 ]; then rm -rf "$LOCK_DIR"; LOCK_HELD=0; fi
  if [ "$rc" -ne 0 ] && [ "$REPORTED" = 0 ]; then
    # Something failed that no check expected (a command under set -e), or the run was interrupted.
    if [ "$JSON" = 1 ]; then
      printf '{"ok":false,"error":{"code":"unexpected","message":"The installer stopped unexpectedly (status %s).","hint":"Read the messages above it on stderr, fix the cause, and run it again: it is safe to repeat."}}\n' "$rc"
    fi
    say "error: the installer stopped unexpectedly (status $rc)."
    say "  Read the messages above it, fix the cause, and run it again: it is safe to repeat. Nothing it had finished is undone, and it keeps the database password and the key."
    exit 1
  fi
  if [ "$rc" -ne 0 ] && [ "$DRY_RUN" = 0 ] && [ -f "${ENV_FILE:-/nonexistent}" ]; then
    say "The install stopped part way. Run it again with the same flags: it keeps what was made and does the rest."
  fi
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
  sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1
}
# A setting that tests override through ND_INSTALL_* and that is saved in the env file. Nothing given: the saved value
# wins, then the default, so a re-run does not quietly put the default back. A different value given for an existing
# install is refused: applying it would recreate containers on another range, port or name while the old ones run.
# "Installed" means the server has started at least once (the marker is written when it first answers) or its container
# exists. A run that stopped before that, for example on a range that clashes with another Docker network, saved its
# settings but never ran anything on them, so a retry may change them: that is the documented way out of exit 22.
install_started() { [ -f "$INSTALL_DIR/.started" ] || { have docker && docker inspect "$(env_get ND_NAME)-server" </dev/null >/dev/null 2>&1; }; }
settle() { # label variable given default env-key  (sets SETTLED)
  saved="$(env_get "$5")"
  if [ -n "$3" ] && [ -n "$saved" ] && [ "$3" != "$saved" ]; then
    if install_started; then
      fail_now usage $EX_USAGE "This server is already installed with $1 $saved, not $3." \
        "Run it without setting $2. To change it: stop the containers (docker compose -p $(env_get ND_NAME) --env-file $ENV_FILE down; the data volumes are kept), edit $5 in $ENV_FILE, and run this again."
    fi
    say "note: an earlier run saved $1 $saved but never started the server, so $3 replaces it."
  fi
  SETTLED="${3:-${saved:-$4}}"
}
settle_saved_settings() {
  settle "the name prefix" ND_INSTALL_NAME "${ND_INSTALL_NAME:-}" nomad ND_NAME; NAME="$SETTLED"
  settle "HTTP port" ND_INSTALL_HTTP_PORT "${ND_INSTALL_HTTP_PORT:-}" 80 ND_HTTP_PORT; HTTP_PORT="$SETTLED"
  settle "HTTPS port" ND_INSTALL_HTTPS_PORT "${ND_INSTALL_HTTPS_PORT:-}" 443 ND_HTTPS_PORT; HTTPS_PORT="$SETTLED"
  settle "the private admin network range" ND_INSTALL_ADMIN_NET "${ND_INSTALL_ADMIN_NET:-}" 10.255.77 ND_ADMIN_NET; ADMIN_NET="$SETTLED"
  # Not refused when it differs: changing it only changes what the server does at its next start. Given wins, then saved, then true.
  PRUNE_LAYERS="${ND_PRUNE_IMAGE_LAYERS:-$(env_get ND_PRUNE_IMAGE_LAYERS)}"; PRUNE_LAYERS="${PRUNE_LAYERS:-true}"
  case "$PRUNE_LAYERS" in
    true|false) ;;
    *) fail_now usage $EX_USAGE "ND_PRUNE_IMAGE_LAYERS must be true or false, but it is \"$PRUNE_LAYERS\"." \
         "Set ND_PRUNE_IMAGE_LAYERS=false where other software shares this server's Docker, or leave it unset." ;;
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

parse_args() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --dry-run) DRY_RUN=1 ;;
      --json) JSON=1 ;;
      -h|--help) usage; exit 0 ;;
      --public-url|--image|--build-from|--data-dir)
        [ $# -ge 2 ] || fail_now usage $EX_USAGE "$1 needs a value." "Run install.sh --help."
        case "$1" in
          --public-url) PUBLIC_URL_FLAG="$2" ;;
          --image) IMAGE_FLAG="$2" ;;
          --build-from) BUILD_FROM="$2" ;;
          --data-dir) DATA_DIR_FLAG="$2" ;;
        esac
        shift ;;
      --public-url=*) PUBLIC_URL_FLAG="${1#*=}" ;;
      --image=*) IMAGE_FLAG="${1#*=}" ;;
      --build-from=*) BUILD_FROM="${1#*=}" ;;
      --data-dir=*) DATA_DIR_FLAG="${1#*=}" ;;
      *) fail_now usage $EX_USAGE "Unknown option \"$1\"." "Run install.sh --help for the list of options." ;;
    esac
    shift
  done
  if [ -n "$IMAGE_FLAG" ] && [ -n "$BUILD_FROM" ]; then
    fail_now usage $EX_USAGE "--image and --build-from cannot be used together." "Pick one: a published image, or a local build."
  fi
  if [ -n "$BUILD_FROM" ] && [ -d "$BUILD_FROM" ]; then BUILD_FROM="$(cd "$BUILD_FROM" && pwd)"; fi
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
  OS_RELEASE="${ND_INSTALL_OS_RELEASE:-/etc/os-release}"
  OS_ID="$(os_get ID)"; OS_VERSION="$(os_get VERSION_ID)"; OS_CODENAME="$(os_get VERSION_CODENAME)"
  case "$OS_ID:$OS_VERSION" in
    ubuntu:22.04|ubuntu:24.04|debian:12) ok "operating system ${OS_ID} ${OS_VERSION} (${OS_CODENAME})" ;;
    *) check_fail unsupported_os $EX_OS "Unsupported operating system: ${OS_ID:-unknown} ${OS_VERSION:-unknown}." \
         "Use a fresh Ubuntu 22.04, Ubuntu 24.04 or Debian 12 server." ;;
  esac
  ARCH="${ND_INSTALL_ARCH:-$(uname -m)}"
  case "$ARCH" in
    x86_64|amd64|aarch64|arm64) ok "architecture $ARCH" ;;
    *) check_fail unsupported_arch $EX_ARCH "Unsupported CPU architecture: $ARCH." "Use an x86-64 or arm64 server." ;;
  esac
}

check_memory() {
  mem="${ND_INSTALL_MEM_MB:-$(awk '/^MemTotal:/ { print int($2 / 1024) }' /proc/meminfo 2>/dev/null || true)}"
  if [ -z "$mem" ]; then
    check_fail memory_unknown $EX_MEMORY "Cannot read how much memory this server has." "Check that /proc/meminfo is readable, or use a normal Linux server."
  elif [ "$mem" -lt "$MIN_MEM_MB" ]; then
    check_fail too_little_memory $EX_MEMORY "This server has ${mem} MB of memory; the minimum is 2 GB." \
      "Use a server with at least 2 GB of memory (or add swap and a larger plan). Nothing was changed."
  else ok "memory ${mem} MB"; fi
}

free_mb() { # path: free MB on the filesystem holding the nearest existing parent
  p="$1"
  while [ ! -e "$p" ] && [ "$p" != "/" ]; do p="$(dirname "$p")"; done
  df -Pk "$p" 2>/dev/null | awk 'NR == 2 { print int($4 / 1024) }'
}
check_disk() {
  docker_root="/var/lib/docker"; [ -d "$docker_root" ] || docker_root="/var/lib"
  d1="${ND_INSTALL_DISK_MB:-$(free_mb "$docker_root")}"
  d2="${ND_INSTALL_DISK_MB:-$(free_mb "$DATA_DIR")}"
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
    have systemctl && systemctl enable --now docker </dev/null >&2 2>&1 || true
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
    curl -fsSL --connect-timeout 20 --max-time 120 --retry 3 --retry-delay 2 "https://download.docker.com/linux/${OS_ID}/gpg" -o /etc/apt/keyrings/docker.asc </dev/null &&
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
resolve_sources() {
  HERE=""
  # Run as `curl ... | sh`, $0 is "sh", not a file: then the files can only come from --build-from.
  if [ -f "$0" ]; then HERE="$(cd "$(dirname "$0")" && pwd)"; fi
  SRC_COMPOSE=""; SRC_ADMIN=""
  for d in "$HERE" "${BUILD_FROM:+$BUILD_FROM/install}"; do
    [ -n "$d" ] || continue
    if [ -z "$SRC_COMPOSE" ] && [ -f "$d/compose.yml" ]; then SRC_COMPOSE="$d/compose.yml"; fi
    if [ -z "$SRC_ADMIN" ] && [ -f "$d/nd-admin" ]; then SRC_ADMIN="$d/nd-admin"; fi
  done
  if [ -z "$SRC_COMPOSE" ] || [ -z "$SRC_ADMIN" ]; then
    check_fail files_missing $EX_FILES "compose.yml and nd-admin were not found next to this script${BUILD_FROM:+ or in $BUILD_FROM/install}." \
      "Run install.sh from a copy of the install/ folder (it holds install.sh, compose.yml and nd-admin), not on its own."
  else ok "install files found in $(dirname "$SRC_COMPOSE")"; fi

  # The image: a flag wins, then what the last install used, then the built-in default.
  IMAGE="$(env_get ND_IMAGE)"
  IMAGE_MODE="reuse"
  if [ -n "$IMAGE_FLAG" ]; then IMAGE="$IMAGE_FLAG"; IMAGE_MODE="pull"
  elif [ -n "$BUILD_FROM" ]; then
    IMAGE="nomad-server:local"; IMAGE_MODE="build"
    if [ ! -f "$BUILD_FROM/apps/server/Dockerfile" ]; then
      check_fail files_missing $EX_FILES "$BUILD_FROM/apps/server/Dockerfile does not exist." "--build-from must point at a checkout of the Nomad Deploy source."
    fi
  elif [ -z "$IMAGE" ] && [ -n "$DEFAULT_IMAGE" ]; then IMAGE="$DEFAULT_IMAGE"; IMAGE_MODE="pull"
  fi
  if [ -z "$IMAGE" ]; then
    check_fail no_image $EX_NO_IMAGE "No server image to use: nothing is published yet and no flag was given." \
      "Pass --image <reference> to use a published image, or --build-from <path to a checkout> to build it here."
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
  [ -n "$PUBLIC_URL" ] || PUBLIC_URL="$(env_get ND_PUBLIC_BASE_URL)"
  if [ -z "$PUBLIC_URL" ]; then
    # Read from the routing table: nothing is sent anywhere.
    addr=""
    if have ip; then addr="$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n 1)"; fi
    if [ -z "$addr" ] && have hostname; then addr="$(hostname -I 2>/dev/null | awk '{ print $1 }')"; fi
    if [ -z "$addr" ]; then
      check_fail no_address $EX_NO_ADDRESS "Cannot work out this server's address." "Pass the address people will use, for example --public-url http://203.0.113.7"
      PUBLIC_URL="http://unknown"
    else
      PUBLIC_URL="http://$addr"
      if private_ip "$addr"; then
        warn "the address found, $addr, is a private one. If this server sits behind NAT (many clouds do), run again with --public-url http://<its public address>."
      fi
    fi
  fi
  case "$PUBLIC_URL" in
    http://*|https://*) ;;
    *) check_fail usage $EX_USAGE "--public-url must start with http:// or https://, but it is \"$PUBLIC_URL\"." "Example: --public-url http://203.0.113.7"; PUBLIC_URL="http://unknown" ;;
  esac
  PUBLIC_URL="${PUBLIC_URL%/}"
  PUBLIC_HOST="${PUBLIC_URL#*://}"; PUBLIC_HOST="${PUBLIC_HOST%%[/?#]*}"
  # What can work in this version: the automatic app addresses are built from the server's IPv4 address
  # (<app>-<project>.<ip>.sslip.io) and the addresses the server reports carry no port. Domains arrive in phase 2.
  supported="This version supports http:// and the server's IPv4 address alone, for example --public-url http://203.0.113.7. Domain names, ports and IPv6 addresses come in a later version."
  bad=""
  case "$PUBLIC_HOST" in
    \[*) bad="is an IPv6 address, which the installer does not support yet" ;;
    *:*) bad="has a port, and the addresses this version reports carry no port" ;;
    *) ipv4_ok "$PUBLIC_HOST" || bad="is not an IPv4 address (a domain name cannot work yet)" ;;
  esac
  if [ -n "$bad" ]; then
    check_fail usage $EX_USAGE "The public address \"$PUBLIC_URL\" ${bad}." "$supported"
    PUBLIC_URL="http://unknown"; PUBLIC_HOST="unknown"
  fi
  ok "public address: ${PUBLIC_URL}"
}

resolve_data_dir() {
  existing="$(env_get ND_DATA_DIR)"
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
      "Run it without --data-dir. To move the data, stop the containers, move the directory, edit ND_DATA_DIR in $ENV_FILE, and run this again."
  fi
  KEY_FILE="$DATA_DIR/secrets/secret.key"
}

# ----------------------------------------------------------------------------------------------------------
# Doing it
# ----------------------------------------------------------------------------------------------------------
compose() { docker compose -p "$NAME" --env-file "$ENV_FILE" -f "$INSTALL_DIR/compose.yml" "$@" </dev/null >&2; }

write_files() {
  step "Writing the install files in $INSTALL_DIR"
  mkdir -p "$INSTALL_DIR" "$DATA_DIR/data"
  # Uploaded sources, build logs and the key's folder: root only (the server runs as root; nothing else reads them).
  mkdir -p "$DATA_DIR/secrets"
  chmod 700 "$DATA_DIR" "$DATA_DIR/data" "$DATA_DIR/secrets"
  chmod 755 "$INSTALL_DIR"

  PASSWORD="$(env_get ND_POSTGRES_PASSWORD)"
  [ -n "$PASSWORD" ] || PASSWORD="$(random_hex)"
  new="$INSTALL_DIR/.env.new"
  ( umask 077
    cat > "$new" <<EOF
# Written by install.sh. Readable by root only: it holds the database password. Do not share it.
ND_NAME=$NAME
ND_IMAGE=$IMAGE
ND_POSTGRES_PASSWORD=$PASSWORD
ND_PUBLIC_BASE_URL=$PUBLIC_URL
ND_DATA_DIR=$DATA_DIR
ND_HTTP_PORT=$HTTP_PORT
ND_HTTPS_PORT=$HTTPS_PORT
ND_ADMIN_NET=$ADMIN_NET
ND_PRUNE_IMAGE_LAYERS=$PRUNE_LAYERS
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
  [ -n "${SRC_COMPOSE:-}" ] || return 0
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
      run docker build -f "$BUILD_FROM/apps/server/Dockerfile" -t "$IMAGE" "$BUILD_FROM" ||
        fail_now image_build $EX_IMAGE "Building the server image failed." "Read the build output above, fix the cause, and run this again."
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
pull_platform_images() {
  imgs="$(docker compose -p "$NAME" --env-file "$ENV_FILE" -f "$INSTALL_DIR/compose.yml" config --images </dev/null 2>/dev/null | sort -u)" ||
    fail_now start $EX_START "Docker could not read the compose file." "Read the compose output with 'docker compose -p ${NAME} --env-file ${ENV_FILE} -f ${INSTALL_DIR}/compose.yml config', then run this again."
  for img in $imgs; do
    [ "$img" != "$IMAGE" ] || continue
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

# Caddy has no route to the server itself, only to apps, so the server's own address is routed here once, to the server's fixed address on the admin network (so Caddy is seen at one known address, which ND_TRUST_PROXY names)
# (by host name). shortcut: written by the installer and not by the server; move it into the server's
# start-up when it learns the public address matters for more than this.
set_control_route() {
  docker exec -e ND_CTRL_HOST="$PUBLIC_HOST" -e ND_CTRL_DIAL="${ADMIN_NET}.3:3000" "$SERVER" node -e '
const base = process.env.ND_CADDY_ADMIN_URL, host = process.env.ND_CTRL_HOST, dial = process.env.ND_CTRL_DIAL;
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

json_field() { # json key  (string values only)
  printf '%s' "$1" | sed -n "s/.*\"$2\":\"\\([^\"]*\\)\".*/\\1/p" | head -n 1
}

finish() { # setup_url setup_complete version changed
  if [ "$JSON" = 1 ]; then
    printf '{"ok":true,"publicUrl":"%s","setupUrl":%s,"setupComplete":%s,"keyFile":"%s","dataDir":"%s","version":%s,"changed":[%s]}\n' \
      "$(json_str "$PUBLIC_URL")" "$(json_or_null "$1")" "$2" "$(json_str "$KEY_FILE")" "$(json_str "$DATA_DIR")" "$(json_or_null "$3")" "$4"
    return
  fi
  printf '\nNomad Deploy is running.\n\n'
  printf '  Dashboard:  %s\n' "$PUBLIC_URL"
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
    printf '\nNext: create a token for the CLI or an agent: nd-admin token create --name <name>\n'
    printf 'More on this server: nd-admin status\n'
  else
    printf '\nNext: open the setup link, create the owner account, then log the CLI in.\n'
    printf 'More on this server: nd-admin status   |   nd-admin token create --name <name>\n'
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
    printf '{"ok":true,"dryRun":true,"publicUrl":"%s","setupUrl":null,"setupComplete":null,"keyFile":"%s","dataDir":"%s","version":null,"plan":[%s]}\n' \
      "$(json_str "$PUBLIC_URL")" "$(json_str "$KEY_FILE")" "$(json_str "$DATA_DIR")" "$steps"
  fi
  exit 0
}

main() {
  trap on_exit EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
  parse_args "$@"
  ENV_FILE="$INSTALL_DIR/.env"
  settle_saved_settings
  SERVER="${NAME}-server"; POSTGRES="${NAME}-postgres"; CADDY="${NAME}-caddy"; APPS_NET="${NAME}-apps"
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
  check_postgres_major

  if [ "$DRY_RUN" = 1 ]; then
    installed=""; [ -f "$ENV_FILE" ] && installed=1
    if [ -n "$installed" ]; then
      plan "keep the existing database password and encryption key, the name ${NAME}, ports ${HTTP_PORT} and ${HTTPS_PORT} and the private admin network ${ADMIN_NET}.0/29; only change what differs, with docker compose up -d"
      plan "when the server container runs a different image from the one to be used (an update): save the database first to $DATA_DIR/backups (mode 600, the newest ${KEEP_DUMPS} kept), then replace it; a change of Postgres's major version is refused"
    else
      plan "create the directories $DATA_DIR/data and $DATA_DIR/secrets (mode 700) and $INSTALL_DIR"
      plan "write $ENV_FILE (mode 600, with a new random database password that is never printed) and $INSTALL_DIR/compose.yml"
    fi
    plan "create the Docker network ${APPS_NET} (Caddy, the server and the app containers join it; private networks and volumes are created by compose)"
    case "$IMAGE_MODE" in
      build) plan "build the server image $IMAGE from $BUILD_FROM/apps/server/Dockerfile" ;;
      pull) plan "pull the server image $IMAGE" ;;
      *) plan "reuse the server image $IMAGE" ;;
    esac
    plan "start ${POSTGRES} (postgres:17.6-alpine, not published), ${SERVER} (migrations run on start), ${CADDY} (caddy:2.11.2-alpine, ports ${HTTP_PORT} and ${HTTPS_PORT})"
    plan "wait up to ${READY_WAIT_SECONDS}s for the server's health route (/v1/health)"
    plan "route ${PUBLIC_HOST} to the server through Caddy (over the private admin network, which is the only address the server trusts forwarded headers from)"
    plan "prepare the automatic builder image (downloads BuildKit and Railpack, once)"
    plan "install nd-admin to $BIN_DIR/nd-admin"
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
  get_image
  pull_platform_images

  before_pg="$(container_state "$POSTGRES")"; before_server="$(container_state "$SERVER")"; before_caddy="$(container_state "$CADDY")"
  step "Starting Postgres"
  compose up -d postgres ||
    fail_now start $EX_START "Could not start Postgres." "Read the output above. If it names the network ${ADMIN_NET}.0/29, set ND_INSTALL_ADMIN_NET to a free private range and run again."
  step "Starting the server (it runs its database migrations)"
  backup_before_upgrade
  compose up -d server || fail_now start $EX_START "Could not start the server container." "Read the output above, then run this again."
  step "Starting Caddy"
  compose up -d caddy || fail_now start $EX_START "Could not start Caddy." "Read the output above (a port conflict names the port), then run this again."

  step "Waiting for the server to answer its health route"
  wait_healthy "$SERVER" || fail_now not_ready $EX_NOT_READY "The server did not become healthy within ${READY_WAIT_SECONDS} seconds." \
    "Read the server's log above (docker logs ${SERVER}). A common cause is a bad ND_ setting or an unreachable database. Run this again after fixing it."
  set_control_route || fail_now not_ready $EX_NOT_READY "Caddy did not accept the route to the server." "Check 'docker logs ${CADDY}' and 'docker logs ${SERVER}', then run this again."
  docker exec "$SERVER" test -f /secrets/secret.key </dev/null || fail_now not_ready $EX_NOT_READY "The server started but has not created its encryption key." "Check 'docker logs ${SERVER}'."
  : > "$INSTALL_DIR/.started" # from here on the saved name, ports and range are the install's (see settle)
  ok "server healthy, address routed, encryption key present"

  step "Preparing the automatic builder image (first install only; this downloads BuildKit and Railpack)"
  docker exec "$SERVER" node -e 'import("./src/build/railpack.ts").then((m) => m.ensureBuilderImage((l) => console.error(l))).then(() => process.exit(0), (e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); })' </dev/null >&2 ||
    fail_now builder $EX_BUILDER "Could not prepare the automatic builder image." "Read the output above (it needs to download from Docker Hub, ghcr.io and GitHub), then run this again: it is safe to repeat."
  ok "builder image ready"

  step "Installing nd-admin"
  mkdir -p "$BIN_DIR"
  if [ -f "$BIN_DIR/nd-admin" ] && cmp -s "$SRC_ADMIN" "$BIN_DIR/nd-admin"; then ok "nd-admin unchanged"
  else
    { cp "$SRC_ADMIN" "$BIN_DIR/nd-admin" && chmod 755 "$BIN_DIR/nd-admin"; } ||
      fail_now admin $EX_ADMIN "Could not install nd-admin into $BIN_DIR." "Check that the directory is writable."
    ok "nd-admin installed at $BIN_DIR/nd-admin"
  fi

  step "Getting the setup link"
  admin() { ND_SERVER_CONTAINER="$SERVER" "$BIN_DIR/nd-admin" "$@" </dev/null; }
  status_json="$(admin status --json 2>/dev/null)" || fail_now admin $EX_ADMIN "nd-admin status failed." "Run 'nd-admin status' by hand to see why, then run this again."
  SETUP_URL=""; SETUP_COMPLETE=false
  case "$status_json" in *'"setupComplete":true'*) SETUP_COMPLETE=true ;; esac
  if [ "$SETUP_COMPLETE" = false ]; then
    link_json="$(admin setup-link --json 2>/dev/null)" || fail_now admin $EX_ADMIN "nd-admin setup-link failed." "Run 'nd-admin setup-link' by hand to see why."
    case "$link_json" in
      *'"status":"setup_complete"'*) SETUP_COMPLETE=true ;;
      *) SETUP_URL="$(json_field "$link_json" url)"
         [ -n "$SETUP_URL" ] || fail_now admin $EX_ADMIN "nd-admin printed no setup link." "Run 'nd-admin setup-link' by hand to see why." ;;
    esac
  fi

  VERSION="$(docker exec "$SERVER" node -e 'fetch("http://127.0.0.1:"+(process.env.ND_PORT||3000)+"/v1/health").then((r)=>r.text()).then(console.log)' </dev/null 2>/dev/null | sed -n 's/.*"version":"\([^"]*\)".*/\1/p')"

  changed=""
  [ "$before_pg" = "$(container_state "$POSTGRES")" ] || changed="${changed}${changed:+,}\"postgres\""
  [ "$before_server" = "$(container_state "$SERVER")" ] || changed="${changed}${changed:+,}\"server\""
  [ "$before_caddy" = "$(container_state "$CADDY")" ] || changed="${changed}${changed:+,}\"caddy\""
  [ -n "$changed" ] || say "Nothing needed changing: every container was already running the right version."
  finish "$SETUP_URL" "$SETUP_COMPLETE" "$VERSION" "$changed"
}

main "$@"
