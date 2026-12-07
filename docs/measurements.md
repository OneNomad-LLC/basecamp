# Measurements

Measured numbers about the platform, with the method beside them so a reader can judge them. One section per measurement. Dates and commits are in each section.

## Memory of the idle platform (task 1.38)

Measured 2026-12-03 on commit `3d916b8` (the tip of `build/phase-1-core-loop` when the task started; the task adds only this document, `install/measure-memory.sh` and its test). Question: does the platform (server, Postgres, Caddy) leave enough of a 2 GB server for apps and for a build? The SOW's risk table says to raise the minimum if the idle platform exceeds 700 MB.

### Result in short

- **Idle platform: about 135 MiB by `docker stats`, about 220 MiB counting what the processes hold resident.** Median of two separate installs, with the highest sample about 150 MiB. That is under a third of the 700 MB threshold. Server about 82, Postgres about 40, Caddy about 12 (all `docker stats`).
- The server's start-up peak is far higher than its steady state: the cgroup high-water mark since start was about 410 MiB (process peak resident 388 MiB), against 80 MiB at rest.
- After two builds the server process stays about 90 MiB larger (idle 85, then 173 `docker stats`). The platform then reads about 235 (`docker stats`) or about 310 (resident view).
- **Builds are the tight part.** The build's memory limit is the app's memory limit, default 512 MiB. The smallest Next.js fixture did not finish at 512 MiB (stopped by me after 24 minutes, never out of memory, never done) and finished in 80 s at 1024 MiB. A plain Node app builds in 93 s at 512 MiB.
- On a 2 GB server (about 1,900 MiB usable) the arithmetic below fits a build at 512 MiB comfortably and a 1,024 MiB build only barely, with 66 to 406 MiB left for running apps. A question for the owner is filed (Q-17).
- These figures are for the containers. They are **not** a measurement of a 2 GB server. See "What this does not tell you".

### Environment

| | |
|---|---|
| Machine | Windows 11, Docker Desktop 29.9.3 (Linux VM: kernel 6.18.58.1-microsoft-standard-WSL2, 16 CPUs, 15.9 GB, 4 GB swap), cgroup v2 (cgroupfs driver) |
| Stack | the real installed stack: `install/install.sh --build-from` run in an Ubuntu 24.04 container against the host's Docker socket, the way `apps/server/test/install.e2e.test.ts` does it (unique names, random ports, removed afterwards). Postgres 17.6-alpine (`shared_buffers=64MB`, `max_connections=50`), Caddy 2.11.2-alpine, server image built from the checkout (Node 24.23.0) |
| Limits | none on the three platform containers (`HostConfig.Memory` is 0). App and builder containers carry the app's limit (512 MiB, 1 CPU by default) |
| Other load | the daemon was shared with other workers: 47 containers were running before my install, and builds and tests ran beside mine. That adds noise to timings and to the VM's total, not to a container's own cgroup figure. Foreign builder containers show up in some of the script's tables and are ignored below |
| Runs | run A (full: idle, after use, builds, growth), install id `ndm47f578`; run B (idle again, plus the checks of the method), install id `ndmbc16ff`. Run B used the final version of the script |

### Method: what the figures mean

- **`docker stats` figure** (the "median" and "highest" columns everywhere). This Docker (29.9.3) is on cgroup v2, and on v2 `docker stats` reports `memory.current` minus `inactive_file` from `memory.stat`: the cache the kernel drops first is left out; active file cache, kernel memory (slab, stacks) and shared memory are included. I checked it: read from the VM side, outside the container, `memory.current - inactive_file` was 82.6 / 36.1 / 11.2 MiB for server / Postgres / Caddy against `docker stats` 83.0 / 36.1 / 11.3 at the same moment. Postgres shows why it matters: `memory.current` was 74.0 MiB, of which 38.0 inactive file cache.
- **Sampling.** `install/measure-memory.sh` takes one `docker stats --no-stream` call per sample, every 8 s (a call takes a couple of seconds itself), for 150 to 240 s. "Median" and "highest" are over those samples. The platform total is the three added up within the same sample.
- **Resident view (an upper bound).** `docker stats` can miss memory: file pages that a process maps (the Node and Caddy binaries) are charged to whichever cgroup first read them, and in this setup that is not always the container that runs them. The server's PID 1 holds 135 MiB resident (78 MiB anonymous, 60 MiB file-backed, mostly the Node binary) against 82 MiB by `docker stats`; Caddy's holds 44 MiB against 12. For a conservative total I use the server's and Caddy's resident set plus Postgres' `docker stats` figure (about 43 MiB). Postgres' resident figures cannot be added (its processes all count the shared buffers; PID 1 alone shows 22 MiB). Shared buffers are one allocation, counted once in the cgroup (14 MiB `shmem` touched at idle of the 64 MB configured).
- **Highest ever.** The cgroup's `memory.peak` (since the container started) includes reclaimable cache, so it overstates the need. The server's process high-water mark (`VmHWM`) is the cleaner number for the server.
- **Anonymous versus file.** In the builder, "anon" (memory no one can reclaim without swap) is what has to fit; the rest of the cap fills with cache the kernel reclaims, so a build that hits its cap with no out-of-memory kill is normal. Swap is disabled for builders (`MemorySwap` equals `Memory`).
- **Reading from inside costs a little.** The script reads the cgroup with `docker exec`, and that shell is itself a few MiB inside the container, so its ANON, FILE, CG-PEAK and PID1-RSS columns read slightly high. The MEDIAN and HIGHEST columns come from `docker stats` and do not have this.
- **Settling.** After the installer printed its result I sampled the three containers every 8 s and called the stack settled when the last six readings (about 50 s) spanned 3 MiB or less and at least 90 s had passed. That took 94 s in run A (130.7 MiB) and 141 s in run B (129.5 MiB). Memory kept creeping up for about two minutes after start-up (mostly Postgres filling its cache), so the first samples read about 10 MiB low.
- **Request load.** From the host through Caddy's published port, with the public address as the Host header and a signed-in session cookie, one request at a time.

### 1. Idle platform (setup complete, nothing deployed)

Run A: 23 samples over 240 s. Run B: 24 samples over 240 s. MiB, `docker stats` figure.

| Container | Run A median | Run A highest | Run B median | Run B highest | Resident set of PID 1 (B) | cgroup peak since start (B) |
|---|---|---|---|---|---|---|
| server | 81.0 | 90.4 | 82.0 | 98.5 | 135.3 | 409.9 |
| postgres | 42.9 | 46.1 | 37.1 | 41.1 | 22.1 (shared buffers counted per process) | 82.2 (includes data cache) |
| caddy | 12.8 | 14.3 | 12.6 | 13.2 | 44.4 | 18.3 |
| **platform, three added up** | **136.9** | **145.6** | **131.9** | **148.3** | about 220 as defined above | |

Server process high-water mark (`VmHWM`) at idle: 388 MiB (both runs), which is the start-up peak.

### 2. After some use: one app live and a few requests

Run A. 42 requests (health, projects, apps, deployments, logs, and the app itself), all answered 200, then 20 s, then 14 samples over 150 s.

| Container | Median | Highest |
|---|---|---|
| server | 85.2 | 86.2 |
| postgres | 42.9 | 48.4 |
| caddy | 13.8 | 14.1 |
| **platform** | **142.2** | **147.3** |
| the app (a busybox web server, for context) | 0.5 | 0.5 |

After two builds more (a plain Node app and the Next.js fixture, three apps live), 7 samples over 60 s, 20 s after the last build ended:

| Container | Median | Highest |
|---|---|---|
| server | 172.8 | 174.1 |
| postgres | 45.0 | 45.9 |
| caddy | 14.6 | 15.3 |
| **platform** | **233.6** | **234.0** |
| the three apps (context): busybox, plain Node, Next.js | 0.5, 24.5, 55.5 | 0.5, 24.5, 62.1 |

The server did not give the memory back in the following few minutes (172 to 189).

### 3. During a build

**Changed after this was measured (2026-12-03, task 1.48): the default build limit is now 1,024 MiB, separate from the app's own limit, and a build has a time limit (30 minutes by default). Everything below was measured under the old behaviour (the app's limit, 512 MiB by default, no time limit); the measured numbers are unchanged.**

Automatic builder (Railpack in a rootless BuildKit container), default limits: 1 CPU, memory limit 512 MiB with swap disabled, from the app's own settings. The VM shows the builder 16 CPUs, which matters for Next.js (see below). Builder figures from the builder's own cgroup, polled about every 3 s while it ran. Platform columns are median / highest over the same window. MiB.

| | node-api, plain Node (512 cap) | Next.js fixture (512 cap) | Next.js fixture (1024 cap) |
|---|---|---|---|
| Outcome | live in 93 s | **no result in 24 min; I killed the builder** | live in 80 s |
| Builder cgroup peak (`memory.peak`) | 513.8 | 516.0 | 1,024 |
| Builder highest, `docker stats` figure | 445.9 | 511.3 | 791.4 |
| Builder highest anonymous memory | 235.7 | 438.3 | 507.5 |
| Cap hit count (`memory.events`, at the sample with the most anonymous memory) / out-of-memory kills | 28,553 / 0 | 123,106 / 0 | 166 / 0 |
| server | 86.3 / 155.8 | 153.4 / 171.7 | 166.3 / 197.3 |
| postgres | 44.8 / 46.1 | 44.8 / 50.8 | 44.6 / 50.4 |
| caddy | 13.1 / 13.9 | 14.0 / 17.0 | 14.0 / 14.5 |
| **platform (three added up)** | **144.4 / 214.0** | **212.5 / 231.6** | **226.1 / 257.0** |

What happened at 512 MiB with Next.js: anonymous memory sat at 430 to 440 MiB, the build step printed "Creating an optimized production build" and nothing after, the builder ran at about 98% of its one CPU, memory pressure (PSI) was only about 4%, and the kernel never killed anything. I stopped it with `docker kill` after 23 minutes 54 seconds; the server marked the deployment failed with an unrecognised cause. There is no build time limit in the server. Two things to keep in mind: (a) Turbopack starts a thread per visible CPU and this VM shows 16, where a 2-core server shows 2, so the real behaviour on a small server may differ in either direction; (b) it is one fixture and one run. At 1024 MiB it took 80 s. The builder also takes the build context and writes the image tar to the server's disk and the server loads it. That is probably where the server's extra 90 MiB comes from (155 to 197 during the builds); I did not trace it.

### 4. Does the server grow with requests? (a quick check, not a leak hunt)

Run A, after the builds, one server process, 400 requests in 19 s (392 reads through Caddy and 8 sign-ins, which hash a password).

| Moment | `docker stats` | Resident set of PID 1 |
|---|---|---|
| before (three readings, 15 s) | 172.4, 173.0, 172.6 | 215.2 |
| after 50 / 200 / 350 / 400 requests | 176.0 / 175.2 / 189.6 / 181.9 | 215.5 / 217.6 / 221.0 / 223.9 |
| 30 s after | 181.8 | 224.1 |
| 120 s after | 189.1 | 224.0 |

It rose by about 16 MiB (`docker stats`) or 9 MiB (resident) over 400 requests and did not come back within two minutes. That is what a Node heap does after a burst, and this check cannot tell it from a slow leak. It does say there is no sign of tens of MiB per hundred requests.

### Images on disk

Docker's own sizes (uncompressed, decimal MB, layers shared between images counted in each): server 469 MB, Postgres 398 MB, Caddy 88 MB, automatic builder 415 MB (built on `moby/buildkit:v0.34.2-rootless`, 384 MB, mostly the same layers). Built app images were not recorded. The platform's images are about 1.4 GB on disk before any app, builds or build cache, against the installer's 10 GB disk check.

### The arithmetic for a 2 GB server

A "2 GB" server reports about 1.9 GB usable; the installer's floor is 1,800 MB. I use **1,900 MiB**. The host's share is **estimated, not measured on a server**: Ubuntu 24.04 with systemd, journald, sshd, cloud-init and the provider's agent at about 150 to 250 MiB, `dockerd` about 60 to 100 MiB and `containerd` about 40 to 60 MiB (typical figures from memory, to be replaced by the droplet measurement), plus about 10 MiB per running container for its `containerd-shim` (I measured 10 to 11 MiB each in the VM). That gives **about 350 MiB (range 250 to 500)** with the three platform containers, a few apps and a builder. Inside the Docker Desktop VM I measured `dockerd` at 315 MiB and `containerd` at 113 to 125 MiB, but with 47 containers and hundreds of images, so they say little about a small server.

| | MiB | Source |
|---|---|---|
| Usable memory | 1,900 | provider's "2 GB" as the OS reports it |
| Host (kernel, OS, Docker, shims) | 350 (250 to 500) | estimated, not measured |
| Platform idle (resident view) | 220 | measured here |
| Platform after builds (resident view) | 310 | measured here |
| **Left after the host and an idle platform** | **about 1,330** | |
| **Left after the host and a platform that has built** | **about 1,240** | |
| Build at the 512 default | 512 | cap |
| Left for apps while it builds | about 730 | |
| Build at 1,024 (what Next.js needed here) | 1,024 | cap |
| Left for apps while it builds | **about 220** (66 with the pessimistic host and platform, 406 with the optimistic) | |
| Three small apps as measured (busybox, plain Node, Next.js) | about 80 | measured here |

Reading it plainly:

- Platform and apps alone fit with a lot of room: the platform is about 7 to 16 percent of a 2 GB server.
- A build at the 512 MiB default fits beside the platform and a handful of small apps. It does not fit beside two apps that each use their full 512 MiB default limit (1,024 > 730), though the default is a ceiling and the apps measured here use 0.5 to 55 MiB.
- A build that needs 1 GiB (the smallest Next.js app here) fits only if everything else stays small. There is no swap on a default server, and none of the platform containers has a memory limit, so if the machine runs out the kernel kills the biggest process it can, which might be Postgres. The builder's own limit protects the host from the builder, not the platform from running apps.
- So the 2 GB floor holds for the platform itself with a wide margin. What is uncertain is Next.js-class builds on a 2 GB server, and the number to decide on is the build limit, not the platform's idle size. The options are a lower build limit on small servers (which fails Next.js builds, as seen), a higher minimum (4 GB is already the SOW's recommendation), swap, or a build limit separate from the app's runtime limit. I have not chosen.

Uncertainty, stated once: host share (estimated within a factor of two); one Next.js fixture, one run each; the VM shows 16 CPUs to the builder; Docker Desktop's kernel and memory accounting are not an Ubuntu 24.04 server's; other workers' load on the daemon; two idle runs agree within 5 MiB, the builds were run once.

### What this does not tell you

- It is not a measurement of a 2 GB server and says nothing about the host's own use (kernel, Docker daemon, containerd, system services, page cache, the provider's agent). Those are estimated above and must be measured on the droplet.
- It does not include Garage, app databases or anything later than phase 1, which the SOW also puts on this server.
- It is one machine, one Docker version, cgroup v2. A server on cgroup v1 reports usage differently (the script reads `total_rss` and `total_cache` there; I did not test it).
- No concurrent builds and no load tests. Build memory depends on the app; the Next.js fixture is the smallest that builds.
- The server's 410 MiB start-up peak was seen, not explained.

### Things noticed, not changed

- The server's start-up high-water mark (about 410 MiB cgroup, 388 MiB resident) is five times its idle use. Worth finding what allocates it (migrations, start-up pruning, or the Docker module) before a 1 GB-class server is ever considered; no change made.
- The server keeps about 90 MiB after building (the image tar passes through it). No change made.
- No platform container has a memory limit. A limit on Postgres and the server would keep a runaway build or app from starving them, at the price of the platform being killed instead of the host. A decision for later, not made here.
- Postgres at `shared_buffers=64MB` touches about 14 MiB at idle; the setting costs nothing until data grows. Nothing wasteful found in `compose.yml`.

### How the numbers were produced

A throwaway driver (not committed) installed the stack with the installer, waited for it to settle, ran `install/measure-memory.sh` for each stage, made the requests and deployments through the HTTP API with a signed-in owner, polled the builder's cgroup while it built, and removed every container, network, volume and image tag it created (checked afterwards: none left). The measuring script is committed and its parsing is tested against a stand-in `docker` (`apps/server/test/measure-memory.test.ts`).

## On a real server

The first real install: task 1.44, 2026-12-03, on a DigitalOcean droplet (`nomad-deploy-1`, NYC3, Basic 4 vCPU / 8 GB / 160 GB, Ubuntu 24.04.5, kernel 6.8.0-149), commit 85ff286, following `docs/agents/INSTALL.md`. **An 8 GB droplet says nothing about a 2 GB server by itself**: what transfers is the memory of each container and of the host.

Status: install, idle memory, the move to a domain with HTTPS, owner setup in a real browser, and the core loop (deploy, a broken deploy, rollback) are done on the real server. Still to do: dropped connections measured from outside, a Next.js build's memory, a reboot.

### The install

| What | Result |
|---|---|
| Installer dry run | exit 0, every check passed, plan printed |
| Real install, from start to "setup link" | **135 seconds**, exit 0 |
| What that included | Docker 29.10.1 and compose 5.8.1 installed from Docker's apt repository (first time this path ran on a real system with systemd), the server image built from the checkout, Postgres and Caddy pulled, the builder image prepared |
| First-boot setup when the install began | `cloud-init status --wait` printed `status: done`, exit 0; no apt lock was held |
| Health | `{"status":"ok", database ok, proxy ok}` from the server and from another machine (93 ms) |
| Listening on the host | 22, 80 and 443 only (and the resolver on loopback); nothing on 5432 or 2019 |
| Modes | `/var/lib/nomad`, `data` and `secrets` 700; `secret.key` and `/opt/nomad/.env` 600; the run folder 700 |
| Lock left behind | none; the `.started` marker exists |
| Firewall | `ufw` inactive; ports 80 and 443 reachable from outside with no cloud firewall set |
| Address | the provider's metadata service and the routing table both gave the public address the install was told |
| The CLI on the server (guide section 6.1) | Node 24.23.0 downloaded and its SHA-256 matched; packages installed in 3.6 seconds; `nd version --json` ran |

From a throwaway container on the apps network: Postgres (by both names) closed; the proxy's admin port closed (by address and by both names); the server's admin-network address closed; the server's API port open (the documented case); the cloud metadata address answered (the accepted risk in the guide's security notes).

### Memory

Host: kernel 6.8.0-149, cgroup v2 with the systemd driver, 4 CPUs, no swap, 7,941 MiB total.

| Scenario | Container | Median | Highest | PID 1 resident | cgroup peak |
|---|---|---|---|---|---|
| Idle, before setup, 60 s, 6 samples | server | 71.0 | 71.4 | 126.5 | 414.3 |
| Idle | postgres | 27.4 | 27.4 | 21.8 | 81.5 |
| Idle | caddy | 10.0 | 10.1 | 44.2 | 15.1 |
| Idle | **platform** | **108.5** | **108.9** | | |
| After use, during a build, growth | | not measured yet | | | |

| Host | Value |
|---|---|
| In use (`free -m`), platform up and idle | 863 MiB of 7,941 right after the install; 1,084 MiB an hour later (file cache not counted in either) |
| `dockerd`, `containerd`, three container shims (resident) | 118, 56 and 36 MiB |
| Largest other processes | `fwupd` 48 MiB, `multipathd` 27 MiB, `unattended-upgrade` 23 MiB |
| One run of `nd-admin` (a Node process inside the server container) | about 290 MiB resident while it runs, a second or two |
| Images on disk | server 449 MB, builder 415 MB, its BuildKit base 384 MB, Postgres 398 MB, Caddy 88 MB; 4.3 GB of disk used in all |
| Proxy's dropped-connection count | not measured yet |

What this says about a 2 GB server, so far: the idle platform is smaller on a real server than on the developer machine (109 MiB against about 135), and the server's start-up peak of about 410 MiB is real. The whole machine had 863 MiB in use with the platform idle, so the host's own share is roughly 600 to 650 MiB on this image, well above the 350 MiB estimated earlier. A stock 2 GB droplet would have a smaller kernel footprint but the same daemons, so the earlier arithmetic was optimistic: with about 1,900 MiB usable, expect roughly 1,000 MiB left for apps and builds, not 1,300, and a 1,024 MiB build would not fit beside running apps. That strengthens the case in Q-17 for one build at a time, or swap, on servers under 4 GB. It is still an inference from an 8 GB machine: only a 2 GB server settles it.

Also noticed: every `nd-admin` call starts a Node process of about 290 MiB for a moment. Polling `nd-admin status` every ten seconds, as the guide tells an agent to do while it waits for the owner, is cheap on 8 GB and noticeable on 2 GB.

### The move to a domain with HTTPS (task 1.49)

The same server, re-run with `--public-url https://basecamp.onenomad.dev --server-ip 104.131.175.55` after two DNS-only A records were added (`basecamp` and `*.basecamp`): dry run exit 0 with the DNS check passed; the real run took **22 seconds**, saved the database before replacing the server, and got a Let's Encrypt certificate for the dashboard's name within the run (issuer Let's Encrypt YE2, valid to 2027-03-03). `http://` answers 308 to `https://`. The owner then opened the setup link in a browser and created the owner account over HTTPS: the first time the setup page ran in a real browser.

### The core loop on the real server, driven by the agent's token through the CLI

| Step | Result |
|---|---|
| Agent token from `nd-admin token create`, `nd login --token-stdin` | signed in as the owner with the three default scopes |
| `nd projects create sample`, then `nd deploy . --project sample --app sample-app --create` (first deploy: automatic build, first certificate for the app's name) | live in **128 seconds** at `https://sample-app-sample-b9f7a281.basecamp.onenomad.dev`, answering `hello from sample-app v1` |
| Second version, `nd deploy --prod` | live in **25 seconds**, answering v2 |
| A broken version (listens on a fixed port 4000 instead of `PORT`) | `nd deploy` exited 7 after 83 seconds with `failure.kind` `wrong_port`, the command `nd apps set sample-app --port 4000 && nd deploy --prod`, and `servingDeploymentId` naming v2; the address kept answering v2 throughout |
| `nd rollback sample-app` | **2.4 seconds** from the command to the answer; the address answers v1; the deployment list shows "rollback to" v1's deployment |

Memory after use (two app containers, one retiring): server 108.6 MiB (median), Postgres 29.3, Caddy 16.2, platform 154.3 MiB; each tiny app about 27 MiB. The whole machine: 864 MiB in use.

### A Next.js build under default limits (2026-12-03, after tasks 1.48 to 1.54)

The `e2e/fixtures/nextjs` fixture deployed as a new app (`camp deploy --app next --create`), automatic build (Railpack in the hardened builder), default build memory limit 1,024 MiB, 4 vCPUs. Sampled every 2 seconds with `docker stats` and `free -m`.

| | Result |
|---|---|
| Build step | 205 s (whole deploy 214 s; start, health check and switch about 2 s) |
| Builder memory, highest sample | 864 MiB of its 1,024 MiB limit (next highest 826, 779) |
| Host memory in use (`free -m`, used) | 799 MiB before, 1,327 MiB at the highest |
| Host memory in use afterwards, the Next.js app running | 1,073 MiB |
| Result | live, HTTP 200 |

On a 4 GB server (about 3,800 MB visible) that leaves roughly 2.4 GB beside one Next.js build; two at once would use about 1.7 GB of builders. The 205 s is slower than the 80 s on the 16-CPU development VM.

### Closed connections during a switch, measured from outside (2026-12-03, Q-9)

From the build machine over the internet: four workers requesting the sample app back to back, a new TLS connection for each request, for 45 seconds, with a redeploy (`camp deploy --prod`) in the middle; then the same 45 seconds with no deploy.

| Run | Answered 200 | Other statuses | Connections reset |
|---|---|---|---|
| No deploy | 1,455 | 0 | 0 |
| Redeploy 1 | 1,438 | 0 | 1 |
| Redeploy 2 | 1,403 | 0 | 3 |
| Redeploy 3 | 1,482 | 0 | 3 |

No wrong answers, no 502s, and every answer came from a running version. The resets come in one burst within 25 ms, about 1.5 s after Caddy loads the new config (Caddy's log: "servers shutting down with eternal grace period" at the switch, 23:23:52.7; resets at 23:23:54.21 to .24). They are not from stopping the old version, which happens 30 s later. Per deploy that is 1 to 3 brand-new connections, about 0.1 to 0.2% of this load's requests over the window, in line with the development machine's 0.4%. Kept-alive connections were not measured here. A switch that never reloads the proxy (a stable upstream name moved between containers) would remove it; noted for phase 2.

### The builder's firewall rules after a restart of their unit (2026-12-03)

All six builder rules deleted by hand, then `systemctl restart nomad-builder-firewall` (the unit boot runs: oneshot, `After=docker.service`, enabled for `multi-user.target`): the unit went active and all six came back in the same order (RETURN for the build subnet, DROP 10/8, 172.16/12, 192.168/16, 169.254/16, and the INPUT drop). This is the boot path short of the reboot itself; nothing else on the server was touched.

### A full reboot (2026-12-04)

`systemctl reboot` at 00:02:52 UTC. The kernel was up at 00:02:58, SSH answered at 00:03:16, and the first outside check at 00:03:24 found the dashboard, the sample app and the Next.js app all answering 200: at most 32 seconds down. Every container came back by its restart policy (platform and both apps); Docker's API was up at 00:03:15 and `nomad-builder-firewall.service` ran the same second, restoring all six rules in order; the AppArmor profile `nomad-builder` was loaded; the Let's Encrypt certificate was served as before. An automatic build right after the boot succeeded (33 s, live, 200) with no AppArmor denials.

### What a kept version costs (skew protection, 2026-12-04, phase 5 on basecamp)

The `next` app (the small `e2e/fixtures/nextjs` fixture) deployed twice after the phase 5 upgrade, default window 60 minutes. Afterwards two containers of the app were running: the new version at 61.7 MiB and the kept previous one at 56.3 MiB (`docker stats`), each with the default 512 MiB limit. Host memory in use (`free -m`) was 920 MiB before the two builds and 1,091 MiB after. So a kept version costs about its own idle footprint for up to the window: ~60 MiB here, typically 150 to 400 MiB for a real Next.js server. Worst case on a 4 GB server: every Next.js app deployed within the same hour holds one extra container. Decision: keep the 60-minute default; `camp apps set --skew-window 0` turns it off per app.

### Still to measure on the droplet

Behaviour across `docker restart nomad-caddy`; the CLI approval page in a real browser; platform container log sizes after some hours.

## What request metrics cost (task 9.1)

Measured 2026-12-04 on commit `6166cb7` plus the task's code. Question: what do the access log and the follower cost per million requests, in CPU and in disk, so that the owner of a small server can judge it? Method and numbers below; the throwaway driver (a Vitest file that started a real Caddy 2.11.2 and a busybox upstream, and read the container's `cpu.stat`) is not committed.

### Result in short

- **Disk, the log: 234 bytes a request, never more than about 200 MB.** Caddy rotates the file itself at 50 MB and keeps three old ones, so a million requests do not mean 234 MB of disk: the oldest file goes. The server follows the file, so it is read once, and a restart reads on from where it stopped.
- **CPU in Caddy: about 35 to 80 microseconds more a request with the log on** (680 to 706 against 714 to 787 microseconds of CPU for a request to a static upstream, 5 to 11 percent). Per million requests that is 35 to 80 CPU-seconds.
- **CPU in the server: about 8 microseconds a request** to read, parse, route and count a line (7.2 s of user and 0.7 s of system time for a million lines, in one process that also ran the database client). Per million requests, 8 CPU-seconds, once; it is spread over the minute the requests were made in, and runs every 2 seconds.
- **Disk, the database: 415 bytes a row, and rows follow routes, not requests.** A row is one app, environment, minute, route and status class. A million requests spread over 1,000 minutes and about 40 routes made 156,000 minute rows (65 MB with indexes) and 6,100 hourly rows (4.3 MB). The same million over 40 routes in one minute would be 160 rows. A busy app with 20 routes and two status classes answering every minute of the day makes about 58,000 rows a day, 24 MB, 170 MB for the 7 days kept by the minute; the hourly rows for 30 days are about 2 MB more. At most 100 distinct routes count per app and minute (the rest count as `other`), so a scanner cannot grow it without limit.

### Method

- **Caddy.** One container of Caddy 2.11.2-alpine and one busybox `httpd`, on the developer machine (Windows 11, Docker Desktop, 16 CPUs, shared with other workers' builds and tests). 30,000 requests per run from Node over 16 keep-alive connections, one request in ten for a missing path (404), after 2,000 to warm up; CPU is the difference of `usage_usec` in the Caddy container's `cpu.stat` before and after, divided by 30,000. The log is switched on and off by `ensureAccessLog` between runs, the way the server does it. Runs alternate on and off.
- **What was discarded.** The first measurement put the log in a bind-mounted Windows folder and read twice the CPU and a third of the throughput with the log on: that is Docker Desktop's file sharing and not what a Linux server does, so the numbers above use a Docker volume. Of the three on/off pairs of the last run, the first (on 714, off 680) and the pair before it in the run with the same set-up (off 706, on 787) were made on a quiet machine; the later pairs were made while other workers built images and every figure tripled (2,600 to 3,150 microseconds, on or off), so they say nothing about the log. These figures are one machine on one day, not a benchmark.
- **The follower.** One million synthetic lines in the format Caddy writes (258 bytes each here, with longer paths than the real fixture), over 150 routes with ids in them, status codes 90 percent 200 and the rest 404, 500 and 301, spread over 1,000 minutes. They were read through the real follower and aggregator into a real Postgres 17 in the test harness, in six rounds of the scheduler (each reads up to 100 MB). Wall time for all of it was 16.6 s, of which the process's own CPU was 7.9 s; Postgres' share was not measured separately.
- **What a line holds.** Caddy's own log encoder removes the visitor's address, port, headers, user agent, cookies and TLS details, and the query string, before the line is written (the real-Caddy test sends a token in the query, a cookie, a bearer header and a user agent and checks that none of it is in the file). The path stays, with ids replaced by `:id` before it reaches the database. A path can still carry something personal that no rule can see (a name in a slug), so apps should not put personal data in paths; an `@` in a path segment is replaced.

### Not measured

A real server. Memory of the server's follower (it holds the minutes that are still open: a few hundred rows). CPU of Postgres for the inserts and the roll-up. Very high traffic: a round reads at most 100 MB (about 400,000 lines) every 2 seconds, so reading is not the limit; rotation is. Caddy keeps three old files of 50 MB (about 210,000 lines each), so a server that is down for longer than those take to fill loses the lines in between.

## What a pass through the edge gate costs (task 10.1)

Measured 2026-12-04 on commit `2ba7f61` plus the task's code, by the last test of `apps/server/src/proxy/caddy.gate.test.ts` (it prints the figures; run it with `--reporter=verbose` to see them). Question: how much latency does Caddy asking the server's gate add to a request that the gate lets through?

### Result in short

- **About 0.8 ms at the median and at the 95th percentile** (plain host: p50 1.67 ms, p95 2.08 ms; gated host: p50 2.33 ms, p95 2.64 ms; added p50 0.76, p95 0.79, mean 0.75). A host with no policy is not asked at all and pays nothing.
- That is one extra HTTP round trip from Caddy to the server on a kept-alive connection, a header lookup in memory, and a country lookup in memory (microseconds).

### Method

- One real Caddy 2.11.2-alpine and one busybox `httpd` in containers; the gate is the real endpoint and dispatcher with a pass-through check, in a Node process on the host that Caddy reaches as `host.docker.internal`. Windows 11, Docker Desktop, 16 CPUs, shared with other workers.
- 400 sequential requests per round over one kept-alive connection after 50 warm-up requests, three rounds that alternate the plain and the gated host (so a change in the machine's load falls on both); the figures are the median of the three rounds.

### What this does not tell you

- On Docker Desktop the gate sits across the VM's network edge, which a server's own bridge network does not have, so a real install should be at or under this. The gate's own work is only the stub checks here: protection (10.2) and the firewall (10.3) add their own in-memory work per request. Not measured under load or with many rules. A request that is not kept alive also pays Caddy's connection to the server once.
