import { sql } from "drizzle-orm";
import { routes } from "@nomad-deploy/schema/routes/registry";
import type { CheckResult } from "../http/deps.ts";
import type { Registrar } from "../http/handle.ts";

// Never 5xx: a failing part shows as "fail" in `checks` and turns `status` to "degraded".
const settle = async (check: () => Promise<CheckResult>): Promise<CheckResult> => {
  try { return await check(); } catch { return "fail"; }
};

export default (handle: Registrar) => {
  handle(routes.health, async ({ deps }) => {
    const checks: Record<string, CheckResult> = {
      database: await settle(async () => { await deps.db.execute(sql`select 1`); return "ok"; }),
    };
    for (const [name, check] of Object.entries(deps.healthChecks ?? {})) checks[name] = await settle(check);
    const degraded = Object.values(checks).includes("fail");
    return { status: degraded ? "degraded" : "ok", version: deps.config.version, checks };
  });
};
