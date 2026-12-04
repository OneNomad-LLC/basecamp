import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { openEnum } from "../open-enum.ts";
import { actorSchema } from "./actor.ts";
import { idSchema, slug, timestamp } from "./common.ts";
import { connectionEnvironmentsSchema, sensitiveSchema, storageProjectSchema } from "./service.ts";

// A bucket: S3-compatible object storage that belongs to the account and is attached to apps in any project (task 6.5, account-wide from 8.3). One Garage container serves every bucket
// on the server; it is started when the first bucket is made.

/**
 * `creating`: its Garage bucket is being made (the first one also starts Garage). `running`: usable. `failed`: `statusReason` says why; deleting it is
 * always possible. `deleting`: removal was started and has not finished; deleting again finishes it.
 */
export const bucketStatuses = ["creating", "running", "failed", "deleting"] as const;
export type BucketStatus = (typeof bucketStatuses)[number];

export const bucketLimits = { perAccount: 50, maxSizeMbMax: 10_000_000 } as const;

/** What the S3 variables of an attachment start with, unless another prefix is chosen: `S3_ENDPOINT`, `S3_BUCKET`, ... */
export const defaultBucketPrefix = "S3";

/** The sentence every attach and detach carries, as env variables and databases do. */
export const bucketAttachNote = "This takes effect on the app's next deploy: the variables are added to (or removed from) the version that starts then. The running version is not touched.";
export const bucketPublicWarning = "Every object in a public bucket can be read by anyone on the internet who knows its address, and there is no listing, no per-folder setting and no way to make one object private. Do not put anything there that must stay private.";

export const bucketAttachmentSchema = z.object({
  appId: idSchema(idPrefixes.app),
  app: z.string().describe("The app's slug."),
  projectId: idSchema(idPrefixes.project).describe("The project the app is in."),
  project: z.string().describe("That project's slug."),
  prefix: z.string().describe("What the injected variables start with: `S3` gives `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, ..."),
  accessKeyId: z.string().describe("The S3 access key made for this app. Its secret is shown only to those who may read secrets."),
  environments: connectionEnvironmentsSchema,
  sensitive: z.boolean(),
}).meta({ id: "BucketAttachment" });
export type BucketAttachment = z.infer<typeof bucketAttachmentSchema>;

export const bucketSchema = z.object({
  id: idSchema(idPrefixes.bucket),
  name: z.string().describe("Unique in the account."),
  public: z.boolean().describe("Whether every object is readable by anyone at its public address (off by default)."),
  maxSizeMb: z.number().int().nullable().describe("The most the bucket may hold, in MiB; null for no limit."),
  status: openEnum(bucketStatuses),
  statusReason: z.string().nullable().describe("Why it is `failed`; null otherwise."),
  projects: z.array(storageProjectSchema).describe("The projects it is connected to: those with an app attached to it."),
  attachments: z.array(bucketAttachmentSchema),
  createdAt: timestamp,
  updatedAt: timestamp,
  updatedBy: actorSchema.describe("Who changed it last."),
}).meta({ id: "Bucket" });
export type Bucket = z.infer<typeof bucketSchema>;

export const bucketListSchema = z.object({ items: z.array(bucketSchema) }).meta({ id: "BucketList" });

export const bucketCredentialSchema = z.object({
  app: z.string(),
  accessKeyId: z.string(),
  secretAccessKey: z.string(),
}).meta({ id: "BucketCredential" });

export const bucketAccessSchema = z.object({
  endpoint: z.string().nullable().describe("Null when the server has no address a name can be made from. The S3 endpoint, path style (`<endpoint>/<bucket>/<key>`), reachable from browsers. What an attached app is given."),
  region: z.string().describe("Always `garage`: any S3 library needs some region string."),
  bucket: z.string().describe("The bucket's name on the endpoint: the platform's own, not the name you chose."),
  publicUrl: z.string().nullable().describe("Where objects are readable by anyone (`<publicUrl>/<key>`); null while the bucket is private."),
  usage: z.object({ objects: z.number().int(), bytes: z.number().int() }).nullable().describe("What it holds now; null when that cannot be read."),
}).meta({ id: "BucketAccess" });

export const bucketDetailSchema = bucketSchema.extend({
  access: bucketAccessSchema,
  credentials: z.array(bucketCredentialSchema).nullable().describe("The access keys of the attachments, secrets included. Null unless the caller may read secrets (the owner, a project admin, or a token with `secrets:read`)."),
}).meta({ id: "BucketDetail" });
export type BucketDetail = z.infer<typeof bucketDetailSchema>;

const maxSizeMb = z.number().int().min(1).max(bucketLimits.maxSizeMbMax);

export const createBucketInputSchema = z.object({
  name: slug.max(40).describe("Lowercase letters, digits and dashes. Unique in the account."),
  public: z.boolean().optional().describe("Default false. A public bucket's objects can be read by anyone."),
  maxSizeMb: maxSizeMb.optional().describe("A size limit in MiB. Default: none."),
}).meta({ id: "CreateBucketInput" });
export type CreateBucketInput = z.infer<typeof createBucketInputSchema>;

export const updateBucketInputSchema = z.object({
  public: z.boolean().optional(),
  maxSizeMb: maxSizeMb.nullable().optional().describe("The new limit in MiB, or null for none."),
}).refine((b) => b.public !== undefined || b.maxSizeMb !== undefined, { message: "Say what to change: public or maxSizeMb." }).meta({ id: "UpdateBucketInput" });

export const attachBucketInputSchema = z.object({
  app: z.string().min(1).max(100).describe("The app's slug or id, in the project the route names."),
  prefix: z.string().regex(/^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$/, "Capital letters, digits and single underscores, starting with a letter").max(30).optional()
    .describe("What the variables start with. Default `S3`. An app attached to two buckets needs a different prefix for each. Only the default also sets the `AWS_*` variables."),
  environments: connectionEnvironmentsSchema.optional(),
  sensitive: sensitiveSchema.optional().describe("Whether the endpoint, region and bucket name are secrets too (the default). The access key and secret always are."),
}).meta({ id: "AttachBucketInput" });

/** Connecting from the account: the app can be in any project, so the project is named (unless the app is given by id). */
export const accountAttachBucketInputSchema = attachBucketInputSchema.extend({
  project: z.string().min(1).max(100).optional().describe("The project of the app (slug or id). Not needed when `app` is an id."),
}).meta({ id: "AccountAttachBucketInput" });

export const bucketAttachedSchema = z.object({
  bucket: bucketSchema,
  attachment: bucketAttachmentSchema,
  variables: z.array(z.string()).describe("The names of the variables the app gets from its next deploy."),
  appliesOnNextDeploy: z.literal(true),
  note: z.string(),
}).meta({ id: "BucketAttached" });

export const bucketDetachedSchema = z.object({
  id: idSchema(idPrefixes.bucket),
  appId: idSchema(idPrefixes.app),
  detached: z.literal(true),
  appliesOnNextDeploy: z.literal(true),
  note: z.string(),
}).meta({ id: "BucketDetached" });

// The file browser (task 6.7): what a bucket holds, one folder level at a time, and signed addresses a browser or an agent uses to move one object.
// The server signs with its own key for the bucket; it never streams an object itself.

export const bucketObjectLimits = { keyMax: 1024, listMax: 1000, listDefault: 100 } as const;
/** How long an upload or download address works. */
export const objectUrlSeconds = 900;

export const bucketObjectSchema = z.object({
  key: z.string().describe("The whole key, folders included: `photos/2026/cat.png`."),
  size: z.number().int().describe("Bytes."),
  lastModified: timestamp.nullable(),
}).meta({ id: "BucketObject" });
export type BucketObject = z.infer<typeof bucketObjectSchema>;

export const bucketObjectListSchema = z.object({
  prefix: z.string().describe("The folder listed: empty for the top, else ending in `/`."),
  folders: z.array(z.string()).describe("The folders directly under the prefix, each as a whole prefix ending in `/`."),
  items: z.array(bucketObjectSchema).describe("The objects directly under the prefix."),
  nextCursor: z.string().nullable().describe("Pass it as `cursor` to get the next page of this folder; null means the end."),
}).meta({ id: "BucketObjectList" });
export type BucketObjectList = z.infer<typeof bucketObjectListSchema>;

const objectKey = z.string().min(1).max(bucketObjectLimits.keyMax).describe("The object's key, for example `photos/cat.png`. A `/` makes a folder.");

export const bucketObjectKeyQuery = { key: objectKey };

export const uploadObjectInputSchema = z.object({ key: objectKey }).meta({ id: "UploadObjectInput" });

export const bucketObjectUrlSchema = z.object({
  key: z.string(),
  method: z.enum(["GET", "PUT"]),
  url: z.string().describe("Send the request to this address: an upload is a `PUT` of the file as the body (its `Content-Type` becomes the object's type), a download a `GET`. No other header is needed."),
  expiresAt: timestamp,
}).meta({ id: "BucketObjectUrl" });
export type BucketObjectUrl = z.infer<typeof bucketObjectUrlSchema>;

export const bucketObjectDeletedSchema = z.object({ key: z.string(), deleted: z.literal(true) }).meta({ id: "DeletedBucketObject" });
