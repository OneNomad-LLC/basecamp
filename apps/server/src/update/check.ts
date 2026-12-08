import { and, eq, sql } from "drizzle-orm";
import { brand } from "@onenomad/schema/brand";
import { upgradeCommand, type ServerUpdate } from "@onenomad/schema/entities/update";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { takeLease } from "../cron/scheduler.ts";
import type { Db } from "../db/client.ts";
import { appEvent, organisation, serverUpdate } from "../db/schema.ts";
import { githubUrls } from "../github/client.ts";
import type { Deps } from "../http/deps.ts";
import { logError, type Logger } from "../logger.ts";
import { sleep } from "../sleep.ts";
import { hostFinish } from "./finish.ts";
import { finishAsked, readHost, writeRequest } from "./host.ts";
import { newerThan, onOffer, parseReleases, type StoredRelease } from "./releases.ts";

// The server's own updates: what GitHub's public releases hold that is newer than the running version, kept in `server_update`, and the
// automatic update. The check is one anonymous request to GitHub's API (no token, nothing about this server but the product's name and
// version in the User-Agent), every 6 hours from one timer and when the owner asks. The update itself is the host's (host.ts).

export const RELEASES_REPO = "OneNomad-LLC/basecamp";
export const CHECK_EVERY_MS = 6 * 60 * 60_000;
export const UPDATE_TICK_MS = 5 * 60_000;
const TIMEOUT_MS = 20_000;
const LEASE = "updates";

export type UpdateDeps = Pick<Deps, "db" | "config" | "clock">;

const settingsOf = async (db: Db, organisationId: string) => (await db.select().from(serverUpdate).where(eq(serverUpdate.organisationId, organisationId)))[0];

/** What the API answers: the stored check filtered by the version running now, the switches, and the update's state on the host. */
export async function updateState(deps: UpdateDeps, organisationId: string): Promise<ServerUpdate> {
  const { config } = deps;
  const row = await settingsOf(deps.db, organisationId);
  const releases = onOffer(row?.releases ?? [], config.version);
  const host = readHost(config.dataDir, deps.clock());
  const { behind, finishing, command: hostCommand } = hostFinish({ hostLevel: config.hostLevel, version: config.version, canUpdate: host.canUpdate, run: host.run, askedVersion: finishAsked(config.dataDir) });
  return {
    version: config.version, checkAutomatically: row?.checkAutomatically ?? true, updateAutomatically: row?.updateAutomatically ?? false,
    checkedAt: row?.checkedAt?.toISOString() ?? null, checkError: row?.checkError ?? null,
    releases, breaking: releases.some((r) => r.breaking), canUpdate: host.canUpdate, command: releases[0] ? upgradeCommand(releases[0].version) : null, update: host.run, host: { behind, finishing, command: hostCommand },
  };
}

async function fetchReleases(config: Deps["config"], stop?: AbortSignal): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`${githubUrls(config).api}/repos/${RELEASES_REPO}/releases?per_page=100`, {
      headers: { accept: "application/vnd.github+json", "user-agent": `${brand.productName.replaceAll(" ", "-")}/${config.version}` },
      signal: AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), ...(stop ? [stop] : [])]),
    });
  } catch {
    throw new Error("GitHub could not be reached.");
  }
  if (!res.ok) throw new Error(`GitHub answered ${res.status}.`);
  return res.json().catch(() => { throw new Error("GitHub's answer was not JSON."); });
}

/**
 * Asks GitHub for the releases and stores the ones newer than the running version. A check that fails stores why and keeps the releases of
 * the last one that worked. Then, with `updateAutomatically` on, asks the host's updater for the newest release, unless the way to it
 * crosses a breaking release (that waits for a person, who is notified), an update is already under way, or the same update has just failed.
 */
export async function checkForUpdates(deps: UpdateDeps, organisationId: string, stop?: AbortSignal): Promise<void> {
  const { db, config } = deps;
  const now = deps.clock();
  let found: { releases: StoredRelease[]; checkError: null } | { checkError: string };
  try {
    found = { releases: newerThan(parseReleases(await fetchReleases(config, stop)), config.version), checkError: null };
  } catch (e) {
    if (stop?.aborted) return; // the server is stopping: not a failed check
    found = { checkError: e instanceof Error ? e.message.slice(0, 300) : "The check failed." };
  }
  const values = { ...found, checkedAt: now, updatedAt: now };
  const [row] = await db.insert(serverUpdate).values({ organisationId, ...values }).onConflictDoUpdate({ target: serverUpdate.organisationId, set: values }).returning();
  if (found.checkError !== null || !row!.updateAutomatically) return;

  const releases = onOffer(row!.releases, config.version);
  const newest = releases[0];
  const host = readHost(config.dataDir, now);
  if (!newest || !host.canUpdate || host.run.state === "requested" || host.run.state === "running") return;
  if (host.run.state === "failed" && host.run.version === newest.version) return;
  const breaking = releases.filter((r) => r.breaking).map((r) => r.version);
  if (breaking.length === 0) { writeRequest(config.dataDir, newest.version, now); return; }
  // It waits for a person, who is told once per release: `update.waiting` goes to the server's notification channels.
  await db.transaction(async (tx) => {
    const claimed = await tx.update(serverUpdate).set({ notifiedVersion: newest.version })
      .where(and(eq(serverUpdate.organisationId, organisationId), sql`${serverUpdate.notifiedVersion} is distinct from ${newest.version}`)).returning({ id: serverUpdate.organisationId });
    if (claimed.length > 0) await tx.insert(appEvent).values({ id: newId(idPrefixes.event), organisationId, projectId: null, type: "update.waiting", detail: { version: newest.version, running: config.version, breaking }, createdAt: now });
  });
}

export interface UpdateSchedulerOptions extends UpdateDeps {
  /** Names this process in the lease. */
  holder: string;
  log?: Logger;
  tickMs?: number;
  /** No timer: the caller runs `tick()` itself (tests). */
  manual?: boolean;
}

/** One timer: every few minutes, an organisation whose check is on and whose last one is 6 hours old (or was never made) is checked. */
export function startUpdateScheduler(o: UpdateSchedulerOptions): { tick(): Promise<void>; stop(): Promise<void> } {
  const stopped = new AbortController();
  async function pass(): Promise<void> {
    const now = o.clock();
    if ((await takeLease(o.db, o.holder, now, LEASE)) === "no") return;
    for (const org of await o.db.select({ id: organisation.id }).from(organisation)) {
      const s = await settingsOf(o.db, org.id);
      if (s && (!s.checkAutomatically || (s.checkedAt && now.getTime() - s.checkedAt.getTime() < CHECK_EVERY_MS))) continue;
      await checkForUpdates(o, org.id, stopped.signal);
    }
  }

  let current: Promise<void> = Promise.resolve();
  const tick = (): Promise<void> => {
    current = current.then(pass).catch((e: unknown) => { if (o.log) logError(o.log, e, "The update check could not run its pass; it tries again.", {}); });
    return current;
  };
  const loop = o.manual ? Promise.resolve() : (async () => {
    while (!stopped.signal.aborted) {
      await tick();
      await sleep(o.tickMs ?? UPDATE_TICK_MS, stopped.signal);
    }
  })();
  return { tick, stop: async () => { stopped.abort(); await loop; await current; } };
}
