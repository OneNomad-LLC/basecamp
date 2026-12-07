import { FIREWALL_ATTACK_MODE, FIREWALL_BLOCK_LIST, type FirewallRule } from "@onenomad/schema/entities/firewall";
import { compileBlocks, compileRule, type CompiledRule, type Facts } from "./match.ts";
import type { RateCounter } from "./rate.ts";

// What the firewall says about one request (task 10.3). The order is the one on the project's Firewall page: the block list, then the rules from the first, then attack
// challenge mode. A pure function of the policy, the request, whether the visitor holds a valid pass, and the rate counter: nothing here reads the clock, a database or a request.

export interface ProjectPolicy {
  projectId: string;
  blocked: (ip: string) => boolean;
  rules: readonly CompiledRule[];
  attackChallenge: boolean;
}

export type Verdict =
  | { kind: "pass" }
  | { kind: "allow"; by: string }
  | { kind: "deny"; by: string }
  | { kind: "challenge"; by: string }
  | { kind: "rate_limit"; by: string; retryAfterSeconds: number };

/** What the policy is for a project: the rules that are on, compiled. A rule that is off is not here at all. */
export function compilePolicy(p: { projectId: string; rules: readonly Pick<FirewallRule, "id" | "name" | "enabled" | "action" | "conditions" | "rateLimit">[]; blocked: readonly string[]; attackChallenge: boolean }): ProjectPolicy {
  return { projectId: p.projectId, blocked: compileBlocks(p.blocked), rules: p.rules.filter((r) => r.enabled).map(compileRule), attackChallenge: p.attackChallenge };
}

/** The counter's key for a rule: a rule whose limit changed counts from nothing. */
export const rateKey = (r: CompiledRule): string => `${r.id}:${r.rateLimit?.requests}:${r.rateLimit?.windowSeconds}`;

export function decide(policy: ProjectPolicy, f: Facts, hasPass: boolean, counter: RateCounter, now: number): Verdict {
  if (policy.blocked(f.clientIp)) return { kind: "deny", by: FIREWALL_BLOCK_LIST };
  for (const rule of policy.rules) {
    if (!rule.matches(f)) continue;
    switch (rule.action) {
      case "deny": return { kind: "deny", by: rule.id };
      case "allow": return { kind: "allow", by: rule.id };
      case "challenge":
        if (!hasPass) return { kind: "challenge", by: rule.id };
        break;
      case "rate_limit": {
        if (!rule.rateLimit) break;
        const hit = counter.hit(rateKey(rule), f.clientIp, rule.rateLimit, now);
        if (!hit.allowed) return { kind: "rate_limit", by: rule.id, retryAfterSeconds: hit.retryAfterSeconds };
        break;
      }
      default: break; // an action a newer server wrote: this one does not know it, so it does nothing
    }
  }
  return policy.attackChallenge && !hasPass ? { kind: "challenge", by: FIREWALL_ATTACK_MODE } : { kind: "pass" };
}
