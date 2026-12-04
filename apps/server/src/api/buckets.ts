import { and, asc, eq, or } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { bucketAttachNote, bucketLimits, objectUrlSeconds, bucketPublicWarning, defaultBucketPrefix, type Bucket, type BucketAttachment, type BucketDetail } from "@onenomad/schema/entities/bucket";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { access } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import { recordAudit, routeAuditAction } from "../audit.ts";
import { decide, loadMemberRole, type Principal } from "../auth/authorize.ts";
import { PROVISION_BUCKET_JOB_TYPE } from "../buckets/provision.job.ts";
import { garageFor, peekGarage } from "../buckets/garage.ts";
import { GARAGE_REGION } from "../buckets/garage-ops.ts";
import { bucketVariables } from "../buckets/env.ts";
import { presignUrl } from "../buckets/sigv4.ts";
import { removeBucketOutsideDatabase, s3EndpointFor, storageFailure, syncCors, toBuckets, type BucketRow } from "../buckets/view.ts";
import { decrypt, encrypt } from "../crypto.ts";
import { app, bucket, bucketAttachment } from "../db/schema.ts";
import { validationFailed } from "../http/errors.ts";
import type { Ctx, Registrar } from "../http/handle.ts";
import { enqueue } from "../jobs/queue.ts";
import { findApp, findProject } from "../projects/lookup.ts";
import { isUniqueViolation } from "../projects/slug.ts";

type BucketRoute = typeof routes[keyof typeof routes & `buckets${string}`];

// As the data services: secrets (the attachments' access keys) are for whoever may hold `secrets:read`.
const secretsAccess = { operationId: "envList", access: access.scope("secrets:read") } as const;

/** A bucket being made. After this long a `creating` that nothing finished (the server stopped mid-job) may be deleted and acted on again. */
const BUSY_MS = 5 * 60_000;
const notRunning = (r: BucketRow) => new ApiException(apiError("conflict", { reason: "bucket_busy", status: r.status }, {
  message: r.status === "failed" ? `The bucket ${r.name} could not be made: ${r.statusReason ?? "see its status"}.` : `The bucket ${r.name} is still being set up (${r.status}).`,
  hint: r.status === "failed" ? "Delete it and create it again." : "Wait until its status is running, then try again.",
}));

const actorOf = (p: Principal) => ({ actorType: p.kind === "token" ? "token" as const : "user" as const, actorUserId: p.userId, actorTokenId: p.kind === "token" ? p.tokenId : null });
const aliasOf = (id: string) => `nd-${id.slice(idPrefixes.bucket.length + 1, idPrefixes.bucket.length + 17)}`;
const mib = (bytes: number) => (bytes / 1024 / 1024).toFixed(bytes < 1024 * 1024 ? 2 : 1);

async function open(ctx: Ctx<BucketRoute>) {
  const proj = await findProject(ctx.deps.db, ctx.principal!.organisationId, ctx.params.project);
  const target = { organisationId: proj.organisationId, projectId: proj.id };
  const principal = await ctx.authorize(target);
  return { proj, principal, target };
}

async function findBucket(ctx: Ctx<BucketRoute>, projectId: string): Promise<BucketRow> {
  const ref = (ctx.params as { bucket: string }).bucket;
  const [row] = await ctx.deps.db.select().from(bucket).where(and(eq(bucket.projectId, projectId), or(eq(bucket.id, ref), eq(bucket.name, ref))));
  if (!row) throw new ApiException(apiError("not_found"));
  return row;
}

export default (handle: Registrar) => {
  const one = async (ctx: Ctx<BucketRoute>, row: BucketRow): Promise<Bucket> => (await toBuckets(ctx.deps.db, [row]))[0]!;

  handle(routes.bucketsList, async (ctx) => {
    const { proj } = await open(ctx);
    return { items: await toBuckets(ctx.deps.db, await ctx.deps.db.select().from(bucket).where(eq(bucket.projectId, proj.id)).orderBy(asc(bucket.name), asc(bucket.id))) };
  });

  handle(routes.bucketsGet, async (ctx) => {
    const { db, key, config } = ctx.deps;
    const { proj, principal, target } = await open(ctx);
    const row = await findBucket(ctx, proj.id);
    const role = principal.isOwner ? null : await loadMemberRole(db, principal, proj.id);
    const mayReadSecrets = decide(principal, secretsAccess, target, role).ok;
    const [view] = await toBuckets(db, [row]);
    const endpoint = await s3EndpointFor(db, config, row.organisationId);
    // What it holds, if the storage is up: reading it never starts the storage.
    const usage = row.garageId && row.status === "running" ? await peekGarage(ctx.deps).then((o) => o?.usage(row.garageId!)).catch(() => undefined) ?? null : null;
    const keys = mayReadSecrets ? await db.select({ app: app.slug, accessKeyId: bucketAttachment.accessKeyId, secret: bucketAttachment.secret }).from(bucketAttachment).innerJoin(app, eq(app.id, bucketAttachment.appId)).where(eq(bucketAttachment.bucketId, row.id)).orderBy(asc(app.slug)) : null;
    return {
      ...view!,
      access: { endpoint, region: GARAGE_REGION, bucket: row.alias, publicUrl: row.public && endpoint ? `${endpoint}/public/${row.alias}` : null, usage },
      credentials: keys ? keys.map((k) => ({ app: k.app, accessKeyId: k.accessKeyId, secretAccessKey: decrypt(k.secret, key) })) : null,
    } satisfies BucketDetail;
  });

  handle(routes.bucketsCreate, async (ctx) => {
    const { db, clock } = ctx.deps;
    const { proj, principal } = await open(ctx);
    const { name, public: isPublic = false, maxSizeMb = null } = ctx.body;
    const existing = await db.select({ name: bucket.name }).from(bucket).where(eq(bucket.projectId, proj.id));
    if (existing.some((b) => b.name === name)) {
      throw new ApiException(apiError("conflict", { reason: "bucket_exists" }, { message: `This project already has a bucket named ${name}.`, hint: "Choose another name, or use the one that exists." }));
    }
    if (existing.length >= bucketLimits.perProject) {
      throw new ApiException(apiError("conflict", { reason: "too_many_buckets", limit: bucketLimits.perProject }, { message: `This project already has ${bucketLimits.perProject} buckets, the most it may have.`, hint: "Delete one you no longer use, then create this one." }));
    }
    const where = `${proj.slug}/${name}`;
    if (ctx.dryRun) {
      const first = (await db.select({ id: bucket.id }).from(bucket).where(eq(bucket.organisationId, proj.organisationId)).limit(1)).length === 0;
      return ctx.plan({
        summary: `Would create the ${isPublic ? "public" : "private"} bucket ${where}.`,
        wouldDo: [
          ...(first ? [{ action: "start storage", target: "nd-garage", detail: { image: "garage", memoryMb: 256 } }] : []),
          { action: "create bucket", target: where, detail: { public: isPublic, maxSizeMb } },
        ],
        warnings: [
          ...(first ? ["This is the server's first bucket: the storage container is started (about 256 MiB of memory), which takes longer than later buckets."] : []),
          "It is created in the background: it is `creating` for a few seconds, then `running`.",
          ...(isPublic ? [bucketPublicWarning] : []),
          "Nothing uses it until it is attached to an app, and the app is deployed again.",
        ],
      });
    }
    const now = clock();
    const id = newId(idPrefixes.bucket);
    const row = await db.transaction(async (tx) => {
      const [created] = await tx.insert(bucket).values({
        id, organisationId: proj.organisationId, projectId: proj.id, name, alias: aliasOf(id), public: isPublic, maxSizeMb, createdAt: now, updatedAt: now, ...actorOf(principal),
      }).returning();
      await recordAudit(tx, { by: principal, action: routeAuditAction.bucketsCreate!, target: { type: "bucket", id }, organisationId: proj.organisationId, projectId: proj.id, ip: ctx.ip, detail: { name, public: isPublic, maxSizeMb, project: proj.slug } });
      await enqueue(tx, { organisationId: proj.organisationId, type: PROVISION_BUCKET_JOB_TYPE, payload: { bucketId: id } });
      return created!;
    }).catch((e: unknown) => {
      if (!isUniqueViolation(e)) throw e;
      throw new ApiException(apiError("conflict", { reason: "bucket_exists" }, { message: `This project already has a bucket named ${name}.`, hint: "Choose another name." }));
    });
    return one(ctx, row);
  });

  handle(routes.bucketsUpdate, async (ctx) => {
    const { db, clock } = ctx.deps;
    const { proj, principal } = await open(ctx);
    const row = await findBucket(ctx, proj.id);
    if (row.status !== "running" || !row.garageId) throw notRunning(row);
    const isPublic = ctx.body.public ?? row.public;
    const maxSizeMb = ctx.body.maxSizeMb === undefined ? row.maxSizeMb : ctx.body.maxSizeMb;
    const where = `${proj.slug}/${row.name}`;
    const [view] = await toBuckets(db, [row]);
    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would change the bucket ${where}.`,
        wouldDo: [
          ...(isPublic !== row.public ? [{ action: isPublic ? "make public" : "make private", target: where }] : []),
          ...(maxSizeMb !== row.maxSizeMb ? [{ action: "set size limit", target: where, detail: { maxSizeMb } }] : []),
        ],
        warnings: [...(isPublic && !row.public ? [bucketPublicWarning] : []), ...(isPublic !== row.public && view!.attachments.length ? [`The apps attached to it get or lose ${defaultBucketPrefix}_PUBLIC_URL from their next deploy.`] : [])],
      });
    }
    // Garage first: if it cannot be reached nothing has changed here either.
    try { await (await garageFor(ctx.deps)).configureBucket(row.garageId, { public: isPublic, maxSizeMb }); } catch (e) { throw storageFailure(e); }
    const [u] = await db.update(bucket).set({ public: isPublic, maxSizeMb, updatedAt: clock(), ...actorOf(principal) }).where(eq(bucket.id, row.id)).returning();
    await recordAudit(db, { by: principal, action: routeAuditAction.bucketsUpdate!, target: { type: "bucket", id: row.id }, organisationId: proj.organisationId, projectId: proj.id, ip: ctx.ip, detail: { name: row.name, public: isPublic, maxSizeMb, was: { public: row.public, maxSizeMb: row.maxSizeMb }, project: proj.slug } });
    return one(ctx, u!);
  });

  handle(routes.bucketsDelete, async (ctx) => {
    const { db, clock } = ctx.deps;
    const { proj, principal } = await open(ctx);
    const row = await findBucket(ctx, proj.id);
    if (row.status === "creating" && clock().getTime() - row.updatedAt.getTime() < BUSY_MS) throw notRunning(row);
    const [view] = await toBuckets(db, [row]);
    const apps = view!.attachments.map((a) => a.app);
    if (apps.length && !ctx.query.force) {
      throw new ApiException(apiError("conflict", { reason: "bucket_attached", apps }, {
        message: `The bucket ${row.name} is attached to ${apps.join(", ")}.`,
        hint: "Detach those apps first, or delete with force: they lose their storage variables from their next deploy and their access keys stop working at once.",
      }));
    }
    const where = `${proj.slug}/${row.name}`;
    // What would be lost, if the storage can say: asking never starts it.
    const usage = row.garageId ? await peekGarage(ctx.deps).then((o) => o?.usage(row.garageId!)).catch(() => undefined) : { objects: 0, bytes: 0 };
    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would delete the bucket ${where} and ${usage ? `its ${usage.objects} object(s), ${mib(usage.bytes)} MiB` : "every object in it"}.`,
        wouldDo: [
          ...view!.attachments.map((a) => ({ action: "delete access key", target: `${where} for ${a.app}`, detail: { accessKeyId: a.accessKeyId } })),
          { action: "delete objects", target: where, detail: { objects: usage?.objects ?? null, bytes: usage?.bytes ?? null } },
          { action: "delete bucket", target: where },
        ],
        warnings: [
          "This cannot be undone: every object is deleted, and there is no backup of it unless one was made.",
          ...(apps.length ? [`The attached apps (${apps.join(", ")}) lose their storage at once; their variables are gone from their next deploy.`] : []),
        ],
      });
    }
    const ops = row.garageId || apps.length ? await garageFor(ctx.deps).catch((e: unknown) => { throw storageFailure(e); }) : undefined;
    await removeBucketOutsideDatabase(db, ops, row);
    await db.transaction(async (tx) => {
      await tx.delete(bucket).where(eq(bucket.id, row.id)); // its attachments go with it
      await recordAudit(tx, { by: principal, action: routeAuditAction.bucketsDelete!, target: { type: "bucket", id: row.id }, organisationId: proj.organisationId, projectId: proj.id, ip: ctx.ip, detail: { name: row.name, public: row.public, objects: usage?.objects ?? null, bytes: usage?.bytes ?? null, apps, project: proj.slug } });
    });
    return { id: row.id as Bucket["id"], deleted: true as const };
  });

  // The file browser: the bucket must be running; the server's own key for it lists, deletes and signs.
  const liveBucket = async (ctx: Ctx<BucketRoute>, projectId: string) => {
    const row = await findBucket(ctx, projectId);
    if (row.status !== "running" || !row.garageId) throw notRunning(row);
    return { row, garageId: row.garageId };
  };
  const storage = (ctx: Ctx<BucketRoute>) => garageFor(ctx.deps).catch((e: unknown) => { throw storageFailure(e); });
  const viaStorage = <T>(p: Promise<T>) => p.catch((e: unknown) => { throw storageFailure(e); });
  const noObject = (key: string) => new ApiException(apiError("not_found", undefined, { message: `There is no object ${key} in this bucket.`, hint: "List the folder to see what is there." }));
  const objectKey = (key: string, where: "body" | "query") => {
    if (key.startsWith("/") || key.endsWith("/")) throw validationFailed([{ in: where, path: "key", message: "A key is a file's name and path: it does not start or end with a slash." }]);
    return key;
  };

  handle(routes.bucketsObjectsList, async (ctx) => {
    const { proj } = await open(ctx);
    const { row, garageId } = await liveBucket(ctx, proj.id);
    const { prefix, cursor, limit } = ctx.query;
    if (prefix && !prefix.endsWith("/")) throw validationFailed([{ in: "query", path: "prefix", message: "A folder ends in a slash." }]);
    const page = await viaStorage((await storage(ctx)).listObjects(garageId, row.alias, { prefix, limit, ...(cursor ? { cursor } : {}) }));
    return { prefix, folders: page.folders, items: page.objects, nextCursor: page.nextCursor };
  });

  /** An address signed with the server's key for this bucket, on the endpoint a browser reaches. */
  const signed = async (ctx: Ctx<BucketRoute>, row: BucketRow, garageId: string, method: "GET" | "PUT", key: string) => {
    const { db, config, clock } = ctx.deps;
    const endpoint = await s3EndpointFor(db, config, row.organisationId);
    if (!endpoint) throw new ApiException(apiError("conflict", { reason: "no_storage_address" }, { message: "The server's address is not one a storage name can be made from.", hint: "Set the server's public IPv4 address or its domain." }));
    const ops = await storage(ctx);
    const creds = await viaStorage(ops.platformCredentials(garageId));
    const now = clock();
    return { ops, url: { key, method, url: presignUrl(endpoint, creds, { method, path: `/${row.alias}/${key}`, expiresSeconds: objectUrlSeconds }, now), expiresAt: new Date(now.getTime() + objectUrlSeconds * 1000).toISOString() } };
  };

  handle(routes.bucketsObjectsDownload, async (ctx) => {
    const { proj } = await open(ctx);
    const { row, garageId } = await liveBucket(ctx, proj.id);
    const key = objectKey(ctx.query.key, "query");
    const { ops, url } = await signed(ctx, row, garageId, "GET", key);
    if (!(await viaStorage(ops.statObject(garageId, row.alias, key)))) throw noObject(key);
    return url;
  });

  handle(routes.bucketsObjectsUpload, async (ctx) => {
    const { db, config } = ctx.deps;
    const { proj, principal } = await open(ctx);
    const { row, garageId } = await liveBucket(ctx, proj.id);
    const key = objectKey(ctx.body.key, "body");
    const where = `${proj.slug}/${row.name}/${key}`;
    if (ctx.dryRun) {
      return ctx.plan({ summary: `Would make an address that uploads ${where}.`, wouldDo: [{ action: "sign upload address", target: where, detail: { validForSeconds: objectUrlSeconds } }], warnings: ["An object that already has this key is replaced.", ...(row.maxSizeMb ? [`The bucket's size limit (${row.maxSizeMb} MiB) still applies.`] : [])] });
    }
    const { ops, url } = await signed(ctx, row, garageId, "PUT", key);
    // The browser sends the file itself: the bucket's CORS rule must let the dashboard's address do so. Repeating it is cheap, and it covers buckets made before the rule held it.
    await syncCors(db, config, ops, row).catch(() => undefined);
    await recordAudit(db, { by: principal, action: routeAuditAction.bucketsObjectsUpload!, target: { type: "bucket", id: row.id }, organisationId: proj.organisationId, projectId: proj.id, ip: ctx.ip, detail: { name: row.name, key, project: proj.slug } });
    return url;
  });

  handle(routes.bucketsObjectsDelete, async (ctx) => {
    const { db } = ctx.deps;
    const { proj, principal } = await open(ctx);
    const { row, garageId } = await liveBucket(ctx, proj.id);
    const key = objectKey(ctx.body.key, "body");
    const ops = await storage(ctx);
    const found = await viaStorage(ops.statObject(garageId, row.alias, key));
    if (!found) throw noObject(key);
    const where = `${proj.slug}/${row.name}/${key}`;
    if (ctx.dryRun) {
      return ctx.plan({ summary: `Would delete the object ${where} (${mib(found.size)} MiB).`, wouldDo: [{ action: "delete object", target: where, detail: { bytes: found.size } }], warnings: ["This cannot be undone: there is no copy of the object unless a backup of the bucket was made."] });
    }
    await viaStorage(ops.deleteObject(garageId, row.alias, key));
    await recordAudit(db, { by: principal, action: routeAuditAction.bucketsObjectsDelete!, target: { type: "bucket", id: row.id }, organisationId: proj.organisationId, projectId: proj.id, ip: ctx.ip, detail: { name: row.name, key, bytes: found.size, project: proj.slug } });
    return { key, deleted: true as const };
  });

  handle(routes.bucketsAttach, async (ctx) => {
    const { db, key, clock, config } = ctx.deps;
    const { proj, principal } = await open(ctx);
    const row = await findBucket(ctx, proj.id);
    const theApp = await findApp(db, proj, ctx.body.app);
    const prefix = ctx.body.prefix ?? defaultBucketPrefix;
    if (row.status !== "running" || !row.garageId) throw notRunning(row);
    const mine = await db.select().from(bucketAttachment).where(eq(bucketAttachment.appId, theApp.id));
    if (mine.some((a) => a.bucketId === row.id)) {
      throw new ApiException(apiError("conflict", { reason: "bucket_already_attached" }, { message: `${row.name} is already attached to ${theApp.slug}.`, hint: "Detach it first to change the prefix." }));
    }
    if (mine.some((a) => a.prefix === prefix)) {
      throw new ApiException(apiError("conflict", { reason: "bucket_prefix_taken", prefix }, { message: `${theApp.slug} already gets ${prefix}_* variables from another bucket.`, hint: "Choose another prefix with --as, or detach the other bucket." }));
    }
    if (prefix.length > 30) throw validationFailed([{ in: "body", path: "prefix", message: "The prefix is too long." }]);
    const names = bucketVariables({ prefix, alias: row.alias, endpoint: "", accessKeyId: "", secret: "", public: row.public }, prefix === defaultBucketPrefix).map((v) => v.key);
    const where = `${proj.slug}/${row.name} to ${theApp.slug}`;
    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would attach ${where}.`,
        wouldDo: [
          { action: "create access key", target: where, detail: { permissions: "read and write on this bucket only" } },
          { action: "attach bucket", target: where, detail: { variables: names } },
          { action: "update CORS", target: `${proj.slug}/${row.name}`, detail: { allows: "the app's production and preview addresses and its custom domains" } },
        ],
        warnings: [bucketAttachNote, "A preview of the app uses the same bucket as production.", ...(row.public ? [bucketPublicWarning] : [])],
      });
    }
    let accessKeyId: string | undefined;
    const ops = await garageFor(ctx.deps).catch((e: unknown) => { throw storageFailure(e); });
    try {
      const k = await ops.createKey(`nd-${theApp.slug}-${row.alias.slice(3)}`);
      accessKeyId = k.accessKeyId;
      await ops.allowKey(row.garageId, k.accessKeyId);
      await db.transaction(async (tx) => {
        await tx.insert(bucketAttachment).values({ bucketId: row.id, appId: theApp.id, organisationId: proj.organisationId, prefix, accessKeyId: k.accessKeyId, secret: encrypt(k.secret, key), createdAt: clock() });
        await recordAudit(tx, { by: principal, action: routeAuditAction.bucketsAttach!, target: { type: "bucket", id: row.id }, organisationId: proj.organisationId, projectId: proj.id, ip: ctx.ip, detail: { name: row.name, app: theApp.slug, prefix, project: proj.slug } });
      });
    } catch (e) {
      if (accessKeyId) await ops.deleteKey(accessKeyId).catch(() => undefined); // no key outlives an attach that did not happen
      throw isUniqueViolation(e) ? new ApiException(apiError("conflict", { reason: "bucket_prefix_taken", prefix }, { message: `${theApp.slug} already gets ${prefix}_* variables.`, hint: "Choose another prefix." })) : storageFailure(e);
    }
    // The rule that lets the app's pages talk to the bucket from a browser. The attachment stands even if this fails: say so, and the next change repeats it.
    const corsNote = await syncCors(db, config, ops, row).then(() => "", (e: unknown) => ` The bucket's CORS rule could not be updated (${e instanceof Error ? e.message : "storage error"}); browser uploads from the app may be refused until the next attach or detach.`);
    const [view] = await toBuckets(db, [row]);
    return { bucket: view!, attachment: view!.attachments.find((a) => a.appId === theApp.id)! as BucketAttachment, variables: names, appliesOnNextDeploy: true as const, note: `${bucketAttachNote}${corsNote}` };
  });

  handle(routes.bucketsDetach, async (ctx) => {
    const { db, config } = ctx.deps;
    const { proj, principal } = await open(ctx);
    const row = await findBucket(ctx, proj.id);
    const theApp = await findApp(db, proj, ctx.params.app);
    const [att] = await db.select().from(bucketAttachment).where(and(eq(bucketAttachment.bucketId, row.id), eq(bucketAttachment.appId, theApp.id)));
    if (!att) throw new ApiException(apiError("not_found"));
    const where = `${proj.slug}/${row.name} from ${theApp.slug}`;
    if (ctx.dryRun) {
      return ctx.plan({ summary: `Would detach ${where}.`, wouldDo: [{ action: "delete access key", target: where, detail: { accessKeyId: att.accessKeyId } }, { action: "detach bucket", target: where }], warnings: [bucketAttachNote, "The objects stay in the bucket. The running version of the app loses access at once, because its key is deleted."] });
    }
    const ops = await garageFor(ctx.deps).catch((e: unknown) => { throw storageFailure(e); });
    try { await ops.deleteKey(att.accessKeyId); } catch (e) { throw storageFailure(e); }
    await db.transaction(async (tx) => {
      await tx.delete(bucketAttachment).where(and(eq(bucketAttachment.bucketId, row.id), eq(bucketAttachment.appId, theApp.id)));
      await recordAudit(tx, { by: principal, action: routeAuditAction.bucketsDetach!, target: { type: "bucket", id: row.id }, organisationId: proj.organisationId, projectId: proj.id, ip: ctx.ip, detail: { name: row.name, app: theApp.slug, prefix: att.prefix, project: proj.slug } });
    });
    await syncCors(db, config, ops, row).catch(() => undefined);
    return { id: row.id as Bucket["id"], appId: theApp.id as BucketAttachment["appId"], detached: true as const, appliesOnNextDeploy: true as const, note: bucketAttachNote };
  });
};
