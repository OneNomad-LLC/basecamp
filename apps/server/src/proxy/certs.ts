import { isIP } from "node:net";
import { isWildcard } from "@onenomad/schema/entities/domain";
import { checkServerIdentity, connect } from "node:tls";
import type { Logger } from "../logger.ts";
import { sleep } from "../sleep.ts";
import { getS3Hostname, listDomainRoutes, listRoutes, setIpRedirect, type CaddyOptions } from "./caddy.ts";

// IP mode with HTTPS: an app's name gets its certificate some seconds after its route (or not at all for a while: sslip.io shares one
// Let's Encrypt limit among all its users), and plain http keeps answering meanwhile. So the address the platform reports is https
// only while Caddy really holds a certificate for the name, which this module finds out by asking Caddy as a visitor would. Kept in
// memory and rebuilt by the sweep below within seconds of a start; a name not in the set is reported as http, which always works.
const ready = new Set<string>();
export const httpsReady = (hostname: string): boolean => ready.has(hostname);
/** For tests. */
export const setHttpsReady = (hostname: string, on = true): void => void (on ? ready.add(hostname) : ready.delete(hostname));

/**
 * One TLS handshake with Caddy's HTTPS listener, the way a visitor makes it: the name as the server name (an address is sent none).
 * True when the certificate Caddy presents is for `host` and, with `trusted`, a root this machine trusts vouches for it.
 */
export function hasCertificate(httpsUrl: string, host: string, trusted: boolean, timeoutMs = 3000): Promise<boolean> {
  const u = new URL(httpsUrl);
  return new Promise((resolve) => {
    const socket = connect({
      host: u.hostname, port: Number(u.port || 443), ...(isIP(host) ? {} : { servername: host }), rejectUnauthorized: false, timeout: timeoutMs,
      checkServerIdentity: () => undefined, // judged below against the name asked for, not against Caddy's own address
    }, () => {
      const cert = socket.getPeerCertificate();
      resolve(Object.keys(cert).length > 0 && checkServerIdentity(host, cert) === undefined && (!trusted || socket.authorized));
      socket.destroy();
    });
    socket.once("error", () => resolve(false)); // no certificate for the name: Caddy ends the handshake with an alert
    socket.once("timeout", () => { socket.destroy(); resolve(false); });
  });
}

/** Keeps asking every 2 seconds until `host` has a certificate or `waitMs` is up. */
export async function waitForCertificate(o: { httpsUrl: string; host: string; trusted: boolean; waitMs: number; signal?: AbortSignal }): Promise<boolean> {
  const until = Date.now() + o.waitMs;
  for (;;) {
    if (await hasCertificate(o.httpsUrl, o.host, o.trusted)) {
      ready.add(o.host);
      return true;
    }
    if (o.signal?.aborted || Date.now() + 2000 > until) return false;
    await sleep(2000, o.signal);
  }
}

export interface SweepOptions { caddy: CaddyOptions; httpsUrl: string; ip: string; trusted: boolean }

/**
 * Asks Caddy about the server's own address, every app's name, every custom domain's and the storage name: which have a certificate now. The address
 * redirects plain http to https exactly while it has one, so a lapsed certificate never locks the dashboard out.
 */
export async function sweepCertificates(o: SweepOptions): Promise<void> {
  const s3 = await getS3Hostname(o.caddy); // the object storage's name (task 6.5) gets its certificate like an app's
  // A wildcard has no certificate of its own: each name under it gets one on its first visit.
  const names = [...[...await listRoutes(o.caddy), ...await listDomainRoutes(o.caddy)].map((r) => r.hostname).filter((h) => !isWildcard(h)), ...(s3 ? [s3] : [])];
  const found = await Promise.all([o.ip, ...names].map(async (h) => ((await hasCertificate(o.httpsUrl, h, o.trusted)) ? h : null)));
  ready.clear();
  for (const h of found) if (h) ready.add(h);
  await setIpRedirect(o.ip, ready.has(o.ip), o.caddy);
}

const SWEEP_MS = 30_000;

/** Sweeps now and then every 30 seconds. Never throws; returns what stops it. */
export function startCertificateSweep(o: SweepOptions, log: () => Logger | undefined): () => void {
  const once = () => sweepCertificates(o).catch((e: unknown) => log()?.warn({ reason: e instanceof Error ? e.message : String(e) }, "Could not check which names have certificates."));
  void once();
  const timer = setInterval(() => void once(), SWEEP_MS);
  timer.unref();
  return () => clearInterval(timer);
}
