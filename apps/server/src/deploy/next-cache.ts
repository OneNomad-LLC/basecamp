import { inArray } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { app } from "../db/schema.ts";
import { inspectImageRuntime } from "../docker/images.ts";
import type { Owner } from "../docker/labels.ts";
import { ensureVolume, listVolumes, NEXT_CACHE_KIND, nextCacheVolume, removeVolume, runVolumeHelper } from "../docker/volumes.ts";
import { reasonOf, type Logger } from "../logger.ts";

// Next.js caches that survive a redeploy (F14, task 5.2; evidence in docs/spikes/nextjs.md, decision in Q-21).
//
// A Next.js app (detected at build, see `frameworkOf`) gets one named volume per app, mounted at `<WORKDIR>/.next/cache` in
// every version's container: the old and the new one share it during a switch (Next writes entries atomically). That folder holds
// the fetch/data cache and the image optimisation cache, neither tied to a build. Never `.next/server/route-cache`: rendered ISR
// pages are stored by route, so a new version would serve the old one's HTML with links to chunks it no longer has.
//
// Limits, stated: the folder is the one `next start` uses (Railpack images, and Dockerfile apps that run `next start` from the
// WORKDIR). An app that runs `node .next/standalone/server.js` keeps its caches under `.next/standalone/.next/cache`, which this
// does not mount: that cannot be known without reading the Dockerfile's command. A Dockerfile with no WORKDIR gets no volume.

/** The most a Next.js cache volume may hold: Next.js itself has no limit on these folders. */
export const NEXT_CACHE_CAP_BYTES = 1024 ** 3;
/** The volume is checked after a deploy goes live and by the upkeep, which runs this often at most. */
export const NEXT_CACHE_UPKEEP_MS = 6 * 3_600_000;

const MARKER = ".nomad-owner";
const ROOT_USER = /^(|0|root)(:.*)?$/;
const NUMERIC_USER = /^\d+(:\d+)?$/;
const SAFE_USER = /^[A-Za-z0-9_.-]+(:[A-Za-z0-9_.-]+)?$/;

export type Note = (text: string) => void;

/** Where `.next/cache` is in an image with this working directory. Undefined when the image has none (then there is nothing to mount at). */
export function cachePathOf(workingDir: string): string | undefined {
  const dir = workingDir.replace(/\/+$/, "");
  return dir.startsWith("/") && dir !== "" ? `${dir}/.next/cache` : undefined;
}

/** How a volume has to be made writable for the image's user: not at all (root), by numeric id (busybox), or by name (only the image knows the id). */
export function ownerPlan(user: string): { kind: "root" } | { kind: "numeric" | "named"; user: string } | { kind: "unsafe" } {
  const u = user.trim();
  if (ROOT_USER.test(u)) return { kind: "root" };
  if (!SAFE_USER.test(u)) return { kind: "unsafe" };
  return { kind: NUMERIC_USER.test(u) ? "numeric" : "named", user: u };
}

/** The script that gives the volume to `user` once: a marker file in the volume says it was done, so later deploys skip the (recursive) chown. */
export const chownScript = (user: string): string =>
  `U='${user}'; if [ "$(cat /v/${MARKER} 2>/dev/null)" = "$U" ]; then echo already; else chown -R "$U" /v && printf %s "$U" > /v/${MARKER} && echo chowned; fi`;

/**
 * Make the app's cache volume ready for a new container: create it, make it writable for the image's user, and say where it mounts.
 * Returns undefined (and says why through `note`) when the app should start without it: it never fails a deployment.
 */
export async function prepareNextCache(o: { appId: string; image: string; note: Note }): Promise<{ name: string; path: string } | undefined> {
  const owner: Owner = { appId: o.appId };
  try {
    const runtime = await inspectImageRuntime(o.image);
    if (!runtime) throw new Error(`image "${o.image}" was not found`);
    const path = cachePathOf(runtime.workingDir);
    if (!path) {
      o.note("This looks like a Next.js app, but its image has no working directory to keep the cache in, so its caches start empty on each deploy.");
      return undefined;
    }
    const name = nextCacheVolume(o.appId);
    await ensureVolume(name, owner, NEXT_CACHE_KIND);
    const plan = ownerPlan(runtime.user);
    if (plan.kind === "unsafe") {
      o.note(`The image runs as "${runtime.user}", which the platform cannot make the cache writable for, so its caches start empty on each deploy.`);
      return undefined;
    }
    if (plan.kind !== "root") {
      const out = await runVolumeHelper({ volume: name, owner, script: chownScript(plan.user), ...(plan.kind === "named" ? { image: o.image } : {}) });
      if (out.endsWith("chowned")) o.note(`The Next.js cache volume was made writable for the app's user (${plan.user}).`);
    }
    o.note(`Next.js caches (data and images) are kept across deploys in a volume at ${path}.`);
    return { name, path };
  } catch (e) {
    o.note(`The Next.js cache volume could not be set up (${reasonOf(e)}), so this version starts without it and its caches start empty.`);
    return undefined;
  }
}

// ---- the size cap ----------------------------------------------------------------------------------------------

export interface CacheEntry {
  /** Which cache the entry is in: image-cache entries go first, they are the cheapest to rebuild and the biggest. */
  kind: "images" | "fetch-cache";
  /** Relative to the volume root, e.g. `images/<hash>` or `fetch-cache/<sha256>`. */
  path: string;
  /** Seconds since the epoch of its last change. */
  mtime: number;
  kb: number;
}

/** The measure script's output: the volume's total in KiB, a line `---`, then one `mtime kb path` line per entry. */
export const measureScript =
  `cd /v; du -sk . | cut -f1; echo ---; for p in images/* fetch-cache/*; do [ -e "$p" ] && echo "$(stat -c %Y "$p") $(du -sk "$p" | cut -f1) $p"; done; true`;

export function parseMeasure(output: string): { totalKb: number; entries: CacheEntry[] } {
  const [head = "", ...rest] = output.split(/\r?\n/);
  const entries: CacheEntry[] = [];
  for (const line of rest) {
    const m = /^(\d+) (\d+) (images|fetch-cache)\/([A-Za-z0-9_.-]+)$/.exec(line.trim());
    if (m) entries.push({ kind: m[3] as CacheEntry["kind"], path: `${m[3]}/${m[4]}`, mtime: Number(m[1]), kb: Number(m[2]) });
  }
  return { totalKb: Number(head.trim()) || 0, entries };
}

/** What to delete to get from `totalKb` down to `capBytes`: image-cache entries oldest first, then fetch-cache entries oldest first, and no more than needed. */
export function planPrune(totalKb: number, entries: CacheEntry[], capBytes: number): { remove: CacheEntry[]; afterKb: number } {
  const capKb = Math.floor(capBytes / 1024);
  const order = (kind: CacheEntry["kind"]) => entries.filter((e) => e.kind === kind).sort((a, b) => a.mtime - b.mtime || a.path.localeCompare(b.path));
  const remove: CacheEntry[] = [];
  let left = totalKb;
  for (const e of [...order("images"), ...order("fetch-cache")]) {
    if (left <= capKb) break;
    remove.push(e);
    left -= e.kb;
  }
  return { remove, afterKb: Math.max(left, 0) };
}

const size = (kb: number) => (kb >= 1024 * 1024 ? `${(kb / 1024 / 1024).toFixed(1)} GiB` : `${Math.max(1, Math.round(kb / 1024))} MiB`);

export interface CapOptions {
  capBytes?: number;
  note: Note;
}

/**
 * Measure an app's cache volume and, when it is over the cap, clear the oldest image-cache entries first, then the oldest
 * data-cache entries, until it is under. Says what it did through `note`. Never throws: a deploy must not fail over a cache.
 */
export async function enforceNextCacheCap(appId: string, o: CapOptions): Promise<{ overBy: number; removed: number } | undefined> {
  const owner: Owner = { appId };
  const volume = nextCacheVolume(appId);
  const capBytes = o.capBytes ?? NEXT_CACHE_CAP_BYTES;
  try {
    const { totalKb, entries } = parseMeasure(await runVolumeHelper({ volume, owner, script: measureScript }));
    if (totalKb * 1024 <= capBytes) return { overBy: 0, removed: 0 };
    const { remove, afterKb } = planPrune(totalKb, entries, capBytes);
    // One rm per chunk: the names are hashes (checked by parseMeasure), and a command line has a length limit.
    for (let i = 0; i < remove.length; i += 100) {
      await runVolumeHelper({ volume, owner, script: `cd /v && rm -rf -- ${remove.slice(i, i + 100).map((e) => e.path).join(" ")}` });
    }
    const images = remove.filter((e) => e.kind === "images");
    const fetched = remove.filter((e) => e.kind === "fetch-cache");
    const parts = [
      images.length ? `${images.length} image-cache ${images.length === 1 ? "entry" : "entries"} (${size(images.reduce((n, e) => n + e.kb, 0))})` : "",
      fetched.length ? `${fetched.length} data-cache ${fetched.length === 1 ? "entry" : "entries"} (${size(fetched.reduce((n, e) => n + e.kb, 0))})` : "",
    ].filter(Boolean);
    o.note(`The Next.js cache was ${size(totalKb)}, over its ${size(Math.floor(capBytes / 1024))} cap. ${parts.length ? `Cleared the oldest ${parts.join(" and ")}` : "There was nothing the platform could clear"}; it is now ${size(afterKb)}.${afterKb * 1024 > capBytes ? " It is still over the cap: the rest is not image or data cache entries, so it was left alone." : ""}`);
    return { overBy: totalKb * 1024 - capBytes, removed: remove.length };
  } catch (e) {
    o.note(`The size of the Next.js cache could not be checked (${reasonOf(e)}); the next check tries again.`);
    return undefined;
  }
}

// ---- upkeep ----------------------------------------------------------------------------------------------------

/**
 * For every Next.js cache volume: remove it when its app is gone (a leftover of an interrupted delete), else enforce the cap.
 * Never throws; one volume's problem does not stop the others.
 */
export async function nextCacheUpkeep(db: Db, o: { log?: Logger; capBytes?: number } = {}): Promise<{ removed: string[]; checked: number }> {
  const removed: string[] = [];
  let checked = 0;
  try {
    const volumes = await listVolumes(NEXT_CACHE_KIND);
    const ids = volumes.map((v) => v.appId).filter((x): x is string => !!x);
    const alive = new Set(ids.length ? (await db.select({ id: app.id }).from(app).where(inArray(app.id, ids))).map((r) => r.id) : []);
    for (const v of volumes) {
      if (!v.appId) continue;
      if (!alive.has(v.appId)) {
        await removeVolume(v.name).then(() => { removed.push(v.name); }, (e: unknown) => o.log?.warn({ volume: v.name, reason: reasonOf(e) }, "A Next.js cache volume of a deleted app could not be removed; the next check tries again."));
        continue;
      }
      checked++;
      await enforceNextCacheCap(v.appId, { ...(o.capBytes ? { capBytes: o.capBytes } : {}), note: (text) => o.log?.warn({ appId: v.appId }, text) });
    }
  } catch (e) {
    o.log?.warn({ reason: reasonOf(e) }, "The Next.js cache check failed; the next one tries again.");
  }
  return { removed, checked };
}

/** `nextCacheUpkeep`, at most once per `everyMs` however often it is called (the worker's upkeep tick is once a minute). The first call runs. */
export function throttledNextCacheUpkeep(db: Db, o: { log?: Logger; everyMs?: number; now?: () => number } = {}): () => Promise<void> {
  let last = -Infinity;
  const now = o.now ?? Date.now;
  return async () => {
    if (now() - last < (o.everyMs ?? NEXT_CACHE_UPKEEP_MS)) return;
    last = now();
    await nextCacheUpkeep(db, o.log ? { log: o.log } : {});
  };
}
