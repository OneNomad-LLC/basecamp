import { and, eq, or } from "drizzle-orm";
import { ApiException, apiError } from "@nomad-deploy/schema/errors";
import { idPrefixes, type Id } from "@nomad-deploy/schema/ids";
import { routes } from "@nomad-deploy/schema/routes/registry";
import { app, project } from "../db/schema.ts";
import { storeUpload } from "../build/upload.ts";
import { validationFailed } from "../http/errors.ts";
import type { Registrar } from "../http/handle.ts";

export default (handle: Registrar) => {
  handle(routes.uploadsCreate, async (ctx) => {
    const { db, config } = ctx.deps;
    const orgId = ctx.principal!.organisationId;

    // Rows first, scoped to the caller's organisation: a miss is not_found, same as another organisation's row.
    const [proj] = await db.select().from(project)
      .where(and(eq(project.organisationId, orgId), or(eq(project.id, ctx.params.project), eq(project.slug, ctx.params.project))));
    const [row] = proj ? await db.select().from(app)
      .where(and(eq(app.projectId, proj.id), or(eq(app.id, ctx.params.app), eq(app.slug, ctx.params.app)))) : [];
    if (!proj || !row) throw new ApiException(apiError("not_found"));
    await ctx.authorize({ organisationId: row.organisationId, projectId: proj.id });

    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would store a source archive for ${row.name}.`,
        wouldDo: [{ action: "store upload", target: row.slug }],
      });
    }

    const file = await ctx.request.file();
    if (!file || file.fieldname !== "file") {
      throw validationFailed([{ in: "body", path: "file", message: "Send the archive as the multipart field `file`." }]);
    }
    const up = await storeUpload(db, {
      dataDir: config.dataDir, organisationId: row.organisationId, projectId: proj.id, appId: row.id,
      principal: ctx.principal!, stream: file.file, filename: file.filename, ip: ctx.ip,
    });
    return {
      id: up.id, organisationId: up.organisationId as Id<typeof idPrefixes.organisation>, appId: up.appId as Id<typeof idPrefixes.app>,
      sizeBytes: up.sizeBytes, fileCount: up.fileCount, createdAt: up.createdAt.toISOString(),
    };
  });
};
