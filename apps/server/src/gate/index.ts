import { createHmac } from "node:crypto";
import type { Db } from "../db/client.ts";
import type { CountryLookup } from "../geo/country.ts";
import type { CaddyOptions } from "../proxy/caddy.ts";
import { createGate, type Gate } from "./gate.ts";
import { registeredChecks } from "./registry.ts";
import { syncEdgeRoutes } from "./sync.ts";
// Each of these registers its check when loaded (task 10.2 and 10.3 fill them in); the order here is the order the checks run in.
import "./firewall.ts";
import "./protection.ts";

/** What Caddy must send with a question for the server to answer it: derived from the encryption key, so it survives restarts and is the same on every start. */
export const deriveGateSecret = (key: Buffer): string => createHmac("sha256", key).update("edge-gate").digest("hex");

let active: { gate: Gate; sync: () => Promise<unknown> } | null = null;

/** Whether the app has an edge policy, as of the last load: its routes in Caddy ask the gate. False before the gate has started. */
export const isGatedApp = (appId: string): boolean => active?.gate.gatedApps().has(appId) ?? false;

/**
 * Tell the gate a policy changed (a protection setting, a firewall rule, a project's apps): it reads every check's policy again and puts the gate in front of exactly
 * the apps that have one. Resolves when the routes are right. 10.2 and 10.3 call this after saving. A no-op before the gate has started (tests).
 */
export async function policyChanged(): Promise<void> {
  if (!active) return;
  await active.gate.load();
  await active.sync();
}

/** The gate for this server: every registered check, and the country lookup. Nothing is loaded until startGate. */
export const createEdgeGate = (o: { db: Db; country: CountryLookup }): Gate => createGate({ db: o.db, checks: registeredChecks(), country: o.country });

/** Loads the gate's policy and makes the routes in Caddy right (once the server is up; a failure leaves it to the next policyChanged). */
export async function startGate(gate: Gate, o: { db: Db; caddy: CaddyOptions }): Promise<void> {
  active = { gate, sync: () => syncEdgeRoutes(o.db, o.caddy, gate.gatedApps()) };
  await policyChanged();
}
