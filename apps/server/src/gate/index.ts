import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Db } from "../db/client.ts";
import { warnLimited, type Logger } from "../logger.ts";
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

interface Active { gate: Gate; sync: () => Promise<unknown>; loaded: boolean; log?: Pick<Logger, "warn">; retryMs: number; timer?: NodeJS.Timeout }
let active: Active | null = null;

/**
 * Whether the gate may answer for the routes that ask it. False between startGate and the first successful read of the policy: the gate does not know yet which addresses have
 * a policy, so it answers none of them with a pass (endpoint.ts sends a 503, Caddy shows it) rather than let a protected or firewalled app through. True when there is no gate to start.
 */
export const gateReady = (): boolean => active?.loaded ?? true;

/**
 * Whether the app has an edge policy, as of the last load: its routes in Caddy ask the gate. False before the gate has started. Between startGate and the first successful read it is
 * true for every app: a route a deploy writes then asks the gate (which holds it with a 503 until the policy is read), and the next sync takes the gate off the apps that have no policy.
 */
export const isGatedApp = (appId: string): boolean => (active ? !active.loaded || active.gate.gatedApps().has(appId) : false);

/**
 * Tell the gate a policy changed (a protection setting, a firewall rule, a project's apps): it reads every check's policy again and puts the gate in front of exactly
 * the apps that have one. Resolves when the routes are right. 10.2 and 10.3 call this after saving. A no-op before the gate has started (tests).
 * When the read or the write to Caddy fails it rejects, and tries again every few seconds until one succeeds (a policy that changed meanwhile is read then): a failure never
 * waits for the next change.
 */
export async function policyChanged(): Promise<void> {
  const a = active;
  if (!a) return;
  try {
    await a.gate.load();
    a.loaded = true;
    await a.sync();
    if (a.timer) { clearTimeout(a.timer); a.timer = undefined; }
  } catch (e) {
    if (active === a && !a.timer) {
      a.timer = setTimeout(() => {
        a.timer = undefined;
        void policyChanged().catch((err: unknown) => warnLimited(a.log, "gate-retry", err, "The edge gate still could not read its policy or set up the routes; it keeps trying.", {}, 60_000));
      }, a.retryMs);
      a.timer.unref();
    }
    throw e;
  }
}

/** The gate for this server: every registered check, and the country lookup. Nothing is loaded until startGate. */
export const createEdgeGate = (o: { db: Db; country: CountryLookup }): Gate => createGate({ db: o.db, checks: registeredChecks(), country: o.country });

/** Loads the gate's policy and makes the routes in Caddy right (once the server is up; a failure is retried every `retryMs`, and is thrown to the caller as well). */
export async function startGate(gate: Gate, o: { db: Db; caddy: CaddyOptions; log?: Pick<Logger, "warn">; retryMs?: number }): Promise<void> {
  stopGate();
  active = { gate, sync: () => syncEdgeRoutes(o.db, o.caddy, gate.gatedApps()), loaded: false, ...(o.log ? { log: o.log } : {}), retryMs: o.retryMs ?? 5000 };
  await policyChanged();
}

/** Forgets the gate and its retry (shutdown, tests). */
export function stopGate(): void {
  if (active?.timer) clearTimeout(active.timer);
  active = null;
}
