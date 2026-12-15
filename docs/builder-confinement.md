# How the automatic builder is confined

Build scripts from a user's repository run inside one builder container (rootless BuildKit running Railpack's frontend, `moby/buildkit:v0.34.2-rootless`). Before this task that container ran with `seccomp=unconfined` and `apparmor=unconfined` on Docker's default bridge. This page says what it runs with now, what is still relaxed and why, and how to check it.

Not covered: Dockerfile builds. They run inside the Docker daemon (`buildImage` in `docker/images.ts`), with CPU, memory and time limits but no process limit and no network separation from the host. Hardening them is part of L4 (isolation for people you do not trust).

## What rootless BuildKit needs, and the options

Source: BuildKit's `docs/rootless.md` ("Containerized deployment, Docker") and the behaviour measured below. BuildKit runs as uid 1000 and, for every build step, starts `runc` inside a user namespace made with `unshare`/`clone(CLONE_NEWUSER)`, then mounts and `pivot_root`s inside it.

| Option | What it relaxes | Used? |
|---|---|---|
| `--privileged` (BuildKit's own shortcut) | Everything: all capabilities, all devices, no seccomp, no AppArmor | No |
| `seccomp=unconfined` | Every syscall filter. The container's processes can call anything the kernel offers an unprivileged process, including `bpf`, `perf_event_open`, `ptrace` on others, `kexec`, `add_key`, and every namespace and mount call | No (was used) |
| `apparmor=unconfined` | AppArmor's file, `/proc`, `/sys`, mount and network rules for the container | No (was used) |
| `systempaths=unconfined` | Unmasks `/proc` and `/sys` paths so each step can have its own `/proc` | No: not needed, because the builder starts BuildKit with `--oci-worker-no-process-sandbox` |
| `--oci-worker-no-process-sandbox` (a `buildkitd` flag) | Build steps share the builder container's process namespace: a step can signal, and under a permissive seccomp ptrace, any process in that container, including BuildKit | Yes, as before. It stays inside the one capped, unprivileged container |
| A custom seccomp profile: Docker's default plus named calls | Only those calls | Yes |
| Docker's default AppArmor profile | Nothing extra, but it denies `mount`, which a user namespace's mounts need | Not enough |
| A custom AppArmor profile: Docker's default with `mount` and `pivot_root` allowed | Those two calls | Yes (installed by `install.sh`) |
| `rootlesskit --net=slirp4netns` or `gvisor-tap-vsock` (build steps in a network namespace of their own) | Would give steps a private network, but it is still NAT out of the builder container: it blocks nothing the builder's Docker network does not | No |

## What the builder runs with now

**seccomp** is `apps/server/src/build/builder-seccomp.json`: Docker's default profile (moby/profiles `seccomp/default.json`, the 62 rules as published) plus one rule at the end that allows, with no capability or argument condition:

`unshare`, `setns`, `clone`, `mount`, `umount2`, `pivot_root`, `sethostname`, `keyctl`

Found by starting from every call a user namespace, a mount and `runc` plausibly use and removing them one at a time, rebuilding the static-site fixture each time (kernel 6.18 on Docker Desktop's VM, BuildKit v0.34.2). These eight are each needed: without any one the builder fails to start or fails its first build step. Why each:

| Call | Why |
|---|---|
| `unshare`, `clone`, `setns` | Docker's default allows them only with `CAP_SYS_ADMIN`, or (clone) with the namespace flags masked out. `runc` makes the step's user, mount, pid, ipc and uts namespaces with them, and RootlessKit makes its own |
| `mount`, `umount2` | Mounts inside the user namespace: the root filesystem, `/proc`, `/dev`, `tmpfs`, bind mounts. Gated on `CAP_SYS_ADMIN` in the default profile |
| `pivot_root` | `runc` changes the step's root. Not in Docker's default allow list at all |
| `sethostname` | `runc` sets the step's hostname in its uts namespace. Gated on `CAP_SYS_ADMIN` in the default |
| `keyctl` | `runc` joins a new session keyring (`unable to join session keyring: ... operation not permitted`). Not in the default |

Tried and not needed here: `umount`, `setdomainname`, and the newer mount calls `fsopen`, `fsconfig`, `fsmount`, `fspick`, `move_mount`, `open_tree`, `mount_setattr` (`runc` falls back to `mount`). `clone3` stays refused with "not implemented", as in Docker's default, so libraries fall back to `clone`. Nothing else the default profile refuses is opened: no `bpf`, `perf_event_open`, `add_key`, `request_key`, `kexec_*`, module loading, `reboot`, `swapon`, `open_by_handle_at`. `apps/server/test/builder-confinement.test.ts` fails if the file differs from "default plus exactly these eight".

**AppArmor**: on a server where AppArmor is active, `install.sh` writes `/etc/apparmor.d/<name>-builder` and loads it. It is Docker's `docker-default` profile (the same text, for AppArmor ABI 3.0) with one change: `deny mount,` becomes `mount,` and `pivot_root,`. The server names it with `CAMP_BUILDER_APPARMOR` when it starts a builder. Where AppArmor is not active (Docker Desktop, some Debian setups) nothing is set and nothing applies. Not `unconfined` anywhere.

**Network**: the builder is on its own bridge, `<name>-build` (`nomad-build`), with the host interface `bb-nomad-build`. The server creates it if it is missing; the installer creates it first so the firewall rules can name the interface. Docker keeps separate bridges apart, so a build step cannot reach Postgres (`db` network), the server's API port 3000 (`apps` network) or Caddy's admin address (`admin` network). What a Docker network cannot do, the installer does with two `iptables` rules on that interface only (`/opt/nomad/builder-firewall.sh`, run again at every boot by the systemd unit `<name>-builder-firewall.service`, both idempotent):

1. `DOCKER-USER`: drop traffic from the builder's bridge to `169.254.0.0/16` (the cloud metadata address 169.254.169.254, and the rest of the link-local range). `DOCKER-USER` is the chain Docker keeps for the administrator and never flushes.
2. `INPUT`: drop everything the builder's bridge sends to the host itself, which is how a container reaches the host's own listening ports (sshd, Docker's published ports) through the bridge's gateway address. Replies to the builder's own connections are forwarded traffic, not `INPUT`, and DNS goes through Docker's resolver inside the container, so neither is affected.

Package and image registries still work: all other outbound traffic is allowed.

The same script carries one thing that is not the builder's: two `DOCKER-USER` rules that drop what the apps' networks send to `169.254.0.0/16`, so a deployed app cannot read the cloud's metadata either. There are two rules for the shared network `<name>-apps` and two for the range every project's own network is carved from (`CAMP_PROJECT_NETWORK_POOL`, default `10.201.0.0/16`), matched as the source (the bridges have no fixed names), and leave port 53 open because on some clouds the DNS resolver is at the metadata address. Nothing else of an app's traffic is touched. An upgrade writes and runs the script again, which is how these rules reach a server installed before they existed.

A build may also reach this server's own web entrance, the way anyone on the internet does: a connection to ports 80 or 443 that Docker forwards to a published port (Caddy) is let through before the private-range drops (`--ctstate DNAT`, ports 80 and 443). Without it, a build that fetches from another app on the same server (a site whose build reads its content from a CMS hosted here) times out, because Caddy's container address is in 172.16/12.

Not privileged, no Docker socket, no host mounts, and the limits are unchanged (memory, CPU, 4096 processes, time).

## What is still relaxed, and why

1. **User namespaces and mounts are available to build steps.** Rootless BuildKit cannot work without them. A build step runs as an unprivileged user that can create a user namespace (and so holds every capability inside it, over that namespace only) and mount inside it. The risk is a kernel bug reachable through that surface; it is the same exposure as any system that allows unprivileged user namespaces, no host capability is granted, and the rest of Docker's filter is kept. `keyctl` adds the kernel keyring calls.
2. **No process sandbox.** `--oci-worker-no-process-sandbox` (as before): a step can see and signal the other processes in the builder container, including BuildKit. Only that container. The alternative, `systempaths=unconfined`, relaxes more.
3. **AppArmor allows `mount` and `pivot_root`** (all mount types and targets that the kernel's own checks allow). Everything else in `docker-default` stays denied.
4. **A build step can reach the internet**, which package registries need. On a cloud provider's private network it can also reach the provider's private-network neighbours (RFC 1918 addresses); only the link-local metadata range and the host itself are blocked.
5. **The rules are the installer's.** A server whose installer was not run again after this change (as an install or as an upgrade: both write and run the script) has builders on the new network without the firewall rules (still no route to the platform's containers; the metadata address and host ports open as before). An install that skips them with `CAMP_INSTALL_BUILDER_HOST_RULES=skip` (the installer's own tests do, because the script runs in a container there) says so in a warning.
6. **Not verified on Ubuntu yet.** Everything above was measured on Docker Desktop (Windows, kernel 6.18 in WSL2), which has no AppArmor and an `iptables-nft` firewall. The AppArmor profile and Ubuntu 24.04's `kernel.apparmor_restrict_unprivileged_userns` setting are untested; see "To check on the real server".

## To check on the real server (Ubuntu 24.04)

```sh
sudo sh install/install.sh ...            # prints: AppArmor profile nomad-builder loaded; builder firewall rules in place for bb-nomad-build, and apps cannot reach the cloud metadata address
sudo aa-status | grep nomad-builder
sudo iptables -S DOCKER-USER | grep bb-nomad-build; sudo iptables -S INPUT | grep bb-nomad-build
sudo iptables -S DOCKER-USER | grep 169.254   # also lines with -s <the subnet of nomad-apps> and -s 10.201.0.0/16; from an app, curl -m 5 http://169.254.169.254/ must fail
sudo systemctl is-enabled nomad-builder-firewall.service
# deploy the three fixtures (static site, Node API, Next.js), then from a build command try
#   curl -m 5 http://169.254.169.254/ ; curl -m 5 http://<gateway of nomad-build>:22
# both must fail. If a build fails to start: sudo dmesg | grep -i -E 'apparmor.*DENIED|audit.*seccomp'
```

If AppArmor denies something the profile does not allow, the line in `dmesg` names the operation; add the narrowest rule for it to the profile in `install/install.sh` (`install_builder_apparmor`). If `kernel.apparmor_restrict_unprivileged_userns=1` blocks the user namespace for the builder, the profile needs `userns,` and `abi <abi/4.0>,`.

## Build cache size

Each app's BuildKit cache lives in its own volume, `nomad-buildcache-<appId>`. BuildKit starts with `--oci-worker-gc-keepstorage=<N>,0,<N>` (reserved, free, maximum, in MB), so the cache keeps at most `CAMP_BUILD_CACHE_GB` gigabytes (default 3) and BuildKit's own collector trims the oldest entries beyond that. That collector runs a second after a build ends, when the builder container is already gone, so the build script also runs `buildctl prune` before it exits, after a failed build too. The server also removes the volume of an app that has not built for 14 days.
