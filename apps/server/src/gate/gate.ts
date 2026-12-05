import type { DbOrTx } from "../db/client.ts";
import type { CountryLookup } from "../geo/country.ts";
import { PASS, type GateCheck, type GateInput, type GateResult } from "./types.ts";

export interface Gate {
  /** The decision for one request: pass, or the response to send. Reads memory only. */
  decide(input: Omit<GateInput, "country">): Promise<GateResult>;
  /** Reads every check's policy again (runs of it that overlap are folded into one more run). A failed read leaves the policy as it was and rejects. */
  load(): Promise<void>;
  /** The apps that have a policy under any check: the ones whose addresses Caddy asks the gate about. As of the last load. */
  gatedApps(): ReadonlySet<string>;
  /** Counts loads, so a reader of the policy can tell it changed. */
  version(): number;
}

export interface GateOptions {
  db: DbOrTx;
  checks: readonly GateCheck[];
  country: CountryLookup;
}

export function createGate(o: GateOptions): Gate {
  let apps: ReadonlySet<string> = new Set();
  let version = 0;
  let running: Promise<void> | null = null;
  let again = false;

  async function loadOnce(): Promise<void> {
    const next = new Set<string>();
    for (const check of o.checks) for (const id of await check.load(o.db)) next.add(id);
    apps = next;
    version++;
  }

  return {
    async decide(input) {
      const active = o.checks.filter((c) => c.applies(input.host));
      if (active.length === 0) return PASS;
      const full: GateInput = { ...input, country: o.country(input.clientIp) };
      for (const check of active) {
        const result = await check.check(full);
        if (!result.pass) return result;
      }
      return PASS;
    },
    load() {
      if (running) { again = true; return running; }
      running = (async () => {
        try { do { again = false; await loadOnce(); } while (again); } finally { running = null; }
      })();
      return running;
    },
    gatedApps: () => apps,
    version: () => version,
  };
}
