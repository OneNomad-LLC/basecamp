import { createHmac, timingSafeEqual } from "node:crypto";
import { domainProblem, wildcardOf } from "@onenomad/schema/entities/domain";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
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

/**
 * The decision, with its counts in memory (a restart starts them again: a restart is not a way past the limit that matters, since Caddy asks only for names it has no certificate for).
 * shortcut: no limit per source address. Caddy's question carries only the name (no client address, no headers), so there is nothing to count by; add one if Caddy ever sends it.
 */
export function createAsk(o: { db: Db; clock: () => Date; windows?: readonly AskWindow[] }): (name: string) => Promise<Asked> {
  const windows = o.windows ?? askWindows;
  const longest = Math.max(...windows.map((w) => w.ms));
  const granted = new Map<string, { name: string; at: number }[]>();
  return async (name) => {
    const wildcard = wildcardOf(name);
    if (!wildcard || domainProblem(name)) return { ok: false, reason: "outside" };
    const [row] = await o.db.select({ id: domain.id }).from(domain).where(and(eq(domain.hostname, wildcard), eq(domain.status, "verified")));
    if (!row) return { ok: false, reason: "outside" };
    const now = o.clock().getTime();
    const grants = (granted.get(wildcard) ?? []).filter((g) => now - g.at < longest);
    granted.set(wildcard, grants);
    if (grants.some((g) => g.name === name)) return { ok: true }; // asked again for a name already allowed (a certificate that has not landed yet): it is one new name, not two
    if (windows.some((w) => grants.filter((g) => now - g.at < w.ms).length >= w.max)) return { ok: false, reason: "limit" };
    granted.set(wildcard, [...grants, { name, at: now }]);
    return { ok: true };
  };
}

/** What Caddy's question carries as proof it comes from the server's own Caddy: it is in the endpoint's address, which only Caddy's configuration holds. */
export const deriveAskSecret = (key: Buffer): string => createHmac("sha256", key).update("domain-ask").digest("hex");

const same = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

const askQuery = z.object({ key: z.string(), domain: z.string().optional().catch(undefined) });

/** The answer is 200 for yes and 403 for no (Caddy reads any 2xx as yes). Without the secret there is no such path: it is reachable through an app's address like the rest of the reserved folder. */
export function registerAskEndpoint(server: FastifyInstance, deps: { key: Buffer; db: Db; clock: () => Date; ask?: (name: string) => Promise<Asked> }): void {
  const secret = deriveAskSecret(deps.key);
  const ask = deps.ask ?? createAsk(deps);
  server.get(ASK_PATH, async (request, reply) => {
    // A bad key is a 404, as if the path did not exist (nobody but our Caddy may learn it does); a good key with a bad domain is a 403, the answer Caddy reads as no. serverLoggerOptions keeps the query (the key) out of the request log.
    const q = askQuery.safeParse(request.query);
    if (!q.success || !same(q.data.key, secret)) return reply.callNotFound();
    reply.removeHeader("strict-transport-security").header("cache-control", "no-store");
    const answer = q.data.domain !== undefined ? await ask(q.data.domain.toLowerCase()) : ({ ok: false, reason: "outside" } as const);
    return reply.code(answer.ok ? 200 : 403).send(answer.ok ? "yes" : answer.reason);
  });
}
