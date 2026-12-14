import { and, eq, inArray } from "drizzle-orm";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import type { Db } from "../db/client.ts";
import { app, appEvent, appHealth, deployment, environment } from "../db/schema.ts";
import { containerName } from "../deploy/names.ts";
import { defaultReach } from "../deploy/deploy.job.ts";
import { settingsOf } from "../deploy/facts.ts";
import { waitUntilHealthy } from "../deploy/health.ts";
import { IN_PROGRESS } from "../deploy/statuses.ts";
import { inspectContainer, restartContainer } from "../docker/containers.ts";
import { logError, type Logger } from "../logger.ts";

// The app-down monitor (F24). Each pass (the scheduler makes one a minute) asks every live production app's health path once, reaching the container the way the
// deploy's health check does (its address on the apps network, or its published port on Docker Desktop), and keeps a count of answers that failed in a row.
//   - After `DOWN_AFTER` failures in a row it writes one `app.down` event and remembers the outage (`app_health.down_since`).
//   - At that moment, a container that is running but not answering is restarted, once per outage: Docker's restart policy only acts on a process that
//     exits, and a hung one never does (a Node server stuck in a loop stays "Up" to Docker for as long as it hangs).
//   - When the app answers again it writes one `app.recovered` and forgets the outage. A long outage is one event, not one a minute.
//   - An app in the middle of a deploy (a deployment queued, building, starting or checking) is left alone: its count neither grows nor resets.
// An app with no live production version has nothing to ask and is not looked at.

export const DOWN_AFTER = 3;
const PROBE_TIMEOUT_MS = 5_000;

export interface MonitorDeps {
  db: Db;
  clock: () => Date;
  log?: Logger;
  /** How to reach a container. Default: by the platform, as the deploy does. */
  reach?: "internal" | "published";
}

/** Whether the live version answers its health path now, and whether its container is running at all. */
async function probe(d: MonitorDeps, dep: typeof deployment.$inferSelect, theApp: typeof app.$inferSelect): Promise<{ ok: boolean; running: boolean }> {
  const info = await inspectContainer(containerName(dep.id));
  const address = (d.reach ?? defaultReach()) === "published" ? info?.publishedAddress : info?.internalAddress;
  if (!info?.running || !address) return { ok: false, running: false };
  const path = settingsOf(dep, theApp).healthCheckPath;
  const url = `http://${address.host}:${address.port}${path.startsWith("/") ? path : `/${path}`}`;
  // startupMs 0: one try, no waiting. The request itself is bounded by the timeout.
  return { ok: (await waitUntilHealthy({ url, startupMs: 0, requestTimeoutMs: PROBE_TIMEOUT_MS })).result === "healthy", running: true };
}

async function probeOne(d: MonitorDeps, dep: typeof deployment.$inferSelect, theApp: typeof app.$inferSelect): Promise<void> {
  const { db } = d;
  const busy = await db.select({ id: deployment.id }).from(deployment).where(and(eq(deployment.appId, theApp.id), inArray(deployment.status, IN_PROGRESS))).limit(1);
  if (busy.length > 0) return;
  const { ok, running } = await probe(d, dep, theApp).catch(() => ({ ok: false, running: false })); // Docker unreachable: the app is not known to be up
  const now = d.clock();
  const [before] = await db.select().from(appHealth).where(eq(appHealth.appId, theApp.id));
  const failures = ok ? 0 : (before?.failures ?? 0) + 1;
  const announce = !ok && failures >= DOWN_AFTER && !before?.downSince;
  const recover = ok && !!before?.downSince;
  // A failed restart is logged and the outage is announced as it is: the message then does not claim a restart.
  const restarted = announce && running && await restartContainer(containerName(dep.id)).then(() => true, (e: unknown) => {
    if (d.log) logError(d.log, e, "A container that stopped answering could not be restarted.", { appId: theApp.id, deploymentId: dep.id });
    return false;
  });
  await db.transaction(async (tx) => {
    await tx.insert(appHealth).values({ appId: theApp.id, organisationId: theApp.organisationId, failures, checkedAt: now, downSince: announce ? now : null })
      .onConflictDoUpdate({ target: appHealth.appId, set: { failures, checkedAt: now, ...(announce ? { downSince: now } : recover ? { downSince: null } : {}) } });
    if (announce || recover) {
      await tx.insert(appEvent).values({
        id: newId(idPrefixes.event), organisationId: theApp.organisationId, projectId: theApp.projectId, appId: theApp.id, type: announce ? "app.down" : "app.recovered", subjectId: dep.id, createdAt: now,
        detail: announce ? { deploymentId: dep.id, failures, path: settingsOf(dep, theApp).healthCheckPath, restarted } : { deploymentId: dep.id, downSince: before!.downSince!.toISOString(), downMs: now.getTime() - before!.downSince!.getTime() },
      });
    }
  });
}

/** One pass over every live production app. Never throws; an app that cannot be checked is logged and skipped. */
export async function probeApps(d: MonitorDeps): Promise<void> {
  const live = await d.db.select({ dep: deployment, theApp: app }).from(deployment)
    .innerJoin(environment, eq(environment.id, deployment.environmentId)).innerJoin(app, eq(app.id, deployment.appId))
    .where(and(eq(deployment.status, "live"), eq(environment.kind, "production")));
  await Promise.all(live.map(async ({ dep, theApp }) => {
    try { await probeOne(d, dep, theApp); } catch (e) { if (d.log) logError(d.log, e, "An app could not be checked for the down monitor.", { appId: theApp.id }); }
  }));
}
