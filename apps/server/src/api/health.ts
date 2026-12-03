import { sql } from "drizzle-orm";
import { routes } from "@nomad-deploy/schema/routes/registry";
import type { CheckResult } from "../http/deps.ts";
import type { Registrar } from "../http/handle.ts";

// Never 5xx: a failing part shows as "fail" in `checks` and turns `status` to "degraded".
const settle = async (check: () => Promise<CheckResult>): Promise<CheckResult> => {
  try { return await check(); } catch { return "fail"; }
};

// The container's own check (every 10 seconds, from 127.0.0.1) and the installer's wait read this route, so the machine
// itself is never limited. Anyone else may ask twice a second on average: far more than a monitor needs, and it keeps one
// address from making the server query its database and Caddy as fast as it can.
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const limit = { max: 120, windowMs: 60_000 };

export default (handle: Registrar) => {
  handle(routes.healthGet, async ({ deps, ip, rateLimit }) => {
    if (!LOOPBACK.has(ip)) rateLimit({ key: `${ip}:health`, ...limit });
    const checks: Record<string, CheckResult> = {
      database: await settle(async () => { await deps.db.execute(sql`select 1`); return "ok"; }),
    };
    for (const [name, check] of Object.entries(deps.healthChecks ?? {})) checks[name] = await settle(check);
    const degraded = Object.values(checks).includes("fail");
    return { status: degraded ? "degraded" : "ok", version: deps.config.version, checks };
  });
};
