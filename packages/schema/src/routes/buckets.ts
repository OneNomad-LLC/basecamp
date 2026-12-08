import { z } from "zod";
import { attachBucketInputSchema, bucketObjectDeletedSchema, bucketObjectKeyQuery, bucketObjectLimits, bucketObjectListSchema, bucketObjectUrlSchema, uploadObjectInputSchema, bucketAttachedSchema, bucketDetachedSchema, bucketDetailSchema, bucketListSchema, bucketSchema, createBucketInputSchema, updateBucketInputSchema } from "../entities/bucket.ts";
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
  summary: "Attach a bucket to an app in the same project: an access key with read and write on that bucket is made for the app, and `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` (and `S3_PUBLIC_URL` for a public bucket) are injected from the app's next deploy, into production and previews. The bucket's CORS rule then allows the app's addresses. Needs the developer role; anyone but the owner connects only one already connected to a project they belong to (a new one's first connection is the owner's).",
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

// The file browser. Members list and download, developers upload and delete; the server signs addresses with its own key for the bucket.

export const objectsList = defineRoute({
  operationId: "bucketsObjectsList",
  method: "GET",
  path: `${base}/{bucket}/objects`,
  summary: "List what a bucket holds one folder at a time: the `folders` and the `items` directly under `prefix`, in key order, a page at a time (`cursor`). Needs the bucket running. A viewer may read.",
  access: access.scope("deploy"),
  params: bucketParams,
  query: z.object({
    prefix: z.string().max(bucketObjectLimits.keyMax).default("").describe("The folder to list: empty for the top, else ending in `/`."),
    cursor: z.string().min(1).max(2000).optional().describe("Opaque. Pass the previous page's `nextCursor`."),
    limit: z.coerce.number().int().min(1).max(bucketObjectLimits.listMax).default(bucketObjectLimits.listDefault).describe(`How many entries to return, 1 to ${bucketObjectLimits.listMax}.`),
  }),
  response: bucketObjectListSchema,
  errors: ["conflict"],
});

export const objectsDownload = defineRoute({
  operationId: "bucketsObjectsDownload",
  method: "GET",
  path: `${base}/{bucket}/objects/download`,
  summary: "A signed address that downloads one object, valid for 15 minutes. It reads the file straight from the storage, not through the server. A viewer may read.",
  access: access.scope("deploy"),
  params: bucketParams,
  query: z.object(bucketObjectKeyQuery),
  response: bucketObjectUrlSchema,
  errors: ["conflict"],
});

export const objectsUpload = defineRoute({
  operationId: "bucketsObjectsUpload",
  method: "POST",
  path: `${base}/{bucket}/objects/upload`,
  summary: "A signed address that uploads one object (a `PUT` of the file), valid for 15 minutes. The bucket's size limit still applies, and a key that exists is replaced. Needs the developer role.",
  access: access.scope("deploy"),
  params: bucketParams,
  body: uploadObjectInputSchema,
  response: bucketObjectUrlSchema,
  errors: ["conflict"],
});

export const objectsDelete = defineRoute({
  operationId: "bucketsObjectsDelete",
  method: "POST",
  path: `${base}/{bucket}/objects/delete`,
  summary: "Delete one object. Cannot be undone; a dry run says how large it is. Needs a project admin and the `delete` scope.",
  access: access.scope("delete"),
  params: bucketParams,
  body: z.object(bucketObjectKeyQuery).meta({ id: "DeleteObjectInput" }),
  response: bucketObjectDeletedSchema,
  errors: ["conflict"],
});
