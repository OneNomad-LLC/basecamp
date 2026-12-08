import { inArray } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { app, project } from "../db/schema.ts";
import { listContainers } from "../docker/containers.ts";
import { connectToNetwork, disconnectFromNetwork, ensureProjectNetwork, listProjectNetworks, platformContainers, projectNetworkName, PROJECT_NETWORK_PREFIX, removeProjectNetwork } from "../docker/project-networks.ts";
import { DEFAULT_PROJECT_NETWORK_POOL } from "../docker/subnets.ts";
import { reasonOf, type Logger } from "../logger.ts";
import type { Deps } from "../http/deps.ts";
import { useProjectNetworks } from "./host-level.ts";

// Keeps the per-project networks right on a server that already has apps (the migration) and on every server afterwards (the reconcile).

type NetConfig = Pick<Deps["config"], "appsNetwork" | "projectNetworkPool" | "hostLevel" | "caddyContainer">;

/** What to do to a container that is on `networks`, to move it from the shared apps network to its project's. */
export function migrationPlan(networks: readonly string[], projectNetwork: string, appsNetwork: string): { connect: boolean; leave: boolean } {
  const onApps = networks.includes(appsNetwork);
  // A container on neither is not one this migration knows how to place: left as it is.
  return { connect: onApps && !networks.includes(projectNetwork), leave: onApps };
}

/**
 * At server start: each app container that is still on the shared apps network is put on its project's network (made if needed, with Caddy and the
 * server on it) and then taken off the shared one, without a restart. Safe to run again. The shared network is left only after Caddy is on the
 * project's, so a request through the proxy never loses its way; a container whose move fails keeps the network it has and a warning says so.
 */
export async function migrateAppContainers(db: Db, config: NetConfig, log: Logger): Promise<void> {
  if (!useProjectNetworks(config.hostLevel)) return;
  const appsNetwork = config.appsNetwork ?? "nomad-apps";
  const containers = (await listContainers()).filter((c) => c.owner && c.networks.includes(appsNetwork));
  if (containers.length === 0) return;
  const projectOf = new Map((await db.select({ id: app.id, projectId: app.projectId }).from(app).where(inArray(app.id, [...new Set(containers.map((c) => c.owner!.appId))]))).map((r) => [r.id, r.projectId]));
  const byProject = new Map<string, typeof containers>();
  for (const c of containers) {
    const projectId = projectOf.get(c.owner!.appId);
    if (projectId) byProject.set(projectId, [...(byProject.get(projectId) ?? []), c]);
  }
  for (const [projectId, mine] of byProject) {
    try {
      const caddy = config.caddyContainer ?? "nomad-caddy";
      const net = await ensureProjectNetwork(projectId, { pool: config.projectNetworkPool ?? DEFAULT_PROJECT_NETWORK_POOL, platform: platformContainers(caddy) });
      if (!net.attached.includes(caddy)) { log.warn({ projectId, caddy }, `The proxy container ${caddy} was not found, so the apps of this project stay on ${appsNetwork}.`); continue; }
      for (const c of mine) {
        try {
          const plan = migrationPlan(c.networks, net.name, appsNetwork);
          if (plan.connect && !(await connectToNetwork(net.name, c.id))) continue;
          if (plan.leave) await disconnectFromNetwork(appsNetwork, c.id);
        } catch (e) {
          log.warn({ projectId, container: c.name, reason: reasonOf(e) }, `Could not move ${c.name} to its project's network; it keeps the network it has.`);
        }
      }
    } catch (e) {
      log.warn({ projectId, reason: reasonOf(e) }, "Could not set up the network of a project; its apps keep the network they have.");
    }
  }
}

/**
 * Every project network has Caddy and the server on it (a Caddy or server container that was replaced, by an upgrade for one, comes back with none of them),
 * and one whose project is gone (a delete that stopped half way) is removed. Cheap enough to run every minute.
 */
export async function reconcileProjectNetworks(db: Db, config: NetConfig, log: Logger): Promise<void> {
  const platform = platformContainers(config.caddyContainer);
  const ready = useProjectNetworks(config.hostLevel);
  const names = await listProjectNetworks();
  if (names.length === 0) return;
  const ids = names.map((n) => n.slice(PROJECT_NETWORK_PREFIX.length));
  const live = new Set((await db.select({ id: project.id }).from(project).where(inArray(project.id, ids))).map((r) => r.id));
  for (const id of ids) {
    try {
      if (!live.has(id)) await removeProjectNetwork(id, platform);
      else if (ready) for (const c of platform) await connectToNetwork(projectNetworkName(id), c);
    } catch (e) {
      log.warn({ network: projectNetworkName(id), reason: reasonOf(e) }, "Could not check a project network; the next check tries again.");
    }
  }
}
