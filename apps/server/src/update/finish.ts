import { upgradeCommand } from "@onenomad/schema/entities/update";
import type { Logger } from "../logger.ts";
import type { Deps } from "../http/deps.ts";
import { hostReady } from "../projects/host-level.ts";
import { finishAsked, readHost, writeFinishRequest, type UpdateRun } from "./host.ts";

// An update from the dashboard is run by the installer already on the host, which does the host's steps its own old way. The installer it
// saved is the new one, so one more run of the same version brings the host to the level this server needs. The server asks for it itself.

export interface HostFacts { hostLevel: number | undefined; version: string; canUpdate: boolean; run: UpdateRun; askedVersion: string | null }
export interface HostFinish {
  /** The host was set up by an older installer than this server needs. */
  behind: boolean;
  /** A run of the updater is, or is about to be, bringing it up. */
  finishing: boolean;
  /** What a person runs when the host is behind and it cannot be finished from here. */
  command: string | null;
  /** The server should write the finishing request now. */
  request: boolean;
}

export function hostFinish(f: HostFacts): HostFinish {
  const behind = !hostReady(f.hostLevel);
  const active = f.run.state === "requested" || f.run.state === "running";
  // One finishing run per version, and none after a failed run of this version: those wait for a person.
  const stuck = !f.canUpdate || (!active && (f.askedVersion === f.version || (f.run.state === "failed" && f.run.version === f.version)));
  const finishing = behind && !stuck;
  return { behind, finishing, command: behind && stuck ? upgradeCommand(f.version) : null, request: finishing && !active };
}

let warned = false; // the tick runs every minute: say it once

/**
 * At start and on every housekeeping tick: asks the updater for one more run of the running version when the host is behind. The tick matters:
 * this server starts while the older installer's run is still going, and the request can only be written once that run has ended.
 */
export function finishHost(deps: Pick<Deps, "config" | "clock">, log: Logger): void {
  const { config } = deps;
  const now = deps.clock();
  const host = readHost(config.dataDir, now);
  const decision = hostFinish({ hostLevel: config.hostLevel, version: config.version, canUpdate: host.canUpdate, run: host.run, askedVersion: finishAsked(config.dataDir) });
  if (decision.command && !warned) { warned = true; log.warn({ command: decision.command }, "The host was set up by an older installer and this server cannot finish that by itself: a person runs the command."); }
  if (!decision.request) return;
  writeFinishRequest(config.dataDir, config.version, now);
  log.warn({ version: config.version }, "The host was set up by an older installer: asked the updater for one more run of this version to finish the update.");
}
