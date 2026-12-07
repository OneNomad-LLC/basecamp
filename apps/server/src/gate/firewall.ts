import { createFirewallCheck } from "../firewall/check.ts";
import { registerGateCheck } from "./registry.ts";

// The firewall (task 10.3, Q-27): a project's ordered rules (IP or range, country, path, method, host, user agent; deny, allow, challenge, rate limit), its IP block list and attack
// challenge mode. The work is in src/firewall/; this registers it with the gate, ahead of protection, so a denied address is never shown a sign-in page.
export const firewall = createFirewallCheck();
registerGateCheck(firewall);
