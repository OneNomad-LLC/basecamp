import { createHmac, randomBytes } from "node:crypto";
import type { DbOrTx } from "../db/client.ts";
import type { GateCheck, GateInput, GateResult } from "../gate/types.ts";
import { PASS } from "../gate/types.ts";
import { byHost } from "../domains/wildcard.ts";
import { firewallCounts, type Counts } from "./counts.ts";
import { decide, rateKey, type Verdict } from "./engine.ts";
import { challengePage, checkPass, issueChallenge, issuePass, PASS_COOKIE, verifySolution } from "./pow.ts";
import { createRateCounter, type RateCounter } from "./rate.ts";
import { emptyState, loadFirewallState, type FirewallState } from "./store.ts";

// The firewall as an edge gate check (task 10.3; registered by gate/firewall.ts). Its policy is read into memory by `load` and every later call is a lookup and a few
// comparisons. It never throws: a request it cannot decide passes.

const page = (status: number, title: string, text: string, headers: Record<string, string> = {}): GateResult => ({
  pass: false, status, headers: { "content-type": "text/html; charset=utf-8", ...headers },
  body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title><style>body{font:16px/1.5 system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#fafafa;color:#222}main{padding:2rem;text-align:center}p{color:#555}</style></head><body><main><h1>${title}</h1><p>${text}</p></main></body></html>`,
});

/** What passes and challenge tokens are signed with: derived from the install key, so they survive a restart. */
export const deriveFirewallSecret = (key: Buffer): string => createHmac("sha256", key).update("firewall").digest("hex");

export interface FirewallCheck extends GateCheck {
  /** The project whose firewall covers this host, or null. */
  projectOf(host: string): string | null;
  /** Checks a solved challenge for this host and, if it holds, the pass cookie to set (good for the visitor's address, or its /64 for IPv6); null otherwise. */
  redeem(host: string, solution: { token?: unknown; counter?: unknown }, clientIp: string):{ value: string; expiresAt: number } | null;
  /** Sets the key passes and challenge tokens are signed with (main.ts: derived from the install key). */
  setSecret(secret: string): void;
}

export function createFirewallCheck(o: { now?: () => number; counts?: Counts; counter?: RateCounter } = {}): FirewallCheck {
  const now = o.now ?? (() => Date.now());
  const counts = o.counts ?? firewallCounts;
  const counter = o.counter ?? createRateCounter();
  // A server that was not told its key (tests, a tool) signs with a key of its own: passes then last until it restarts.
  let secret = randomBytes(32).toString("hex");
  let state: FirewallState = emptyState;

  const answer = (v: Verdict, input: GateInput): GateResult => {
    switch (v.kind) {
      case "deny": return page(403, "Blocked", "The site&rsquo;s firewall has blocked this request.");
      case "rate_limit": return page(429, "Too many requests", `Wait ${v.retryAfterSeconds} second${v.retryAfterSeconds === 1 ? "" : "s"} and try again.`, { "retry-after": String(v.retryAfterSeconds) });
      case "challenge": return { pass: false, status: 403, headers: { "content-type": "text/html; charset=utf-8", "x-robots-tag": "noindex" }, body: challengePage(issueChallenge(secret, input.host, now())) };
      default: return PASS;
    }
  };

  return {
    name: "firewall",
    async load(db: DbOrTx) {
      state = await loadFirewallState(db);
      // A rule that was changed or deleted counts from nothing; one that was not keeps its counts.
      counter.retain(new Set([...state.policies.values()].flatMap((p) => p.rules.map(rateKey))));
      return state.appIds;
    },
    applies: (host) => byHost(state.hosts, host) !== undefined,
    check(input) {
      const projectId = byHost(state.hosts, input.host);
      const policy = projectId === undefined ? undefined : state.policies.get(projectId);
      if (!policy) return PASS;
      const at = now();
      const verdict = decide(policy, input, checkPass(secret, policy.projectId, input.cookies[PASS_COOKIE], at, input.clientIp), counter, at);
      if (verdict.kind === "pass") return PASS;
      counts.add(policy.projectId, verdict.by, verdict.kind, at);
      return verdict.kind === "allow" ? PASS : answer(verdict, input);
    },
    projectOf: (host) => byHost(state.hosts, host) ?? null,
    redeem(host, solution, clientIp) {
      const projectId = byHost(state.hosts, host);
      const at = now();
      return projectId !== undefined && verifySolution(secret, solution, host, at) ? issuePass(secret, projectId, at, clientIp) : null;
    },
    setSecret: (s) => { secret = s; },
  };
}
