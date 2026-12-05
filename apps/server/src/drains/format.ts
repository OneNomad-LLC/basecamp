import { createHmac } from "node:crypto";
import type { z } from "zod";
import type { DrainLine, drainDestinationInputSchema } from "@onenomad/schema/entities/drain";

// What a batch of lines looks like on the wire, for each kind of destination. Pure functions: nothing here reads the clock, the network or the database.

export type Destination = z.output<typeof drainDestinationInputSchema>;
type HttpDestination = Exclude<Destination, { kind: "syslog" }>;

/** One HTTP delivery. */
export interface HttpRequest { url: string; headers: Record<string, string>; body: string }

export const SIGNATURE_HEADER = "X-Basecamp-Signature";

/** `sha256=<hex>`: the HMAC-SHA256 of the exact body bytes with the drain's secret. */
export const sign = (body: string, secret: string): string => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

/** The one-line text of a line: its message, or `GET /path 200` for a request. */
export const messageOf = (l: DrainLine): string => (l.source === "request" ? `${l.method ?? "-"} ${l.path ?? "/"} ${l.status ?? 0}` : l.message ?? "");

const ndjson = (rows: unknown[]): string => `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`;

/** The line's own fields: no `undefined`s, so the JSON is the same whichever way it was built. */
const fieldsOf = (l: DrainLine): Record<string, unknown> => Object.fromEntries(Object.entries(l).filter(([, v]) => v !== undefined));

/**
 * Datadog's log intake: POST https://http-intake.logs.<site>/api/v2/logs with the key in `DD-API-KEY`, a JSON array of at most 1000 entries and 5 MB.
 * https://docs.datadoghq.com/api/latest/logs/#send-logs (the sites: https://docs.datadoghq.com/getting_started/site/).
 * The reserved attributes are `ddsource`, `ddtags`, `hostname`, `service`, `message` and `status`; a request's `http.*` and `duration` (nanoseconds) are the
 * standard attributes https://docs.datadoghq.com/standard-attributes/. UNVERIFIED: not run against a live Datadog account; `date` as the timestamp key is
 * from the log-attributes page and is not checked either.
 */
function datadog(d: Extract<Destination, { kind: "datadog" }>, lines: DrainLine[]): HttpRequest {
  const body = JSON.stringify(lines.map((l) => ({
    ddsource: "basecamp",
    ddtags: `project:${l.project},app:${l.app},env:${l.environment},source:${l.source}`,
    service: l.app,
    hostname: "basecamp",
    date: l.timestamp,
    status: l.stream === "stderr" || (l.status ?? 0) >= 500 ? "error" : (l.status ?? 0) >= 400 ? "warn" : "info",
    message: messageOf(l),
    basecamp: { project: l.project, app: l.app, environment: l.environment, deploymentId: l.deploymentId, source: l.source, stream: l.stream },
    ...(l.source === "request" ? { http: { status_code: l.status, method: l.method, url: l.path, host: l.host }, duration: Math.round((l.durationMs ?? 0) * 1e6), bytes: l.bytes } : {}),
  })));
  return { url: `https://http-intake.logs.${d.site}/api/v2/logs`, headers: { "content-type": "application/json", "DD-API-KEY": d.apiKey }, body };
}

/**
 * Axiom's ingest API: POST https://<host>/v1/datasets/<dataset>/ingest with `Authorization: Bearer <token>`, NDJSON (or a JSON array); the time of an
 * event is `_time`. https://axiom.co/docs/send-data/ingest . UNVERIFIED: not run against a live account; the regional hosts (an EU dataset is not
 * under api.axiom.co) are the person's to type in `host`.
 */
function axiom(d: Extract<Destination, { kind: "axiom" }>, lines: DrainLine[]): HttpRequest {
  const body = ndjson(lines.map((l) => ({ _time: l.timestamp, ...fieldsOf(l), message: messageOf(l) })));
  return { url: `https://${d.host ?? "api.axiom.co"}/v1/datasets/${encodeURIComponent(d.dataset)}/ingest`, headers: { "content-type": "application/x-ndjson", authorization: `Bearer ${d.token}` }, body };
}

/**
 * Better Stack Logs: POST https://<ingesting host>/ with `Authorization: Bearer <source token>`; a JSON body with `dt` (the time, UTC) and `message`.
 * https://betterstack.com/docs/logs/ingesting-data/http/logs/ . UNVERIFIED: not run against a live source; that the endpoint takes a JSON array of events (it
 * is documented for one event and for NDJSON) is from memory of the page.
 */
function betterstack(d: Extract<Destination, { kind: "betterstack" }>, lines: DrainLine[]): HttpRequest {
  const body = JSON.stringify(lines.map((l) => ({ dt: l.timestamp, ...fieldsOf(l), message: messageOf(l) })));
  return { url: `https://${d.host}/`, headers: { "content-type": "application/json", authorization: `Bearer ${d.token}` }, body };
}

/** An HTTPS drain: NDJSON (one line per log line) or one JSON array, signed with the drain's secret. Custom headers go first, so they cannot replace the signature. */
function https(d: Extract<Destination, { kind: "https" }>, lines: DrainLine[], secret: string | null): HttpRequest {
  const rows = lines.map(fieldsOf);
  const body = d.format === "json" ? JSON.stringify(rows) : ndjson(rows);
  const headers: Record<string, string> = { "content-type": d.format === "json" ? "application/json" : "application/x-ndjson", ...d.headers };
  if (secret) headers[SIGNATURE_HEADER] = sign(body, secret);
  return { url: d.url, headers, body };
}

export function buildRequest(d: HttpDestination, lines: DrainLine[], secret: string | null): HttpRequest {
  switch (d.kind) {
    case "https": return https(d, lines, secret);
    case "datadog": return datadog(d, lines);
    case "axiom": return axiom(d, lines);
    case "betterstack": return betterstack(d, lines);
  }
}

// ---- syslog: RFC 5424 messages, framed as RFC 5425 asks for TLS (octet counting: `<length> <message>`)

const FACILITY_USER = 1;
/** RFC 5424's severities: 3 error, 4 warning, 5 notice, 6 informational. */
const severityOf = (l: DrainLine): number => (l.source === "request" ? ((l.status ?? 0) >= 500 ? 3 : (l.status ?? 0) >= 400 ? 4 : 6) : l.stream === "stderr" ? 3 : l.stream === "system" ? 5 : 6);
/** RFC 5424 PRINTUSASCII fields: no spaces or control characters, at most `max` long, and `-` when nothing is left. */
const token = (s: string, max: number): string => s.replace(/[^\x21-\x7e]/g, "_").slice(0, max) || "-";
/** An SD-PARAM value: `"`, `\` and `]` are escaped (RFC 5424 section 6.3.3). */
const param = (s: string): string => s.replace(/["\\\]]/g, (c) => `\\${c}`);
/** Example enterprise number from RFC 5612 for the documentation: this feature has no number of its own, so receivers see `basecamp@32473`. */
const SD_ID = "basecamp@32473";

export function syslogMessage(l: DrainLine): string {
  const pri = FACILITY_USER * 8 + severityOf(l);
  const sd = `[${SD_ID} project="${param(l.project)}" app="${param(l.app)}" environment="${l.environment}" deployment="${l.deploymentId}"]`;
  return `<${pri}>1 ${l.timestamp} basecamp ${token(l.app, 48)} - ${l.source} ${sd} ${messageOf(l).replace(/[\r\n]+/g, " ")}`;
}

/** The bytes sent over one TLS connection: each message with its length in front. */
export function syslogFrames(lines: DrainLine[]): string {
  return lines.map((l) => { const m = syslogMessage(l); return `${Buffer.byteLength(m)} ${m}`; }).join("");
}
