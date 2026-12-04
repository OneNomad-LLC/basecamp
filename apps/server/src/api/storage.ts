import { asc, eq } from "drizzle-orm";
import { routes } from "@onenomad/schema/routes/registry";
import { toBuckets } from "../buckets/view.ts";
import { bucket, service } from "../db/schema.ts";
import type { Registrar } from "../http/handle.ts";
import { findProject } from "../projects/lookup.ts";
import { toServices } from "../services/view.ts";
import { seenProjects } from "../storage/access.ts";

// The account's Storage page in one call (task 8.3): every database and bucket the caller may see, with the projects each is connected to. The per-store
// routes are in services.ts and buckets.ts, which answer the project routes and the account routes together.

export default (handle: Registrar) => {
  handle(routes.storageList, async (ctx) => {
    const { db } = ctx.deps;
    const principal = ctx.principal!;
    const orgId = principal.organisationId;
    let only: string | undefined;
    if (ctx.query.project) {
      const proj = await findProject(db, orgId, ctx.query.project);
      await ctx.authorize({ organisationId: orgId, projectId: proj.id });
      only = proj.id;
    } else {
      await ctx.authorize({ organisationId: orgId, projectId: null });
    }
    const seen = await seenProjects(db, principal);
    const [services, buckets] = await Promise.all([
      db.select().from(service).where(eq(service.organisationId, orgId)).orderBy(asc(service.name), asc(service.id)).then((rows) => toServices(db, rows, seen)),
      db.select().from(bucket).where(eq(bucket.organisationId, orgId)).orderBy(asc(bucket.name), asc(bucket.id)).then((rows) => toBuckets(db, rows, seen)),
    ]);
    // Whoever cannot see every project sees a store only through a project they can see; one project's list is the stores connected to it.
    const shown = (s: { projects: { id: string }[] }) => (only ? s.projects.some((p) => p.id === only) : seen === null || s.projects.length > 0);
    return { services: services.filter(shown), buckets: buckets.filter(shown) };
  });
};
