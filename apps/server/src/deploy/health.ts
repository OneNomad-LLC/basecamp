import { request } from "node:http";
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

// fetch cannot set the Host header, and the proxy routes on it.
function requestWithHost(url: string, host: string, timeoutMs: number, signal: AbortSignal | undefined): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = request({ host: u.hostname, port: u.port || 80, path: `${u.pathname}${u.search}`, headers: { host, connection: "close" }, agent: false, signal }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0 });
    });
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error("timeout"), { name: "TimeoutError" })));
    req.on("error", reject);
    req.end();
  });
}

async function tryOnce(url: string, timeoutMs: number, signal: AbortSignal | undefined, host?: string): Promise<HealthCheckResult> {
  try {
    if (host) return await requestWithHost(url, host, timeoutMs, signal);
    const res = await fetch(url, {
      redirect: "manual",
      headers: { connection: "close" },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
    await res.body?.cancel().catch(() => undefined);
    return { status: res.status };
  } catch (e) {
    if (signal?.aborted) return "refused"; // the caller sees `aborted`; this value is not used
    const name = (e as { name?: string }).name;
    // A reset or an unreachable address means nothing is listening where we looked; only a silent wait is a timeout.
    return name === "TimeoutError" || name === "AbortError" ? "timeout" : "refused";
  }
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); }
    signal?.addEventListener("abort", done, { once: true });
  });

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
    saw = await tryOnce(o.url, timeout, o.signal, o.host);
    if (o.signal?.aborted) return outcome("aborted");
    if (typeof saw === "object" && isHealthyStatus(saw.status)) return outcome("healthy");
    if (Date.now() - began + interval > allowance) return outcome("gave_up");
    await sleep(interval, o.signal);
  }
}
