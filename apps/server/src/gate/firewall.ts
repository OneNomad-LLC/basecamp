import type { GateCheck } from "./types.ts";
import { PASS } from "./types.ts";
import { registerGateCheck } from "./registry.ts";

// Task 10.3 fills this in: the project's firewall rules (IP, CIDR, country, path, method, host, user agent; deny, allow, challenge, rate limit), the IP block list and
// attack challenge mode. Until then no app has a policy under it and every request passes. It runs before protection, so a denied address is never shown a sign-in page.
export const firewall: GateCheck = registerGateCheck({
  name: "firewall",
  load: async () => new Set(),
  applies: () => false,
  check: () => PASS,
});
