import type { FastifyInstance } from "fastify";
import { firewall } from "../gate/firewall.ts";
import type { Deps } from "../http/deps.ts";
import { PASS_COOKIE, VERIFY_PATH } from "./pow.ts";
import { createRateCounter } from "./rate.ts";

// Where the challenge page sends what it solved (task 10.3). It is on every app's own address under the reserved folder (Caddy sends /_basecamp/* here), is not part of the API
// contract, and answers only for a host that has a firewall. A pass is a cookie on that address alone, signed, good for an hour.

const VERIFY_LIMIT = { requests: 20, windowSeconds: 60 } as const;

export function registerFirewallEndpoint(server: FastifyInstance, deps: Pick<Deps, "clock">): void {
  const tries = createRateCounter({ maxEntries: 10_000 });

  server.post(VERIFY_PATH, async (request, reply) => {
    reply.removeHeader("strict-transport-security"); // an app's address is its owner's to decide
    reply.header("cache-control", "no-store");
    const host = (request.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
    if (!firewall.projectOf(host)) return reply.code(404).send({ error: "not_found" });
    const hit = tries.hit("verify", request.ip, VERIFY_LIMIT, deps.clock().getTime());
    if (!hit.allowed) return reply.code(429).header("retry-after", String(hit.retryAfterSeconds)).send({ error: "rate_limited" });
    const body = (typeof request.body === "object" && request.body !== null ? request.body : {}) as { token?: unknown; counter?: unknown };
    const pass = firewall.redeem(host, body, request.ip); // the address Caddy saw (the server trusts Caddy's forwarded header only): the one the gate will check the pass against
    if (!pass) return reply.code(400).send({ error: "not_solved" });
    reply.setCookie(PASS_COOKIE, pass.value, { path: "/", httpOnly: true, sameSite: "lax", secure: request.protocol === "https", expires: new Date(pass.expiresAt) });
    return reply.code(204).send();
  });
}
