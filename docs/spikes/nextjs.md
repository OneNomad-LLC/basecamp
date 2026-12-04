# Spike 5.1: Next.js in a container (caches and skew protection)

Date: 2026-12-04. Feeds tasks 5.2 (caches survive redeploys) and 5.3 (skew protection). Both are F14.

## Questions

1. Where do the ISR/data cache and the image cache live in a Railpack-built image (also with `output: "standalone"`)? Is a volume at that folder enough for the next version to reuse them, or are entries tied to a build id? Could the platform inject a `cacheHandler` without user config? Is the folder writable, and as which user?
2. How does current Next.js do skew protection off Vercel (what the client sends, what the platform must route)?
3. What does Railpack do with a Next.js app in our builder (start command, port, standalone, `.next/cache` in the image)?

## What was run

- Fixture: `e2e/fixtures/nextjs-isr/` (App Router, plain JS, pinned `next@16.5.0`, `react@19.3.1`; 16.5.0 is the npm `latest` on 2026-12-04). Pages: `/isr` (`revalidate = 30`, prints generation time, `.next/BUILD_ID` and `NEXT_PUBLIC_VERSION`, plus a client component so each version has its own client chunk), `/data` (force-dynamic page that `fetch`es its own `/api/time` with `next: { revalidate: 3600 }`: the data cache), `/img` (`next/image` with `public/sample.png`), `/action` (client component calling a server action), `/` (links, for RSC navigation). `STANDALONE=1` at build time turns on `output: "standalone"`. Build env var `NEXT_DEPLOYMENT_ID` is read by Next.js itself.
- Builds: our builder exactly as `apps/server/src/build/railpack.ts` runs it: image `nomad-builder:railpack-0.45.0-buildkit-0.34.2` (Railpack 0.45.0, BuildKit 0.34.2 rootless), the `SCRIPT` text extracted from `railpack.ts`, the repo's `builder-seccomp.json`, 4 GB memory, app env vars passed as `NDV_<name>` plus `ND_BUILD_VARS`. The server's own job code was not run (no `node_modules` in the worktree), so this is the same builder container driven by a shell script, not the job. First build 57 s, warm-cache builds about 48 s. Node 26.13.1 chosen by Railpack. Docker Desktop 29.9.3.
- Images: `v1`, `v2` (`NEXT_PUBLIC_VERSION=v1|v2`), `v1d`, `v2d` (same, plus `NEXT_DEPLOYMENT_ID=dpl-v1|dpl-v2`), `sa1` (standalone), and a copy of the fixture on `next@15.5.29` (`n15`).
- Harness mistake worth knowing: the builder's `ND_ENV_HASH` is what makes a changed env var invalidate the cached build layer. With a constant hash my second build silently reused the first build's layer (same BUILD_ID). The real job passes the keyed hash, so this does not affect the product, but it shows the hash is load-bearing.
- Runs: containers on the default bridge with the folder mounted from named volumes, requests with `curl` and with the Browser pane (real Next client, captured requests).

## Findings

### 1. Caches

**Where things live** (Next 16.5.0, Railpack image, workdir `/app`, `next start`, process runs as `root`):

| Cache | Folder | Notes |
|---|---|---|
| Fetch/data cache (`fetch` with `next.revalidate`, `unstable_cache`) | `/app/.next/cache/fetch-cache/<sha256>` | key is a hash of the request, no build id |
| Image optimisation cache | `/app/.next/cache/images/<hash>/<expire>.<etag>.<ext>` | key is a hash of url, width, quality, format; no build id |
| ISR pages (HTML, `.rsc`, `.meta`, segment files), pages written at runtime | `/app/.next/server/route-cache/APP_PAGE/<sha256 of route>/$/<path>.{html,rsc,meta}` and `...segments/` | route-scoped, no build id. Pages prerendered at build time are in `/app/.next/server/app/isr.html` etc. and are the build's "seed" |

Evidence (listing after running version 1 with two volumes mounted, at `/app/.next/cache` and `/app/.next/server/route-cache`):

```
.next/cache/fetch-cache/be0a6f42...ed87
.next/cache/images/m6JvhnqJ_.../14400.1796370359292.85y-_tML10x....webp
.next/server/route-cache/APP_PAGE/c38585ba.../$/isr.html  (+ isr.rsc, isr.meta, isr.segments/...)
```

Next 16.5.0 source: `FileSystemCache.getFilePath` (`dist/server/lib/incremental-cache/file-system-cache.js`) puts fetch entries in `<serverDistDir>/../cache/fetch-cache` (comment in the source: "so it can be persisted across deploys") and scoped response entries in `<serverDistDir>/route-cache`. `getRouteCacheKey` hashes only the source route. The same layout appeared on `next@15.5.29` (`/app/.next/server/route-cache/APP_PAGE/c38585ba.../$/isr.html`, `.next/cache/fetch-cache/`, images under `.next/cache/images`). Older 15.x releases without route-cache: UNVERIFIED (they wrote runtime pages under `.next/server/app`).

Railpack's image has no `/app/.next/cache` at all (the Turbopack build did not leave one; `ls /app/.next/cache` fails). A Webpack build leaves `.next/cache/webpack` there: UNVERIFIED. The folder is writable by the container's root user. With `--user 1000:1000` and a fresh named volume (root-owned) nothing is written and the server logs `EACCES: permission denied, mkdir '/app/.next/cache/images'` while still serving (image 200, no cache files). So a volume must be made writable for the app's user (a Dockerfile app with `USER node` is the case).

**Reuse by a second version** (v1 run, warmed, stopped; v2 started on the same volumes):

| Mounted | `/data` (fetch cache) | image | `/isr` |
|---|---|---|---|
| only `.next/cache` | reused (`fetched 03:54:52` from v1) | `X-Nextjs-Cache: HIT` | v2's own prerendered page (`version v2`, v2 build id) |
| `.next/cache` and `.next/server/route-cache` | reused | HIT | **v1's page served by v2**: `generated ... build OdBHsThbWCjoGz5kM_1l- version v1`, with 8 of its 9 script URLs 200 and one `404` (v1's client chunk `1w3z25m9kothm.js` does not exist in v2) |

So the data cache and the image cache survive a redeploy with a volume at `.next/cache` and nothing else. Entries are not tied to a build id. The ISR/route cache is also not tied to a build id, which is the problem: a second version serves the first version's cached HTML, whose script tags point at the first version's hashed chunks. Those chunks are gone from the new container, so the page loads without its client code until it is revalidated (30 s here; hours or `1y` for typical ISR). Mounting `server/app` or `server/` instead would be worse (it hides the new build's own `page.js`), and I did not try it.

Every version also ships its own prerendered ISR pages (the seed), so with no route-cache volume an ISR page never starts cold. What is lost on redeploy is only what was generated at runtime: on-demand paths (`dynamicParams`) and regenerated copies. I did not build an on-demand dynamic route; they use the same `route-cache` code path (UNVERIFIED).

**Standalone** (`sa1`): Railpack still starts `npm run start` = `next start` from `/app`, so the folders above are unchanged. `.next/standalone/` is in the image but unused. If the user starts `node .next/standalone/server.js` themselves, the caches move under that folder: `/app/.next/standalone/.next/cache/fetch-cache/...` and `/app/.next/standalone/.next/server/route-cache/...` (observed). Standalone does not copy `public/` or `.next/static/`, so the image request returned 404 in that run; that is the user's job and not about caches.

**Custom cache handler.** `NEXT_CACHE_HANDLER_PATH` is an environment variable Next reads (`dist/server/config-shared.js:103`, default for `cacheHandler`). Set at container start on an image built without any `cacheHandler`, a handler mounted at `/h/h.js` was loaded and called: `HANDLER get /route-cache/APP_PAGE/c38585.../$/isr`, `HANDLER set ...`, and `HANDLER get be0a6f42...` for the fetch entry. So the platform can inject a handler with no user config. The image cache does not go through the handler (no log line for it), so it needs the volume anyway. Also present in the bundle but untested: `NEXT_STATIC_CACHE_HANDLER_PATH`, `NEXT_REMOTE_CACHE_HANDLER_PATH`, `NEXT_DEFAULT_CACHE_HANDLER_PATH`.

**Size cap.** I found no disk size limit for the image or fetch cache in Next 16.5.0's config defaults (`cacheMaxMemorySize` only limits memory). UNVERIFIED that nothing evicts: the cap has to be the platform's.

### 2. Skew protection

Setting `NEXT_DEPLOYMENT_ID=<id>` for `next build` (or `deploymentId` in `next.config`; the env var wins, `dist/server/config.js:805`) made, in the built app and with the real client:

- Every script tag and chunk request carries `?dpl=<id>`: `GET /_next/static/chunks/06u3fo34cc4ga.js?dpl=dpl-v1`. `<html data-dpl-id="dpl-v1">`.
- The client sends header `x-deployment-id: dpl-v1` on RSC navigations (`rsc: 1`, `?_rsc=...`) and on server action POSTs (captured in the browser with a fetch wrapper):
  ```
  GET  /isr?_rsc=...   rsc: 1  next-url: /   x-deployment-id: dpl-v1
  POST /action         next-action: 4048afcd...  x-deployment-id: dpl-v1
  ```
  Source: `fetch-server-response.js:425`, `server-action-reducer.js:59`.
- `next/image` default loader adds `dpl` to `/_next/image?url=...` (`shared/lib/image-loader.js`, and `next-server.js:764` forwards it on the internal fetch). Seen in source, not in a captured request: UNVERIFIED on the wire.
- Not every asset request has `dpl`: `<link rel="preload" as="script" href="/_next/static/chunks/1oyrxi90x4jw8.js"/>` has none, and one chunk request in the capture (`1w3z25m9kothm.js`) had no `?dpl` next to its `?dpl=` twin. Chunk file names are content hashed, so an unlabelled request can be matched by file name.
- The server never refuses a mismatched id. `x-deployment-id: dpl-v1` sent to the v2 container returned the page (or a 307 to `?_rsc` for a bare RSC request). Asset requests with `?dpl=dpl-v1` return 200 on v2 when the chunk exists in both builds and 404 when it is v1-only (`1w3z25m9kothm.js`: 404). The server returns the response header `x-nextjs-deployment-id: dpl-v2`.
- When the response's deployment id differs from the client's, the client does a hard navigation instead of a soft one (`fetch-server-response.js:159`, `doMpaNavigation`). So an old tab whose request reaches the new version reloads cleanly on its next link click; only server actions and lazily loaded chunks break.
- With a deployment id and no `generateBuildId`, `BUILD_ID` is a constant (`build-TfctsWXpff2fKS` in both `v1d` and `v2d`; `build/index.js:447`). Nothing keyed by build id can tell versions apart then.
- Server action ids for a top-level action were identical across builds (`4048afcd...` worked on both containers), so for plain actions a wrong-version hit often still works. Actions that close over values are encrypted with a per-build key: not tested, UNVERIFIED.
- Alternative: `experimental.useSkewCookie` sets `Set-Cookie: __vdpl=<id>; Path=/; HttpOnly` on every response and keeps the id out of URLs and headers (`load-custom-routes.js:488`, `define-env.js:95`). Not run. A cookie is per browser, not per tab: an old tab's response from version 1 would reset it to version 1 for new tabs. Not recommended.
- `experimental.runtimeServerDeploymentId` (set the id at start with `NEXT_DEPLOYMENT_ID` instead of build time) exists in 16.5.0: UNVERIFIED, not run.

What a platform must do: keep the old version's container running, and route a request to the container whose id matches: the `x-deployment-id` header if present, else the `dpl` query parameter, else (no label) the current version, except `/_next/static/*` with no label, where a 404 from the current version may be retried on the previous one.

### 3. What Railpack does with Next.js

From the build log of our builder (Railpack 0.45.0, `package-lock.json` present):

```
Detected Node / Using npm package manager     node 26.13.1
install: npm install        build: npm run build        Deploy: npm run start
```

- Start command `npm run start` (so `next start`), via `/bin/bash -c`; image `Env` has `NODE_ENV=production`, `NEXT_TELEMETRY_DISABLED=1`; working dir `/app`; user root. No Next.js-specific step: no standalone detection, nothing special for `.next/cache`.
- Port: nothing set by Railpack. `next start` listens on `PORT` or 3000 on all interfaces. Our deploy sets the port as it does for any app.
- Standalone output (`STANDALONE=1`) is built but ignored: still `next start` (it works; `.next/standalone` is dead weight in the image).
- `.next/cache` is not in the Turbopack-built image (see above). The build also copies `/app/node_modules` and `/root/.cache`.
- Container runtime in `apps/server/src/docker/containers.ts`: `ReadonlyRootfs: false`, `no-new-privileges`, user from the image. The folders are writable as root.

## Decision

### Task 5.2 (caches)

- Detect a Next.js app at build (dependency `next` in `package.json`; for a Dockerfile app the same file in the build context). Give it one named volume per app, mounted at **`/app/.next/cache`** only (use the image's `WorkingDir`, not a hard-coded `/app`; for `output: "standalone"` with a user-run `server.js` the folder moves, which we cannot know: UNVERIFIED how to detect, so state that the setting covers `next start` and Railpack images). Mount the same volume in the old and new container during a switch (file entries are written atomically; both read the same files).
- That gives the **data cache and the image cache** across redeploys, with no cache handler and no user config. Proven: the new version served `fetched` data and `X-Nextjs-Cache: HIT` images written by the old one.
- **Do not mount `.next/server/route-cache` across versions.** The ISR HTML written by one build is served by the next build and references the old build's chunks (404 shown). Each version starts from its own prerendered pages. This means "the ISR cache survives redeploys" in F14 is only true for the fetch/data cache behind it, not for rendered pages. **Open question for the founder** (Blocking: no): is that acceptable, or should the platform go further? The further option is `NEXT_CACHE_HANDLER_PATH` pointing at a platform-provided handler that keeps route entries keyed by deployment id (survives restarts of one version, never crosses versions), or crossing versions only while skew protection still serves the old assets. Neither is needed for the first cut. Assumed meanwhile: `.next/cache` only.
- Volume ownership: create the volume writable by the image's user (Docker makes it root-owned and Next then fails silently, shown with `--user 1000:1000`). Read `Config.User` from the image and `chown` once, or run a one-off root container. Railpack images are root, so the common case works without it.
- Size cap: Next has none for these folders, so enforce it in the platform (measure the volume, refuse to grow or prune the oldest image entries when over the cap, with the message the task asks for). Remove the volume with the app.
- Limit: a mounted volume hides `.next/cache` from the image (a Webpack build's `.next/cache/webpack` there is irrelevant at runtime).

### Task 5.3 (skew protection)

- Set `NEXT_DEPLOYMENT_ID=<deployment id>` as a **build** environment variable (the builder takes app env vars as `NDV_*`; this one must change on each deploy, and it feeds the secrets hash so the build step re-runs; that is expected, a new deployment is a new build) and also as a runtime variable of the container (harmless; the id is baked into `required-server-files.json`). Id charset: letters, digits, `-`, `_`, so it is safe in a query and header; the platform's deployment id works. Only for apps detected as Next.js. A user-set `deploymentId` in `next.config` is overridden by the env var (per `config.js:805`).
- What to route on, in this order: header `x-deployment-id` (RSC navigations and server actions), then the `dpl` query parameter (`/_next/static/*` scripts and `/_next/image`), then no label. Route a labelled request to the container with that id if it is running (current or the one previous version), else to the current version. For an unlabelled `/_next/static/*` request, the file name is content hashed: send to current, and on a 404 retry on the previous version if it runs. Everything else unlabelled (documents, API calls, cookies) goes to the current version, as a new visit should.
- Do not use the cookie option.
- Window: default 1 hour, per-app setting, previous version only (as the task says). After the window the previous container stops and labelled requests fall through to the current version: old tabs' asset requests get 404 for chunks that no longer exist and the next link click does a full page load (the client sees a different `x-nextjs-deployment-id` and reloads). Server actions from an old tab may fail after that point.
- Test hints for 5.3 with this fixture: build `v1d`/`v2d` style (id per build), run both, send `x-deployment-id: dpl-v1` and `?dpl=dpl-v1` to the proxy and expect v1 for `/_next/static/chunks/1w3z25m9kothm.js`-style v1-only files, which return 404 from v2.
- With a deployment id the build id is constant, so tests must not use BUILD_ID to tell versions apart: use the id header on responses (`x-nextjs-deployment-id`).

Unverified, listed together: Next 15.x before 15.5; Webpack build cache in the image; on-demand ISR route entries; `/_next/image` carrying `dpl` on the wire; encrypted closure server actions across builds; `useSkewCookie`; `runtimeServerDeploymentId`; whether a Dockerfile-built Next app (not Railpack) sees the same folders (it should: same Next, `WORKDIR` may differ); Vercel's own ISR-across-deployments behaviour (not checked).
