import { z } from "zod";
import { attachBucketInputSchema, bucketAttachedSchema, bucketDetachedSchema, bucketDetailSchema, bucketListSchema, bucketSchema, createBucketInputSchema, updateBucketInputSchema } from "../entities/bucket.ts";
import { idPrefixes } from "../ids.ts";
import { access, defineRoute, deleted, queryBoolean } from "./define.ts";
import { projectParams } from "./projects.ts";

export const bucketParams = projectParams.extend({ bucket: z.string().min(1).max(100).describe("The bucket's name or id (`bkt_...`).") });
export const bucketAttachmentParams = bucketParams.extend({ app: z.string().min(1).max(100).describe("The attached app's slug or id.") });

const base = "/v1/projects/{project}/buckets";

export const list = defineRoute({
  operationId: "bucketsList",
  method: "GET",
  path: base,
  summary: "List a project's buckets (S3-compatible object storage), each with its status and the apps it is attached to. Never shows credentials. A viewer may read.",
  access: access.authenticated,
  params: projectParams,
  response: bucketListSchema,
});

export const create = defineRoute({
  operationId: "bucketsCreate",
  method: "POST",
  path: base,
  summary: "Create a bucket in a project: private by default, reachable with access keys or signed URLs. The first bucket on the server also starts the storage container, so it takes longer. Answers 202 with the bucket `creating`; read it until it is `running`. Needs a project admin.",
  access: access.scope("deploy"),
  params: projectParams,
  body: createBucketInputSchema,
  successStatus: 202,
  response: bucketSchema,
  errors: ["conflict"],
});

export const get = defineRoute({
  operationId: "bucketsGet",
  method: "GET",
  path: `${base}/{bucket}`,
  summary: "One bucket with its endpoint, region, platform bucket name, public address and what it holds. The attachments' access keys (secrets included) are returned only to the owner, a project admin, or a token with `secrets:read`; for anyone else `credentials` is null.",
  access: access.authenticated,
  params: bucketParams,
  response: bucketDetailSchema,
});

export const update = defineRoute({
  operationId: "bucketsUpdate",
  method: "PATCH",
  path: `${base}/{bucket}`,
  summary: "Make a bucket public or private, or change its size limit. Public means every object is readable by anyone at `<publicUrl>/<key>`; private again closes it at once. Needs a project admin.",
  access: access.scope("deploy"),
  params: bucketParams,
  body: updateBucketInputSchema,
  response: bucketSchema,
  errors: ["conflict"],
});

export const remove = defineRoute({
  operationId: "bucketsDelete",
  method: "DELETE",
  path: `${base}/{bucket}`,
  summary: "Delete a bucket and every object in it. Cannot be undone; a dry run names how many objects and how much data would be lost. Refused while apps are attached unless `force` is true (they lose their storage variables from their next deploy). Needs a project admin and the `delete` scope.",
  access: access.scope("delete"),
  params: bucketParams,
  query: z.object({ force: queryBoolean("Delete even though apps are attached to it.").optional() }),
  response: deleted(idPrefixes.bucket, "DeletedBucket"),
  errors: ["conflict"],
});

export const attach = defineRoute({
  operationId: "bucketsAttach",
  method: "POST",
  path: `${base}/{bucket}/attachments`,
  summary: "Attach a bucket to an app in the same project: an access key with read and write on that bucket is made for the app, and `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` (and `S3_PUBLIC_URL` for a public bucket) are injected from the app's next deploy, into production and previews. The bucket's CORS rule then allows the app's addresses. Needs the developer role.",
  access: access.scope("deploy"),
  params: bucketParams,
  body: attachBucketInputSchema,
  successStatus: 201,
  response: bucketAttachedSchema,
  errors: ["conflict"],
});

export const detach = defineRoute({
  operationId: "bucketsDetach",
  method: "DELETE",
  path: `${base}/{bucket}/attachments/{app}`,
  summary: "Detach a bucket from an app: its access key is deleted (it stops working at once) and the variables go from the app's next deploy. The objects stay. Needs the developer role.",
  access: access.scope("deploy"),
  params: bucketAttachmentParams,
  response: bucketDetachedSchema,
});
