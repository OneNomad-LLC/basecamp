import tls from "node:tls";
import type { DrainLine } from "@onenomad/schema/entities/drain";
import { PRIVATE_TARGET_MESSAGE, postJson, resolveTarget, type Lookup } from "../notify/target.ts";
import { buildRequest, syslogFrames, type Destination } from "./format.ts";

// Delivery of one batch. Never throws and never says where it was sending or with which key: an error is words a person can act on.

export interface SendOptions {
  /** The owner's switch for private network targets (notification settings). */
  allowPrivate: boolean;
  /** Tests only: how a name is resolved. */
  lookup?: Lookup;
  /** Tests only: a certificate authority to trust besides the system's. */
  ca?: string;
  timeoutMs?: number;
}

/** `retry: false` means sending the same batch again cannot work (the receiver refused its content), so it is dropped, not kept. */
export type SendResult = { ok: true } | { ok: false; error: string; retry: boolean };

export const SEND_TIMEOUT_MS = 10_000;

const why = (e: unknown): string => {
  const x = e as { name?: string; code?: string; cause?: { code?: string } };
  if (x?.name === "TimeoutError") return "The receiver did not answer in time.";
  const code = x?.code ?? x?.cause?.code;
  return code ? `Could not reach the receiver (${code}).` : "Could not reach the receiver.";
};

/** A 4xx says the batch itself is wrong, except the ones that say "not now" or "not you": a wrong key is fixed in settings and the lines kept meanwhile. */
const retryableStatus = (s: number): boolean => s < 400 || s >= 500 || [401, 403, 408, 425, 429].includes(s);

async function target(host: string, port: number | null, o: SendOptions) {
  return resolveTarget(`https://${host.includes(":") ? `[${host}]` : host}${port ? `:${port}` : ""}/`, o.allowPrivate, o.lookup);
}

const refused = (r: Exclude<Awaited<ReturnType<typeof resolveTarget>>, { ok: true }>): SendResult =>
  ({ ok: false, retry: true, error: r.refused === "private" ? `${PRIVATE_TARGET_MESSAGE} Nothing was sent.` : "The receiver's name could not be resolved." });

async function sendHttp(d: Exclude<Destination, { kind: "syslog" }>, lines: DrainLine[], secret: string | null, o: SendOptions): Promise<SendResult> {
  const req = buildRequest(d, lines, secret);
  const t = await resolveTarget(req.url, o.allowPrivate, o.lookup);
  if (!t.ok) return refused(t);
  const headers = { ...Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), v])), "user-agent": "NomadBasecamp-LogDrain" };
  const status = await postJson(req.url, req.body, t, o.timeoutMs ?? SEND_TIMEOUT_MS, { headers, ...(o.ca ? { ca: o.ca } : {}) });
  return status >= 200 && status < 300 ? { ok: true } : { ok: false, error: `The receiver answered ${status}.`, retry: retryableStatus(status) };
}

/** Syslog over TLS (RFC 5425): the certificate must be vouched for by the system's authorities and match the host. One connection per batch. */
async function sendSyslog(d: Extract<Destination, { kind: "syslog" }>, lines: DrainLine[], o: SendOptions): Promise<SendResult> {
  const t = await target(d.host, d.port, o);
  if (!t.ok) return refused(t);
  const frames = syslogFrames(lines);
  return new Promise<SendResult>((resolve) => {
    let done = false;
    let connected = false; // the handshake finished: a connection that closes before that read nothing
    const finish = (r: SendResult) => { if (!done) { done = true; socket.destroy(); resolve(r); } };
    // Connects to the address that was checked and verifies the certificate against the name, as a request to the name would.
    const socket = tls.connect({ host: t.address, port: d.port, servername: /^[\d.]+$|:/.test(d.host) ? undefined : d.host, ...(o.ca ? { ca: o.ca } : {}) });
    socket.setTimeout(o.timeoutMs ?? SEND_TIMEOUT_MS, () => finish({ ok: false, error: "The receiver did not answer in time.", retry: true }));
    socket.on("error", (e) => finish({ ok: false, error: why(e), retry: true }));
    // `end` flushes the frames and half-closes. Syslog has no answer: the server closing its side says it read them, and a server that keeps the connection open gets one second.
    socket.on("secureConnect", () => { connected = true; socket.end(frames, () => { setTimeout(() => finish({ ok: true }), 1000).unref(); }); });
    socket.on("close", () => finish(connected ? { ok: true } : { ok: false, error: "The receiver closed the connection before it was set up.", retry: true }));
    socket.resume();
  });
}

export async function sendBatch(d: Destination, lines: DrainLine[], secret: string | null, o: SendOptions): Promise<SendResult> {
  try {
    return d.kind === "syslog" ? await sendSyslog(d, lines, o) : await sendHttp(d, lines, secret, o);
  } catch (e) {
    return { ok: false, error: why(e), retry: true };
  }
}
