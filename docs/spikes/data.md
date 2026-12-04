# Spike 6.1: data services on one server

Date: 2026-12-04. Docker Desktop 29.9.3 on Windows 11. Everything ran in containers named `spike61-*` on a private network; all of them, their volumes, the network and the images that were not already on the machine were removed afterwards. Test clients: AWS SDK for JavaScript v3 (`@aws-sdk/client-s3`, `lib-storage`, `s3-request-presigner`, run with Node 25 on the host) and the `amazon/aws-cli` image. The test scripts were throwaway and are not kept; the commands and config that matter are below.

## Versions

| Piece | Version / image | Licence | Image size |
|---|---|---|---|
| Garage | `dxflrs/garage:v2.6.0` (latest stable on Docker Hub; v3.0.0-beta1 exists, not used) | AGPL-3.0 | 99 MB, built `FROM scratch`: no shell, so `docker exec` runs `/garage ...` directly and a shell health check is impossible (use the HTTP `/health`) |
| Valkey | `valkey/valkey:9.2.1-alpine3.24` (latest 9.2.1) | BSD-3-Clause | 83 MB |
| Redis | `redis:8.8.4` (the version I pulled; GitHub's latest release is 8.12.0, whose image I did not look for; the licence and idle memory do not change between 8.x releases) | From 8.0: your choice of RSALv2, SSPLv1 or AGPLv3 (read from the repo's `LICENSE.txt`); 7.2 and earlier BSD | 209 MB (bundles the search, JSON, time series, bloom and vector set modules) |
| Postgres | `postgres:18.7-alpine`; 19.0 exists (released this autumn, `19.0-alpine` pushed 2026-11-23); the platform's own database is `postgres:17.6-alpine` | PostgreSQL licence | 434 MB |
| Caddy | `caddy:2-alpine` for the proxy test | Apache-2.0 | 92 MB |

## 1. Garage on one node

### Setup (works as written)

`garage.toml`: `db_engine = "lmdb"`, `replication_factor = 1`, a 64-hex-digit `rpc_secret`, `[s3_api]` on 3900 with `s3_region = "garage"` and `root_domain = ".s3.garage.test"`, `[s3_web]` on 3902 with `root_domain = ".web.garage.test"`, `[admin]` on 3903 with `admin_token` and `metrics_token`. Data and metadata are two volumes (`/var/lib/garage/data`, `/var/lib/garage/meta`).

```
garage layout assign -z dc1 -c 5G <node id>   # the node id comes from `garage status`
garage layout apply --version 1
garage key create spike-key
garage bucket create spike-b
garage bucket allow --read --write --owner spike-b --key spike-key
```

The first start has "NO ROLE ASSIGNED": it serves nothing until a layout is applied, so the server must do `assign` and `apply` once after the first start (the admin API has `UpdateClusterLayout` / `ApplyClusterLayout`; I ran these two through the CLI). The capacity (`-c`) is only a weight on a single node, it is not a quota. Single node, one zone, replication factor 1: "Partitions are replicated 1 times on at least 1 distinct zones", 256 partitions, healthy.

The admin API (v2, port 3903, `Authorization: Bearer <admin_token>`) did everything the server needs, tested with curl: `GetClusterHealth`, `CreateKey` (returns the secret once), `CreateBucket` (`globalAlias`), `UpdateBucket` (`websiteAccess`, `quotas.maxSize`, `quotas.maxObjects`), `AllowBucketKey`, `GetBucketInfo`. No token gives 403. `/health` needs no token (and answers 200 "fully operational"). `/metrics` takes the separate metrics token. The admin token can also come from `GARAGE_ADMIN_TOKEN` or `GARAGE_ADMIN_TOKEN_FILE` (shown in `garage --help`); I did not test the RPC secret variable.

### S3 calls (AWS SDK v3, path style, Garage direct)

| Call | Result |
|---|---|
| PutObject / GetObject / DeleteObject | all OK, 3 to 35 ms each |
| ListObjectsV2 with `Prefix=p/`, `MaxKeys=10`, 25 keys | 3 pages, 25 keys, continuation tokens work |
| ListObjectsV2 with `Delimiter=/` | common prefixes `a/ p/ q/` |
| Multipart 20 MB (4 x 5 MB parts, `lib-storage`) | OK, SHA-256 of the download equals the upload; 339 ms direct, 261 ms through Caddy |
| 4 x 50 MB multipart in parallel + 1000 small puts | 1.4 s and 0.43 s on localhost |
| Presigned GET | 200, body read; 403 once expired (1 s expiry, checked after 2.5 s); 403 when the key in the URL is changed |
| Presigned PUT | 200, the object is there |
| PutBucketCors / GetBucketCors | supported |
| CORS preflight (OPTIONS) | allowed origin: 200 with `allow-origin`, `allow-methods`, `allow-headers`, `expose-headers`; other origin: 403; the `Access-Control-Allow-Origin` header also appears on a normal GET with an `Origin` header |
| PutBucketPolicy | 501 NotImplemented |
| PutBucketAcl (public-read) | 501 NotImplemented |
| PutObject with `ACL: public-read` | accepted and ignored: an anonymous GET stays 403 |
| Anonymous GET on the S3 port | 403, always (no bucket policy exists) |

### Public buckets: use Garage's website mode

The only anonymous read is the web endpoint (port 3902). `garage bucket website --allow spike-b` (or `websiteAccess` through `UpdateBucket`) makes every object in the bucket readable by anyone, through a request whose `Host` is `<bucket alias><web root_domain>` (here `spike-b.web.garage.test`).

- `GET /a/hello.txt` with that Host: 200 with the right `content-type`, `etag` and `accept-ranges`. No listing: `GET /` is 404 without an index document. A bucket that is not website-enabled answers 404.
- It is all or nothing per bucket: no per-prefix or per-object public read.
- The bucket's CORS rules also apply on the web endpoint (`access-control-allow-origin` came back).
- The Host rule means a public URL needs either a wildcard name per bucket or a proxy that sets the Host. Caddy does it with one route for all buckets (tested, below): `https://s3.<host>/public/<bucket>/<key>`.

### Addressing

Path style (`https://s3.<host>/<bucket>/<key>`) always works and needs no setup. Virtual-host style (`<bucket>.s3.garage.test`) works only when `root_domain` is set, and then needs a wildcard DNS name and certificate: tested with the aws CLI (`addressing_style = virtual`) against network aliases, it listed correctly. We use path style and no wildcard (`forcePathStyle: true` in the JS SDK; most libraries have the switch; `AWS_S3_FORCE_PATH_STYLE=true`). Region is `garage` (set `s3_region`; any SDK needs a region string).

### Memory

| State | `docker stats` |
|---|---|
| started, idle | 39.6 MiB |
| just after the 200 MB / 1000-object load (one sample, the stats call is slow on Docker Desktop) | 80.5 MiB |
| 5 s later | 58.3 MiB |

A 256 MiB limit holds with room. CPU peaked at about 43% of one core while uploading.

### Disk layout and backup

- `meta/` (4.8 MB for 1033 objects): `db.lmdb/data.mdb` (all bucket, key and object metadata, the layout too), `node_key` (+ `.pub`, the node's identity), `cluster_layout`, `data_layout`, `peer_list`, `scrub_info`, `lifecycle_worker_state`.
- `data/`: content-addressed blocks, `data/<2 hex>/<2 hex>/<64 hex hash>`, one file per block (default 1 MB blocks), immutable once written. Identical content is stored once: my four identical 50 MB uploads plus the others (222 MiB logical) took 70.5 MiB.
- `garage meta snapshot` writes a consistent copy of the LMDB metadata to `meta/snapshots/<UTC timestamp>/db.lmdb` (4.7 MB), while Garage keeps serving. This is the consistent point for the metadata.
- **Tested restore** into two fresh empty volumes: copy the newest snapshot's `db.lmdb` to `meta/db.lmdb/data.mdb`, copy `node_key`, `node_key.pub`, `cluster_layout`, `data_layout` from the live `meta/`, copy the whole `data/` tree, start Garage with the same `garage.toml`. The node came up with the same node id and layout, the access key still worked, the listing returned all 1000 keys and the 20 MB object downloaded in full. (First attempt put the snapshot file at `meta/db.lmdb/db.lmdb`, which Garage ignored; the file must be renamed `data.mdb`.)
- Order: snapshot first, then copy `data/`. Blocks are immutable, so copying them while Garage runs is safe; a block written after the snapshot is simply unreferenced. The one gap: an object deleted between the snapshot and the copy may have lost its block while the snapshot still lists it (accepted for a daily job; the restore reports it through Garage's resync).
- Garage has an automatic snapshot setting in the config (`metadata_auto_snapshot_interval`); I did not test it. We run the snapshot ourselves as part of the backup job so the time is known.

### Licence and operation

AGPL-3.0. We run the unmodified image as a separate container and only talk S3/admin HTTP to it, so no source obligation falls on us beyond what our own AGPL product already carries. The admin port and the RPC port stay on the private network; only the S3 port is reached by Caddy.

## 2. Redis or Valkey

| | Valkey 9.2.1 | Redis 8.8.4 |
|---|---|---|
| Licence | BSD-3-Clause | RSALv2 / SSPLv1 / AGPLv3 (your choice), no permissive option since 8.0 |
| Memory, idle (limit 128 MiB) | 27.8 MiB | 50.1 MiB (loads search, JSON, time series, bloom and vector modules) |
| Reports | `redis_version:7.2.4` (for client compatibility) and `valkey_version:9.2.1` | `redis_version:8.8.4` |
| Defaults | `appendonly no`, `save 3600 1 300 100 60 10000`, no password | the same |
| Image user | non-root `valkey` | |

Settings tested on Valkey, container limit 128 MiB:

```
valkey-server --requirepass <generated> --appendonly yes --appendfsync everysec \
  --save "3600 1 300 100 60 10000" --maxmemory 96mb --maxmemory-policy noeviction
```
with `/data` on a named volume.

- No password: `NOAUTH Authentication required`. With it: works (`REDISCLI_AUTH` for the CLI; `redis://:<password>@host:6379` for clients).
- Keys set, `docker restart`: still there. `docker kill` (SIGKILL) more than a second after the write: all three keys back. On disk: `dump.rdb` plus `appendonlydir/` (a base file, an incr file, a manifest).
- Memory: `maxmemory` below the container limit leaves room for the fork on an AOF rewrite or snapshot (copy-on-write). `noeviction` makes a full instance fail writes instead of silently dropping keys, which is what a queue or session store wants; an owner who wants a cache can change the policy.
- An ACL user per app was not needed: one password per service, injected as `REDIS_URL`.

Backup of Redis: not in the SOW's backup scope for a cache; the AOF + RDB files in the volume are the persistence. If 6.4 wants it, copy the volume's `appendonlydir` after `BGSAVE` (not tested).

## 3. Postgres

Run: `postgres:18.7-alpine`, `--memory 256m`, volume mounted at `/var/lib/postgresql` (**not** `/var/lib/postgresql/data`: from 18 the image's data directory is `/var/lib/postgresql/18/docker`, observed with `show data_directory`; this lets a later `pg_upgrade` live beside the old directory), `-c` settings below.

```
shared_buffers=64MB effective_cache_size=128MB work_mem=4MB maintenance_work_mem=32MB
max_connections=50 wal_compression=on max_wal_size=512MB
```
Memory: 81.9 MiB just after start, 65.9 MiB after loading 1 M rows (269 MB database), 90.2 MiB after a parallel `pg_restore`, limit 256 MiB: fine. Scaling rule: `shared_buffers` = limit / 4, `effective_cache_size` = limit / 2, `maintenance_work_mem` = limit / 8 capped at 64 MB, `work_mem` 4 MB (8 MB from 512 MiB), `max_connections` 50 up to 256 MiB and 100 above.

Dump and restore from a separate container over the network (same Docker network, `PGPASSWORD` in the environment; client image the same major as the server):

| Database | Size in Postgres | Dump | Dump time | Restore time |
|---|---|---|---|---|
| 800 k rows, no index | 110 MB | `pg_dump -Fc -Z zstd:3` 43.6 MB | 3.0 s | 2.0 s (`pg_restore --no-owner` into an empty database) |
| 1 M rows + an index on the 96-byte text column | 269 MB | custom + zstd 55.2 MB (plain SQL + gzip: 60.2 MB, 5.0 s) | 2.1 s | 15.0 s (`-j 2`, index rebuild dominates) |

A `pg_dump` older than the server refuses: `aborting because of server version mismatch` (17.6 client against 18.7). So the backup job uses the client image of each service's own major (or a newer one), and the image list is per major.

Majors later: a service records its major. New services get the current default; an existing one never changes by itself. Moving a service to a newer major is dump-and-restore into a new container of that major (logical dumps work upward), the same path 6.4 uses for a restore, with the old volume kept until the owner confirms. No in-place `pg_upgrade` in this version.

## 4. Reaching a bucket from a browser

A presigned URL names the host it was signed for, and the signature covers the `Host` header. So the URL the app hands to a browser has to carry the public name, and the proxy has to pass that Host through unchanged.

### Tested through Caddy

Caddy 2 in the same network with an internal CA, the name `s3.127-0-0-1.sslip.io` (sslip.io resolves it to 127.0.0.1, which is the IP-mode scheme in the product) on port 443, reverse proxy to Garage's 3900:

| Test | Result |
|---|---|
| Presigned GET over HTTPS through Caddy | 200, body correct |
| Presigned PUT through Caddy | 200 |
| Multipart 20 MB through Caddy | OK, 261 ms |
| CORS preflight through Caddy | 200 with the allowed origin |
| Altered key in a signed URL | 403 |
| Control: a second site whose proxy rewrites `Host` to the upstream name | 403 AccessDenied, so the check is real |
| Public read: route `/public/<bucket>/<key>` rewritten to `/<key>` with `Host: <bucket>.web.garage.test`, upstream 3902 | 200 for a website-enabled bucket, 404 for another bucket, anonymous S3 path still 403 |

Caddy's `reverse_proxy` keeps the client's `Host` by default, so nothing is needed for signatures. The existing routes in `apps/server/src/proxy/caddy.ts` are JSON routes matched by `host`, added one by one through the admin API; the S3 route is one more of the same kind: match host `s3.<...>`, a subroute with a `path_regexp` matcher `^/public/([a-z0-9][a-z0-9-]*)/(.+)$` (rewrite to `/{http.regexp.pub.2}`, set `Host` to `{http.regexp.pub.1}.web.garage.test`, dial the web port) and a default handler dialling the S3 port. Caddyfile source used in the test:

```
s3.127-0-0-1.sslip.io:443 {
  @pub path_regexp pub ^/public/([a-z0-9][a-z0-9-]*)/(.+)$
  handle @pub {
    rewrite * /{re.pub.2}
    reverse_proxy spike61-garage:3902 { header_up Host {re.pub.1}.web.garage.test }
  }
  handle { reverse_proxy spike61-garage:3900 }
}
```

### Hostname per mode (proposal)

Path style, one name per server, no wildcard certificate:

- **Domain mode:** `s3.<domain>`. Apps live one label below the domain, as `<app>-<project>.<domain>`, and a production label always holds a dash (`hostLabel` in `proxy/address.ts`), so `s3` cannot clash with an app. The wildcard DNS record apps already need covers it; Caddy gets an ordinary certificate for the exact name.
- **IP mode:** `s3.<ip with dashes>.sslip.io` (for example `s3.203-0-113-5.sslip.io`), the same form as an app's name, with the same certificate path and the same sslip.io rate limit as apps. Over plain http (IP mode without HTTPS) the same name answers on port 80 and signatures still hold; a page served over https cannot call it, so browser uploads from an https app need HTTPS mode.
- The endpoint the app is given is this public one for both its own server-side calls and signing, so a URL it signs works in the browser. The call from the app's container to its own server's public name loops back through the host's published ports; I tested it only from the host (the SDK on the Windows host reaching Caddy), not from inside an app container on a real server. 6.5's end-to-end test must prove it on a real droplet; if it fails, the fallback is a Docker network alias and `extra_hosts` for the container.
- CORS: Garage has per-bucket CORS. The platform sets it when the bucket is attached: the app's own production (and preview) URLs as allowed origins, methods GET, PUT, POST, DELETE, HEAD, headers `*`, expose `ETag`. The owner can change origins.

## Decision

### Garage (task 6.5)

- Image `dxflrs/garage:v2.6.0` (pin the digest as well in `docker/`), one container `nd-garage` on a platform-private network, memory limit 256 MiB (measured idle 40 MiB, peak 80 MiB), data and metadata on two named volumes, started when the first bucket is created and kept running after.
- Config: `db_engine = "lmdb"`, `replication_factor = 1`, `s3_region = "garage"`, no `root_domain`, a generated `rpc_secret` and `admin_token` kept in the platform's secrets (the admin token is the only credential the server uses; the admin and RPC ports are never published). Bootstrapping: wait for the admin API, read the node id, assign one zone with a nominal capacity (a weight, not a quota), apply the layout; idempotent.
- A bucket: `CreateBucket` with a global alias made unique and valid (`nd-<short id>`; bucket names are global in Garage), one key per bucket-app attachment (`CreateKey`, shown once, stored encrypted), `AllowBucketKey` read/write, quotas set from the bucket's size limit. Injected variables: endpoint (public, path style), region `garage`, bucket, access key, secret, and a note that path style is required.
- Public bucket: turn on `websiteAccess` and serve through Caddy at `https://s3.<host>/public/<bucket alias>/<key>`. Private: nothing, keys or signed URLs only. Public is the whole bucket, with no per-prefix public read and no listing. The platform never promises bucket policies or ACLs (both answer 501).
- Browser uploads: presigned PUT/POST plus the bucket CORS rule above, which Garage supports.
- Endpoint: `s3.<domain>` in domain mode, `s3.<ip-with-dashes>.sslip.io` in IP mode; one Caddy route; no wildcard certificate; Host is preserved by default (do not add `header_up Host`).
- Backup (6.4, 6.6): per run, `garage meta snapshot`, then copy the newest snapshot as `data.mdb` together with `node_key`, `node_key.pub`, `cluster_layout`, `data_layout`, and mirror `data/` with `rsync -a` (blocks are immutable, so later runs only copy new blocks; one mirror, not a tarball per day, since bucket data can be large). Restoring needs the same `rpc_secret`, so that secret is in the key file the whole-server restore already carries. Tested: restore into empty volumes works.
- Does not work, with the workaround: no `PutBucketPolicy`/`PutBucketAcl` (public is the website switch); the web endpoint needs a bucket-specific Host (Caddy rewrite above); the image has no shell (health check over HTTP `/health` on the admin port, from the server, not a container command); no listing for anonymous users (the dashboard's file browser lists through the key).

### Valkey (task 6.3)

- Valkey, not Redis. `valkey/valkey:9.2.1-alpine3.24`, BSD-3-Clause against Redis 8's source-available or AGPL options (AGPL would be allowed for us, but BSD removes the question for every user who forks or redistributes), 28 MiB against 50 MiB at idle, same protocol and same `REDIS_URL` format. The injected variable stays `REDIS_URL` (`redis://:<password>@<name>:6379`); `VALKEY_URL` is not added.
- Command: `valkey-server --requirepass <generated> --appendonly yes --appendfsync everysec --save "3600 1 300 100 60 10000" --maxmemory <75% of the container limit> --maxmemory-policy noeviction`, data volume at `/data`, private network only, never published. Default container limit 128 MiB (so `maxmemory` 96mb); the owner's memory setting rescales both.
- Persistence is on by default (restart and SIGKILL tested); losing up to one second of writes on a crash is the documented bound.

### Postgres (task 6.2)

- Default major **18**: `postgres:18.7-alpine` (update to the newest 18.x at build time and pin it). 19.0 is only weeks old; the rule is to move the default to the newest major once its second or third minor release is out, and an existing service never changes its major by itself. The platform's own database stays on 17 until its own upgrade. Offer 16, 17 and 18 as choices (all in support); the service's `version` records the major.
- Container limit default 256 MiB, settings by the scaling rule in section 3 (at 256 MiB: `shared_buffers=64MB`, `effective_cache_size=128MB`, `work_mem=4MB`, `maintenance_work_mem=32MB`, `max_connections=50`, `wal_compression=on`, `max_wal_size=512MB`). A memory change rewrites the settings and restarts the container.
- Volume mounted at `/var/lib/postgresql` for 18 and later (at `/var/lib/postgresql/data` for 16 and 17: the mount differs by major; keep it in one function). A generated password, a private network, never published unless the owner turns on public access.
- Backup: `pg_dump -Fc -Z zstd:3` from a separate container of the service's own major image on the service's network (about 3 s for a 110 MB database, 43 MB file); restore: `pg_restore --no-owner` into a freshly created database (2 s for that size; 15 s for 269 MB with an index). A dump client older than the server fails, so use the matching or newer image.
- Upgrading a major: dump and restore into a new container of the newer major, old volume kept until confirmed.
