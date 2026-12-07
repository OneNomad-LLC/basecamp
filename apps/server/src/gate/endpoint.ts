import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { GATE_HEADERS, GATE_PATH } from "../proxy/caddy.ts";
import type { Gate } from "./gate.ts";
import { deriveGateSecret, gateReady, isOpenProbe, PROBE_HEADER } from "./index.ts";
import { normalisePath } from "./path.ts";

// What Caddy asks before serving a request to an app with a policy (see `gateHandler` in proxy/caddy.ts). It answers 204 for a pass; for anything else the status, headers and
// body are the visitor's answer, which Caddy sends as they are. It is not part of the API contract: it belongs to the reserved folder of the app's address. Because
// that folder is reachable by anyone on an app's address, the question is only answered with the secret Caddy sets (derived from the encryption key): without it
// a visitor could ask in somebody else's name, and spend another address's rate limit.

const one = (v: string | string[] | undefined): string => (Array.isArray(v) ? v[0] : v) ?? "";
const same = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function registerGateEndpoint(server: FastifyInstance, deps: { key: Buffer; gate?: Gate }): void {
  const secret = deriveGateSecret(deps.key);

  server.get(GATE_PATH, async (request, reply) => {
    const h = request.headers;
    if (!deps.gate || !same(one(h[GATE_HEADERS.secret]), secret)) return reply.callNotFound();
    reply.removeHeader("strict-transport-security"); // that is the dashboard's to say; an app's address is its owner's
    const clientIp = one(h[GATE_HEADERS.clientIp]);
    const host = one(h[GATE_HEADERS.host]).toLowerCase();
    const url = one(h[GATE_HEADERS.uri]);
    // Caddy always sets these. Without them the question is not one, and the answer must not be a pass.
    if (!clientIp || !host || !url) return reply.code(400).send({ error: "bad_gate_request" });
    if (isOpenProbe(host, one(h[PROBE_HEADER]))) return reply.code(204).send();
    // The policy has not been read yet (the first read failed and is being retried): no address can be told to pass.
    if (!gateReady()) return reply.header("cache-control", "no-store").header("retry-after", "5").code(503).send("The site is starting. Try again in a moment.");

    const result = await deps.gate.decide({
      clientIp, host, url, path: normalisePath(url.split("?")[0]!), method: one(h[GATE_HEADERS.method]) || "GET", scheme: one(h[GATE_HEADERS.scheme]) || "http", userAgent: one(h["user-agent"]),
      cookies: Object.fromEntries(Object.entries(request.cookies).flatMap(([k, v]) => (v === undefined ? [] : [[k, v]]))),
    });
    if (result.pass) return reply.code(204).send();
    // A 2xx here would be read by Caddy as a pass: a check that gets this wrong must not open the app.
    if (result.status < 300) throw new Error(`The gate answered ${result.status} for something that is not a pass.`);
    reply.header("cache-control", "no-store").code(result.status);
    for (const [name, value] of Object.entries(result.headers ?? {})) reply.header(name, value);
    return reply.send(result.body ?? "");
  });
}
