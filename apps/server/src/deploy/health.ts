import { request, type IncomingMessage } from "node:http";
import { request as requestTls } from "node:https";
import { isIP } from "node:net";
import { checkServerIdentity, type TLSSocket } from "node:tls";
import { sleep } from "../sleep.ts";
import type { HealthCheckResult } from "./diagnose.ts";

// Defaults, and why:
//  interval 1 s          a healthy app is noticed within a second; one cheap GET a second is no load.
//  request timeout 3 s   a health path that cannot answer in 3 s is not healthy; it also bounds how long one try can hang.
//  start-up allowance 60 s  covers a slow framework boot or a cold database connection; the diagnosis text assumes about this.
export const HEALTH_INTERVAL_MS = 1000;
export const HEALTH_REQUEST_TIMEOUT_MS = 3000;
export const HEALTH_STARTUP_MS = 60_000;

export interface HealthOptions {
  /** The full URL to request, e.g. `http://172.18.0.5:3000/`. */
  url: string;
  /** Send this Host header (a request through the proxy, which routes on it). */
  host?: string;
  /** With `host`: make the request over HTTPS (the url is `https://...`) with `host` as the server name, and judge the certificate as HealthTls says. */
  tls?: HealthTls;
  /** With `host`: more request headers. */
  headers?: Record<string, string>;
  intervalMs?: number;
  requestTimeoutMs?: number;
  /** How long to keep trying before giving up. */
  startupMs?: number;
  signal?: AbortSignal;
  /** Asked before every try. Return true when the container has exited (or is restarting), so waiting is pointless. */
  hasExited?: () => boolean | Promise<boolean>;
}

export interface HealthOutcome {
  /** Why the check ended. */
  result: "healthy" | "gave_up" | "exited" | "aborted";
  /** What the last try saw, in the shape `diagnose` takes. Null when nothing was tried. */
  saw: HealthCheckResult | null;
  /** Whole seconds from the first try to the end. */
  waitedSeconds: number;
}

/** Any answer in 200 to 399 is healthy. A redirect counts: the app is up and routing. */
export const isHealthyStatus = (status: number): boolean => status >= 200 && status < 400;

/**
 * A request over HTTPS to the proxy's own address, with the app's name as the server name (SNI) and as the Host header. The
 * certificate is judged here, not by Node's default, because the proxy is reached by address and not by name:
 *   always:   the certificate it presents must be for `host` (checkServerIdentity), so a name Caddy has no certificate for yet fails;
 *   trusted:  the chain must also lead to a root this machine trusts (a public authority's). Not asked of the internal
 *             authority or Let's Encrypt's staging one, whose roots only Caddy knows.
 */
export interface HealthTls { trusted: boolean }

// fetch cannot set the Host header, and the proxy routes on it.
function requestWithHost(url: string, host: string, timeoutMs: number, signal: AbortSignal | undefined, tls?: HealthTls, headers: Record<string, string> = {}): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const common = { host: u.hostname, path: `${u.pathname}${u.search}`, headers: { ...headers, host, connection: "close" }, agent: false, signal };
    const answer = (res: IncomingMessage) => {
      res.resume();
      const socket = res.socket as TLSSocket;
      if (tls) {
        const cert = socket.getPeerCertificate();
        const wrongName = !cert || checkServerIdentity(host, cert) !== undefined;
        if (wrongName || (tls.trusted && !socket.authorized)) return reject(Object.assign(new Error(wrongName ? "the certificate is not for this name" : "the certificate chain is not trusted"), { code: "ERR_CERTIFICATE" }));
      }
      resolve({ status: res.statusCode ?? 0 });
    };
    const req = tls
      ? requestTls({ ...common, port: u.port || 443, ...(isIP(host) ? {} : { servername: host }), checkServerIdentity: () => undefined, rejectUnauthorized: false }, answer)
      : request({ ...common, port: u.port || 80 }, answer);
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error("timeout"), { name: "TimeoutError" })));
    req.on("error", reject);
    req.end();
  });
}

async function tryOnce(url: string, timeoutMs: number, signal: AbortSignal | undefined, host?: string, tls?: HealthTls, headers?: Record<string, string>): Promise<HealthCheckResult> {
  try {
    if (host) return await requestWithHost(url, host, timeoutMs, signal, tls, headers);
    const res = await fetch(url, {
      redirect: "manual",
      headers: { connection: "close" },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
    await res.body?.cancel().catch(() => undefined);
    return { status: res.status };
  } catch (e) {
    if (signal?.aborted) return "refused"; // the caller sees `aborted`; this value is not used
    const { name, code } = e as { name?: string; code?: string };
    // No certificate for the name yet (Caddy ends the handshake with an alert), or one that is not acceptable.
    // A handshake that is cut off (Caddy closing it for a name it has no certificate for) shows as a reset, and an alert as EPROTO (Caddy sends "internal error" for a name it has no certificate for).
    if (code && (/^ERR_(SSL|TLS|CERTIFICATE)/.test(code) || (tls && (code === "ECONNRESET" || code === "EPROTO")))) return "no_certificate";
    // A reset or an unreachable address means nothing is listening where we looked; only a silent wait is a timeout.
    return name === "TimeoutError" || name === "AbortError" ? "timeout" : "refused";
  }
}

/**
 * Ask the app's health URL until it answers 2xx or 3xx, the start-up allowance runs out, the container
 * has exited, or the signal aborts. Never throws.
 */
export async function waitUntilHealthy(o: HealthOptions): Promise<HealthOutcome> {
  const interval = o.intervalMs ?? HEALTH_INTERVAL_MS;
  const timeout = o.requestTimeoutMs ?? HEALTH_REQUEST_TIMEOUT_MS;
  const allowance = o.startupMs ?? HEALTH_STARTUP_MS;
  const began = Date.now();
  let saw: HealthCheckResult | null = null;
  const outcome = (result: HealthOutcome["result"]): HealthOutcome => ({ result, saw, waitedSeconds: Math.round((Date.now() - began) / 1000) });

  for (;;) {
    if (o.signal?.aborted) return outcome("aborted");
    if (await o.hasExited?.()) return outcome("exited");
    saw = await tryOnce(o.url, timeout, o.signal, o.host, o.tls, o.headers);
    if (o.signal?.aborted) return outcome("aborted");
    if (typeof saw === "object" && isHealthyStatus(saw.status)) return outcome("healthy");
    if (Date.now() - began + interval > allowance) return outcome("gave_up");
    await sleep(interval, o.signal);
  }
}
