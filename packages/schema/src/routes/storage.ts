import { z } from "zod";
import { restoreBackupInputSchema } from "../entities/backup.ts";
import { accountAttachBucketInputSchema } from "../entities/bucket.ts";
import { accountAttachServiceInputSchema } from "../entities/service.ts";
import { storageListSchema } from "../entities/storage.ts";
import { access, defineRoute, type Route } from "./define.ts";
import { restore } from "./backups.ts";
import * as buckets from "./buckets.ts";
import * as services from "./services.ts";

// Databases and buckets belong to the account (task 8.3), so they are reached without a project. Each route below is the project route of the same name
// (same body, same answer) at an account address: `services.create` becomes `storageServicesCreate` at `/v1/storage/services`. The project routes keep working
// for what they did before; these are what the dashboard, the CLI and agents use. Who may do what is in auth/authorize.ts: the owner creates, changes and
// deletes; connecting needs the developer role on the app's project; anyone else sees the stores connected to a project of theirs.

const serviceParams = z.object({ service: z.string().min(1).max(100).describe("The database's slug or id (`svc_...`).") });
const bucketParams = z.object({ bucket: z.string().min(1).max(100).describe("The bucket's name or id (`bkt_...`).") });
const appRef = "The app: its id (`app_...`), or its slug with `project` as a query parameter.";
const serviceAppParams = serviceParams.extend({ app: z.string().min(1).max(100).describe(appRef) });
const bucketAppParams = bucketParams.extend({ app: z.string().min(1).max(100).describe(appRef) });
const detachQuery = z.object({ project: z.string().min(1).max(100).optional().describe("The app's project (slug or id), when `app` is a slug.") });

type Base = Pick<Route, "method" | "successStatus" | "access" | "errors" | "response" | "query" | "body">;

/** The project route as an account route: only the address, the parameters and the words change. */
function atAccount<R extends Base, const Id extends string, P extends z.ZodObject, B extends z.ZodType | undefined = R["body"]>(
  r: R, spec: { operationId: Id; path: string; summary: string; params: P; query?: z.ZodObject; body?: B },
): Route<Id, R["method"], P, z.ZodObject, B, R["response"], null, null> {
  return defineRoute({
    operationId: spec.operationId, method: r.method, path: spec.path, summary: spec.summary, access: r.access, params: spec.params,
    query: spec.query ?? z.object({}), body: (spec.body ?? r.body) as z.ZodType | undefined, successStatus: r.successStatus, response: r.response,
    errors: r.errors.filter((c) => c !== "internal"),
  } as never) as never;
}

export const list = defineRoute({
  operationId: "storageList",
  method: "GET",
  path: "/v1/storage",
  summary: "List the account's storage: databases (Postgres, Valkey) and buckets, each with its status and the projects it is connected to (through an app attached to it). The owner sees all of it, anyone else the stores connected to their projects. `project` narrows it to one project's stores. Never shows credentials.",
  access: access.authenticated,
  query: z.object({ project: z.string().min(1).max(100).optional().describe("Only the stores connected to this project (slug or id).") }),
  response: storageListSchema,
});

const svc = "/v1/storage/services";
export const servicesCreate = atAccount(services.create, { operationId: "storageServicesCreate", path: svc, params: z.object({}), summary: "Create a database in the account: its own container and volume on a private network, with a generated password, not reachable from the internet. Answers 202 with the database `creating`. Connect it to apps afterwards. Owner only." });
export const servicesGet = atAccount(services.get, { operationId: "storageServicesGet", path: `${svc}/{service}`, params: serviceParams, summary: "One database with its connection details and the apps it is connected to. The connection (password included) is returned to the owner, a project admin of a connected project, or a token with `secrets:read`; for anyone else it is null." });
export const servicesUpdate = atAccount(services.update, { operationId: "storageServicesUpdate", path: `${svc}/{service}`, params: serviceParams, summary: "Change a database's memory limit. The container is recreated on its volume, so it restarts and connections drop for a few seconds. Answers 202. Owner only." });
export const servicesDelete = atAccount(services.remove, { operationId: "storageServicesDelete", path: `${svc}/{service}`, params: serviceParams, summary: "Delete a database: it is disconnected from every app, and its container, volume (all the data) and network are removed. Cannot be undone; a dry run names what is lost. Owner only, with the `delete` scope for a token." });
export const servicesAttach = atAccount(services.attach, { operationId: "storageServicesAttach", path: `${svc}/{service}/attachments`, params: serviceParams, body: accountAttachServiceInputSchema, summary: "Connect a database to an app in any project: the connection string is injected as a secret variable (`DATABASE_URL`, or `REDIS_URL`, by default) from the app's next deploy, into production and previews. Needs the developer role on the app's project; anyone but the owner connects only one already connected to a project they belong to (a new one's first connection is the owner's)." });
export const servicesDetach = atAccount(services.detach, { operationId: "storageServicesDetach", path: `${svc}/{service}/attachments/{app}`, params: serviceAppParams, query: detachQuery, summary: "Disconnect a database from an app. The variable goes from the app's next deploy; the data stays in the database. Needs the developer role on the app's project." });
export const servicesRestart = atAccount(services.restart, { operationId: "storageServicesRestart", path: `${svc}/{service}/restart`, params: serviceParams, summary: "Restart a database: its container is recreated on the same volume. Connections drop for a few seconds. Answers 202. Owner only." });
export const servicesPublicAccess = atAccount(services.publicAccess, { operationId: "storageServicesPublicAccess", path: `${svc}/{service}/public-access`, params: serviceParams, summary: "Turn a database's public access on or off (its port is published on the server, TLS required). The container is recreated, so it restarts. Owner only, with the `secrets:read` scope for a token." });
export const servicesRestore = atAccount(restore, { operationId: "storageServicesRestore", path: `${svc}/{service}/restore`, params: serviceParams, body: restoreBackupInputSchema, summary: "Restore one Postgres database from one of its own backups: the dump replaces what it holds, in one transaction. Connected apps keep running. Needs a project admin of a connected project or the owner, and the `delete` scope for a token. A dry run says what is replaced." });

const bkt = "/v1/storage/buckets";
export const bucketsCreate = atAccount(buckets.create, { operationId: "storageBucketsCreate", path: bkt, params: z.object({}), summary: "Create a bucket in the account: private by default, reachable with access keys or signed URLs. The first bucket on the server also starts the storage container. Answers 202 with the bucket `creating`. Connect it to apps afterwards. Owner only." });
export const bucketsGet = atAccount(buckets.get, { operationId: "storageBucketsGet", path: `${bkt}/{bucket}`, params: bucketParams, summary: "One bucket with its endpoint, region, platform bucket name, public address, what it holds and the apps it is connected to. The access keys (secrets included) go to the owner, a project admin of a connected project, or a token with `secrets:read`; for anyone else `credentials` is null." });
export const bucketsUpdate = atAccount(buckets.update, { operationId: "storageBucketsUpdate", path: `${bkt}/{bucket}`, params: bucketParams, summary: "Make a bucket public or private, or change its size limit. Public means every object is readable by anyone; private again closes it at once. Owner only." });
export const bucketsDelete = atAccount(buckets.remove, { operationId: "storageBucketsDelete", path: `${bkt}/{bucket}`, params: bucketParams, query: buckets.remove.query, summary: "Delete a bucket and every object in it. Cannot be undone; a dry run names how many objects and how much data would be lost. Refused while apps are connected unless `force` is true. Owner only, with the `delete` scope for a token." });
export const bucketsAttach = atAccount(buckets.attach, { operationId: "storageBucketsAttach", path: `${bkt}/{bucket}/attachments`, params: bucketParams, body: accountAttachBucketInputSchema, summary: "Connect a bucket to an app in any project: an access key with read and write on that bucket is made for the app, and `S3_*` variables are injected from the app's next deploy, into production and previews. Needs the developer role on the app's project; anyone but the owner connects only one already connected to a project they belong to (a new one's first connection is the owner's)." });
export const bucketsDetach = atAccount(buckets.detach, { operationId: "storageBucketsDetach", path: `${bkt}/{bucket}/attachments/{app}`, params: bucketAppParams, query: detachQuery, summary: "Disconnect a bucket from an app: its access key is deleted (it stops working at once) and the variables go from the app's next deploy. The objects stay. Needs the developer role on the app's project." });
export const bucketsObjectsList = atAccount(buckets.objectsList, { operationId: "storageBucketsObjectsList", path: `${bkt}/{bucket}/objects`, params: bucketParams, query: buckets.objectsList.query, summary: "List what a bucket holds one folder at a time (`prefix`, `cursor`). Needs the bucket running. The owner, and members of a connected project, may read." });
export const bucketsObjectsDownload = atAccount(buckets.objectsDownload, { operationId: "storageBucketsObjectsDownload", path: `${bkt}/{bucket}/objects/download`, params: bucketParams, query: buckets.objectsDownload.query, summary: "A signed address that downloads one object, valid for 15 minutes, straight from the storage. The owner, and members of a connected project, may read." });
export const bucketsObjectsUpload = atAccount(buckets.objectsUpload, { operationId: "storageBucketsObjectsUpload", path: `${bkt}/{bucket}/objects/upload`, params: bucketParams, summary: "A signed address that uploads one object (a `PUT` of the file), valid for 15 minutes. Needs the owner, or the developer role on a connected project." });
export const bucketsObjectsDelete = atAccount(buckets.objectsDelete, { operationId: "storageBucketsObjectsDelete", path: `${bkt}/{bucket}/objects/delete`, params: bucketParams, summary: "Delete one object. Cannot be undone; a dry run says how large it is. Needs the owner, or a project admin of a connected project, and the `delete` scope for a token." });
