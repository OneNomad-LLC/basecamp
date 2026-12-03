import { idPrefixes, type Id } from "@nomad-deploy/schema/ids";
import { routes } from "@nomad-deploy/schema/routes/registry";
import { storeUpload } from "../build/upload.ts";
import { validationFailed } from "../http/errors.ts";
import type { Registrar } from "../http/handle.ts";
import { findProjectAndApp } from "../projects/lookup.ts";

export default (handle: Registrar) => {
  handle(routes.uploadsCreate, async (ctx) => {
    const { db, config } = ctx.deps;
    const orgId = ctx.principal!.organisationId;

    // Rows first, scoped to the caller's organisation: a miss is not_found, same as another organisation's row.
    const { project: proj, app: row } = await findProjectAndApp(db, orgId, ctx.params.project, ctx.params.app);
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
