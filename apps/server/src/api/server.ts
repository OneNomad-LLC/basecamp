import { routes } from "@onenomad/schema/routes/registry";
import { realProbes, runChecks } from "../admin/doctor.ts";
import type { Registrar } from "../http/handle.ts";

// The server as a whole (F26): its health report. All of it is the owner's (`routeRoles`); the checks are in admin/doctor.ts, which `camp-admin doctor` runs too.
export default (handle: Registrar) => {
  handle(routes.serverDoctor, async (ctx) => {
    const { db, config, clock } = ctx.deps;
    return runChecks(realProbes({
      db, organisationId: ctx.principal!.organisationId, dataDir: config.dataDir, publicBaseUrl: config.publicBaseUrl, caddyAdminUrl: config.caddyAdminUrl,
      caddyHttpsUrl: config.caddyHttpsUrl ?? null, garageSuffix: config.garageSuffix, version: config.version, clock,
    }));
  });
};
