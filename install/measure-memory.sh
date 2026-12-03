#!/bin/sh
# Samples the memory of the three platform containers (server, Postgres, Caddy) and of any app or builder
# container the platform started, for a number of seconds, then prints median and highest per container and
# for the platform as a whole. Apps are the containers on the <name>-apps network; builders are found by label
# (a builder has no per-install marker, so on a daemon shared with another install their builds show up too).
# Read-only: it only runs `docker ps`, `docker stats` and `docker exec ... cat`.
# Needs Docker and the standard tools (awk, sort, sed). POSIX sh; also runs under busybox.
#
# The figure is what `docker stats` reports: the container's cgroup memory including its page cache, minus
# the inactive file cache on cgroup v2 (the part the kernel drops first). anon and file come from the same
# cgroup, read once at the end. See docs/measurements.md for what each figure means and where it misleads.
#
#   sh measure-memory.sh [--name nomad] [--seconds 120] [--interval 5] [--json]
set -eu

NAME=nomad
SECONDS_TOTAL=120
INTERVAL=5
JSON=0

usage() {
  cat <<'EOF'
Usage: measure-memory.sh [--name <prefix>] [--seconds <n>] [--interval <n>] [--json]

  --name      container name prefix, the installer's CAMP_INSTALL_NAME (default: nomad)
  --seconds   how long to sample (default: 120)
  --interval  seconds between samples; each docker stats call itself takes about 2 s (default: 5)
  --json      print one JSON document instead of the table

Run it while the platform is idle, again while an app is live, and again during a build.
Exit codes: 0 done, 2 bad arguments, 3 no platform container is running, 4 Docker is not usable.
EOF
}

die() { printf '%s\n' "$2" >&2; exit "$1"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --name|--seconds|--interval)
      [ $# -ge 2 ] || die 2 "$1 needs a value."
      case "$1" in --name) NAME=$2 ;; --seconds) SECONDS_TOTAL=$2 ;; --interval) INTERVAL=$2 ;; esac
      shift 2 ;;
    --json) JSON=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die 2 "Unknown argument: $1" ;;
  esac
done
case "$SECONDS_TOTAL$INTERVAL" in *[!0-9]*|'') die 2 "--seconds and --interval must be whole numbers." ;; esac
[ "$INTERVAL" -gt 0 ] || die 2 "--interval must be at least 1."
case "$NAME" in ''|*[!A-Za-z0-9_.-]*) die 2 "--name must be letters, digits, dot, dash or underscore." ;; esac

docker version >/dev/null 2>&1 || die 4 "Cannot talk to Docker. Run this as root or as a user in the docker group."

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT INT TERM
samples=$work/samples # sample number, tab, container, tab, MiB

running() { # platform containers, then everything the platform started (apps and builders)
  docker ps --filter "name=^${NAME}-(server|postgres|caddy)\$" --format '{{.Names}}'
  docker ps --filter "network=${NAME}-apps" --format '{{.Names}}'
  docker ps --filter "label=dev.nomad-deploy.role=builder" --format '{{.Names}}'
}

# "12.5MiB / 1.9GiB" -> MiB, from the first half only.
# shellcheck disable=SC2016 # awk program, no shell expansion wanted
to_mib='
function mib(s,   n, u) {
  n = s + 0; u = s; sub(/^[0-9.]+/, "", u)
  if (u == "B") return n / 1048576
  if (u == "kB") return n * 1000 / 1048576
  if (u == "KiB") return n / 1024
  if (u == "MB") return n * 1000000 / 1048576
  if (u == "MiB") return n
  if (u == "GB") return n * 1000000000 / 1048576
  if (u == "GiB") return n * 1024
  return -1
}
{ split($2, a, " / "); v = mib(a[1]); if (v >= 0) printf "%d\t%s\t%.2f\n", i, $1, v }'

i=0
end=$(( $(date +%s) + SECONDS_TOTAL ))
while :; do
  i=$((i + 1))
  names=$(running | sort -u | tr '\n' ' ')
  [ -n "$names" ] || die 3 "No container named ${NAME}-server, ${NAME}-postgres or ${NAME}-caddy is running."
  # shellcheck disable=SC2086 # one argument per container name
  docker stats --no-stream --format '{{.Name}}	{{.MemUsage}}' $names 2>/dev/null | awk -F'\t' -v i="$i" "$to_mib" >>"$samples"
  [ "$(date +%s)" -lt "$end" ] || break
  sleep "$INTERVAL"
done

# n, median, highest of the numbers on stdin.
summary() { sort -n | awk '{ v[NR] = $1 } END { m = (NR % 2) ? v[(NR + 1) / 2] : (v[NR / 2] + v[NR / 2 + 1]) / 2; printf "%d %.1f %.1f", NR, m, v[NR] }'; }
role() { case "$1" in "${NAME}-server"|"${NAME}-postgres"|"${NAME}-caddy") echo platform ;; nd-builder-*) echo builder ;; *) echo app ;; esac; }

# Per sample, the platform's three containers added up (a sample missing one is left out of the total).
total=$(awk -F'\t' -v s="${NAME}-server" -v p="${NAME}-postgres" -v c="${NAME}-caddy" \
  '$2 == s || $2 == p || $2 == c { sum[$1] += $3; n[$1]++ } END { for (k in sum) if (n[k] == 3) print sum[k] }' "$samples" | summary)
[ "${total%% *}" -gt 0 ] || die 3 "The server, Postgres and Caddy were never all running in the same sample."

# Read once at the end, from inside each container: the cgroup split (anon, file), the cgroup's high-water mark since
# the container started (memory.peak: includes reclaimable cache, so it can read high), and PID 1's resident set.
# The reading process (`docker exec ... sh`) is itself a few MiB inside the cgroup, so these are a little high.
extras_of() {
  docker exec "$1" sh -c 'cat /sys/fs/cgroup/memory.stat 2>/dev/null || cat /sys/fs/cgroup/memory/memory.stat
    echo "peak $(cat /sys/fs/cgroup/memory.peak 2>/dev/null || cat /sys/fs/cgroup/memory/memory.max_usage_in_bytes 2>/dev/null)"
    sed -n "s/^VmRSS:[^0-9]*\([0-9]*\).*/rss \1/p" /proc/1/status' 2>/dev/null |
    awk '$1 == "anon" || $1 == "total_rss" { a = $2 } $1 == "file" || $1 == "total_cache" { f = $2 } $1 == "peak" { p = $2 } $1 == "rss" { r = $2 }
      END { printf "%.1f %.1f %.1f %.1f", a / 1048576, f / 1048576, p / 1048576, r / 1024 }'
}

# The host's own use, where this script runs (meaningful on a real server; on Docker Desktop it is the VM's, not yours).
host_total=0 host_avail=0 host_dockerd=0 host_containerd=0
if [ -r /proc/meminfo ]; then
  host_total=$(awk '/^MemTotal:/ { printf "%.0f", $2 / 1024 }' /proc/meminfo)
  host_avail=$(awk '/^MemAvailable:/ { printf "%.0f", $2 / 1024 }' /proc/meminfo)
  host_dockerd=$(ps -eo comm=,rss= 2>/dev/null | awk '$1 == "dockerd" { s += $2 } END { printf "%.0f", s / 1024 }')
  host_containerd=$(ps -eo comm=,rss= 2>/dev/null | awk '$1 == "containerd" { s += $2 } END { printf "%.0f", s / 1024 }')
fi

names=$(awk -F'\t' '{ print $2 }' "$samples" | sort -u)
rows=$work/rows
for n in $names; do
  # shellcheck disable=SC2046 # summary and extras_of print space-separated numbers
  set -- $(awk -F'\t' -v n="$n" '$2 == n { print $3 }' "$samples" | summary) $(extras_of "$n")
  printf '%s %s %s %s %s %s %s %s %s\n' "$(role "$n")" "$n" "$1" "$2" "$3" "${4:-0}" "${5:-0}" "${6:-0}" "${7:-0}" >>"$rows"
done
sort "$rows" -o "$rows"
# shellcheck disable=SC2086 # three numbers
set -- $total

if [ "$JSON" -eq 1 ]; then
  awk -v prefix="$NAME" -v secs="$SECONDS_TOTAL" -v samples="$i" -v tn="$1" -v tm="$2" -v tx="$3" \
    -v ht="$host_total" -v ha="$host_avail" -v hd="$host_dockerd" -v hc="$host_containerd" '
    BEGIN { printf "{\"prefix\":\"%s\",\"seconds\":%d,\"samples\":%d,\"containers\":[", prefix, secs, samples }
    { printf "%s{\"role\":\"%s\",\"name\":\"%s\",\"samples\":%d,\"medianMiB\":%s,\"maxMiB\":%s,\"anonMiB\":%s,\"fileMiB\":%s,\"cgroupPeakMiB\":%s,\"pid1RssMiB\":%s}", (NR > 1 ? "," : ""), $1, $2, $3, $4, $5, $6, $7, $8, $9 }
    END {
      printf "],\"platform\":{\"samples\":%d,\"medianMiB\":%s,\"maxMiB\":%s},", tn, tm, tx
      printf "\"host\":{\"memTotalMiB\":%d,\"memAvailableMiB\":%d,\"dockerdRssMiB\":%d,\"containerdRssMiB\":%d}}\n", ht, ha, hd, hc
    }' "$rows"
else
  printf 'Memory of %s containers: %d samples over about %d s (docker stats; MiB)\n\n' "$NAME" "$i" "$SECONDS_TOTAL"
  printf '%-10s %-34s %7s %9s %9s %9s %9s %9s %9s\n' ROLE CONTAINER SAMPLES MEDIAN HIGHEST ANON FILE CG-PEAK PID1-RSS
  awk '{ printf "%-10s %-34s %7d %9.1f %9.1f %9.1f %9.1f %9.1f %9.1f\n", $1, $2, $3, $4, $5, $6, $7, $8, $9 }' "$rows"
  printf '%-10s %-34s %7d %9.1f %9.1f\n' platform "all three added up" "$1" "$2" "$3"
  if [ "$host_avail" -gt 0 ]; then
    printf '\nThis machine:%d MiB total, %d MiB available; dockerd %d MiB, containerd %d MiB resident\n' "$host_total" "$host_avail" "$host_dockerd" "$host_containerd"
  fi
fi
