import { createHmac, timingSafeEqual } from "node:crypto";
import { domainProblem, wildcardOf } from "@onenomad/schema/entities/domain";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { Db } from "../db/client.ts";
import { domain } from "../db/schema.ts";
import { ASK_PATH } from "../proxy/caddy.ts";
import { DAY_MS, HOUR_MS } from "../usage/maths.ts";

// Caddy's on-demand TLS asks the server, before it requests a certificate for a name it has none for, whether to (the `permission` of its `http` module: a GET with `?domain=`).
// Yes only for a name one label below a verified wildcard domain, and only so many times per wildcard, so a flood of random names under it cannot use up the certificate
// authority's limits (Let's Encrypt: 50 certificates a week for one registered domain). Anything else is refused, so Caddy never asks an authority about a name that is not ours.

/** How many yes answers one wildcard gets in a window; past any of them the answer is no until the oldest falls out of it. */
export interface AskWindow { max: number; ms: number }
export const askWindows: readonly AskWindow[] = [{ max: 10, ms: HOUR_MS }, { max: 40, ms: 7 * DAY_MS }];

export type Asked = { ok: true } | { ok: false; reason: "outside" | "limit" };

/** The decision, with its counts in memory (a restart starts them again: a restart is not a way past the limit that matters, since Caddy asks only for names it has no certificate for). */
export function createAsk(o: { db: Db; clock: () => Date; windows?: readonly AskWindow[] }): (name: string) => Promise<Asked> {
  const windows = o.windows ?? askWindows;
  const longest = Math.max(...windows.map((w) => w.ms));
  const granted = new Map<string, number[]>();
  return async (name) => {
    const wildcard = wildcardOf(name);
    if (!wildcard || domainProblem(name)) return { ok: false, reason: "outside" };
    const [row] = await o.db.select({ id: domain.id }).from(domain).where(and(eq(domain.hostname, wildcard), eq(domain.status, "verified")));
    if (!row) return { ok: false, reason: "outside" };
    const now = o.clock().getTime();
    const times = (granted.get(wildcard) ?? []).filter((t) => now - t < longest);
    if (windows.some((w) => times.filter((t) => now - t < w.ms).length >= w.max)) {
      granted.set(wildcard, times);
      return { ok: false, reason: "limit" };
    }
    granted.set(wildcard, [...times, now]);
    return { ok: true };
  };
}

/** What Caddy's question carries as proof it comes from the server's own Caddy: it is in the endpoint's address, which only Caddy's configuration holds. */
export const deriveAskSecret = (key: Buffer): string => createHmac("sha256", key).update("domain-ask").digest("hex");

const same = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** The answer is 200 for yes and 403 for no (Caddy reads any 2xx as yes). Without the secret there is no such path: it is reachable through an app's address like the rest of the reserved folder. */
export function registerAskEndpoint(server: FastifyInstance, deps: { key: Buffer; db: Db; clock: () => Date; ask?: (name: string) => Promise<Asked> }): void {
  const secret = deriveAskSecret(deps.key);
  const ask = deps.ask ?? createAsk(deps);
  server.get(ASK_PATH, async (request, reply) => {
    const q = request.query as { key?: unknown; domain?: unknown };
    if (typeof q.key !== "string" || !same(q.key, secret)) return reply.callNotFound();
    reply.removeHeader("strict-transport-security").header("cache-control", "no-store");
    const answer = typeof q.domain === "string" ? await ask(q.domain.toLowerCase()) : ({ ok: false, reason: "outside" } as const);
    return reply.code(answer.ok ? 200 : 403).send(answer.ok ? "yes" : answer.reason);
  });
}
