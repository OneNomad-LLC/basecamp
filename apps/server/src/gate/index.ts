import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Db } from "../db/client.ts";
import type { CountryLookup } from "../geo/country.ts";
import { PROBE_HEADER, type CaddyOptions } from "../proxy/caddy.ts";
import { createGate, type Gate } from "./gate.ts";
import { registeredChecks } from "./registry.ts";
import { syncEdgeRoutes } from "./sync.ts";
// Each of these registers its check when loaded (task 10.2 and 10.3 fill them in); the order here is the order the checks run in.
import "./firewall.ts";
import "./protection.ts";

/** What Caddy must send with a question for the server to answer it: derived from the encryption key, so it survives restarts and is the same on every start. */
export const deriveGateSecret = (key: Buffer): string => createHmac("sha256", key).update("edge-gate").digest("hex");

/**
 * The deploy's own request through the proxy (deploy.job.ts) proves the new route reaches the new version; the app's policy (a deny rule, challenge mode, a password)
 * must not answer it instead. The switch opens a token for its host, sends it in this header, and closes it when the probe is over; the gate passes a request that
 * carries the open token. It lives in memory, one per host, so it is good only for the seconds of one switch. One token per host is enough because the switch holds the
 * environment's lock, and a host belongs to one environment: two probes for one host never overlap. Caddy takes the header off before the request reaches the app.
 */
export { PROBE_HEADER };
const probes = new Map<string, string>();
export function openProbe(host: string): { token: string; close: () => void } {
  const key = host.toLowerCase();
  const token = randomBytes(24).toString("base64url");
  probes.set(key, token);
  return { token, close: () => { if (probes.get(key) === token) probes.delete(key); } };
}
export const isOpenProbe = (host: string, token: string): boolean => {
  const want = probes.get(host.toLowerCase());
  return !!want && want.length === token.length && timingSafeEqual(Buffer.from(want), Buffer.from(token));
};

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
