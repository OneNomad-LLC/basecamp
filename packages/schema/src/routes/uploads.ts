import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { idSchema, timestamp } from "../entities/common.ts";
import { access, defineRoute } from "./define.ts";
import { appParams } from "./apps.ts";

export const sourceUploadSchema = z.object({
  id: idSchema(idPrefixes.sourceUpload),
  organisationId: idSchema(idPrefixes.organisation),
  appId: idSchema(idPrefixes.app),
  sizeBytes: z.number().int().nonnegative(),
  fileCount: z.number().int().nonnegative(),
  createdAt: timestamp,
}).meta({ id: "SourceUpload" });
export type SourceUpload = z.infer<typeof sourceUploadSchema>;

export const create = defineRoute({
  operationId: "uploadsCreate",
  method: "POST",
  path: "/v1/projects/{project}/apps/{app}/uploads",
  summary: "Upload a source archive (.tar.gz) as multipart form data, field `file`. Deploy it with deploymentsCreate.",
  access: access.scope("deploy"),
  params: appParams,
  // The archive is not JSON: it travels in this multipart field, and the server reads it from there.
  upload: { field: "file" },
  successStatus: 201,
  response: sourceUploadSchema,
  errors: ["upload_too_large", "upload_unsafe"],
});
