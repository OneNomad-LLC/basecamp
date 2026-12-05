import type { GateCheck } from "./types.ts";
import { PASS } from "./types.ts";
import { registerGateCheck } from "./registry.ts";

// Task 10.2 fills this in: deployment protection (a Basecamp sign-in for project members, or a shared password) on previews, or previews and production.
// Until then no app has a policy under it and every request passes.
export const protection: GateCheck = registerGateCheck({
  name: "protection",
  load: async () => new Set(),
  applies: () => false,
  check: () => PASS,
});
