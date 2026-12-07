import type { GateCheck } from "./types.ts";

// Where a check says it exists. `protection.ts` and `firewall.ts` each call this when loaded, so adding a check (or filling in one of those two) never edits the dispatcher.
// Order is registration order, and it is the order the checks run in: the first answer that is not a pass wins.
const checks: GateCheck[] = [];

export function registerGateCheck(check: GateCheck): GateCheck {
  if (checks.some((c) => c.name === check.name)) throw new Error(`The gate already has a check named ${check.name}.`);
  checks.push(check);
  return check;
}

export const registeredChecks = (): readonly GateCheck[] => checks;
