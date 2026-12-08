import { idSchema } from "@onenomad/schema/entities/common";
import { bucketSchema } from "@onenomad/schema/entities/bucket";
import { postgresExtensions, serviceSchema } from "@onenomad/schema/entities/service";
import { idPrefixes } from "@onenomad/schema/ids";
import { z } from "zod";
import { project, storageApp, appProject, connectionEnvironments, connectionSensitive, limit, cursor, tool, written, read, dry, plural, more, dropUndefined, type ToolDef } from "./kit.ts";

// Databases (Postgres, Redis), their backups, and buckets.
export const storageTools: ToolDef[] = [
    tool({
      name: "list_databases", title: "List databases", ops: ["storageList"], output: z.object({ items: z.array(serviceSchema) }), input: z.object({ project: project.optional().describe("Only the databases connected to this project. Leave out for the whole account.") }),
      description: "List the account's databases (Postgres and Redis, which runs Valkey), each with its kind, version, status (`creating`, `running`, `failed` with `statusReason`), memory and the projects and apps it is connected to. The owner sees all of them, anyone else those connected to their projects. Never shows a password: use get_database for the connection.",
      run: async (a, { client, signal }) => {
        const { services } = await client.storageList({ query: dropUndefined({ project: a.project }), signal });
        return read({ items: services }, `${plural(services.length, "database")}.${services.map((s) => `\n${s.slug} (${s.kind} ${s.version}): ${s.status}${s.statusReason ? `, ${s.statusReason}` : ""}, ${s.memoryMb} MiB${s.attachments.length ? `, connected to ${s.attachments.map((x) => `${x.project}/${x.app} as ${x.variable}`).join(", ")}` : ""}`).join("")}`);
      },
    }),
    tool({
      name: "create_database", title: "Create a database", ops: ["storageServicesCreate"],
      input: z.object({
        kind: z.enum(["postgres", "redis"]).describe("`postgres`, or `redis` (runs Valkey 9, same protocol)."), name: z.string().min(1).max(100).describe("What to call it; the slug made from it is also its host name on the private network."),
        version: z.string().optional().describe("The major: 16, 17 or 18 for Postgres (default 18); 9 for Redis."), memory_mb: z.number().int().min(128).max(16384).optional().describe("Memory limit in MiB. Default 256 (Redis 128)."),
        extensions: z.array(z.enum(postgresExtensions)).max(1).optional().describe("Postgres only: `[\"vector\"]` runs the pgvector image and makes the `vector` extension in the database. Fixed at creation: it cannot be added or removed later."),
      }),
      description: "Create a database in its own container on a private network, with a generated password; it is not reachable from the internet. Returns at once with status `creating`: poll get_database until `running` (a `failed` one says why). Needs the owner and the `deploy` scope. Then attach_database gives an app its connection string.",
      run: async (a, { client, signal }) => written(
        await client.storageServicesCreate({ body: dropUndefined({ kind: a.kind, name: a.name, version: a.version, memoryMb: a.memory_mb, extensions: a.extensions }), dryRun: dry(a), signal }),
        (s) => `Creating ${s.slug} (${s.kind} ${s.version}${s.extensions.length > 0 ? ` with ${s.extensions.join(", ")}` : ""}): ${s.status}. Poll get_database until it is running.`),
    }),
    tool({
      name: "get_database", title: "Get a database", ops: ["storageServicesGet"], input: z.object({ database: z.string().min(1).describe("The database's slug or id (`svc_...`).") }),
      description: "One database: status, memory, public access, the projects and apps it is connected to and `connection` (host, port, user, password, the connection string). The connection is non-null only if these credentials may read secrets (the owner, a project admin of a connected project, or a token with `secrets:read`); for anyone else it is null. The password is in the structured result only, never in the text.",
      run: async (a, { client, signal }) => {
        const s = await client.storageServicesGet({ params: { service: a.database }, signal });
        return read(s, `${s.slug} (${s.kind} ${s.version}) is ${s.status}${s.statusReason ? `: ${s.statusReason}` : ""}. ${s.memoryMb} MiB, public access ${s.publicAccess ? "on" : "off"}. ${s.connection ? `Connection: see \`connection\` (host ${s.connection.host}, port ${s.connection.port}).` : "Connection details are hidden from these credentials."}`);
      },
    }),
    tool({
      name: "attach_database", title: "Connect a database to an app", ops: ["storageServicesAttach"],
      input: z.object({
        database: z.string().min(1).describe("The database's slug or id."), app: storageApp, project: appProject,
        variable: z.string().optional().describe("The variable to inject. Default `DATABASE_URL` (Postgres) or `REDIS_URL` (Redis)."), environments: connectionEnvironments, sensitive: connectionSensitive,
      }),
      description: "Connect a database to an app in any project: the connection string is injected as a secret variable (unless `sensitive` is false), from the app's next deploy, into the environments named (both by default; a preview shares the production database in this version). Redeploy the app afterwards. Needs the developer role on the app's project and the `deploy` scope; anyone but the owner connects only one already connected to a project they belong to.",
      run: async (a, { client, signal }) => written(
        await client.storageServicesAttach({ params: { service: a.database }, body: dropUndefined({ app: a.app, project: a.project, variable: a.variable, environments: a.environments, sensitive: a.sensitive }), dryRun: dry(a), signal }),
        (r) => `Connected ${r.service.slug} to ${r.attachment.project}/${r.attachment.app} as ${r.attachment.variable}. ${r.note}`),
    }),
    tool({
      name: "detach_database", title: "Disconnect a database from an app", ops: ["storageServicesDetach"], destructive: true, idempotent: true,
      input: z.object({ database: z.string().min(1).describe("The database's slug or id."), app: storageApp, project: appProject }),
      description: "Take the connection string away from an app, from its next deploy. The data stays in the database. Call with `dry_run: true` first. Needs the developer role on the app's project and the `deploy` scope.",
      run: async (a, { client, signal }) => written(await client.storageServicesDetach({ params: { service: a.database, app: a.app }, ...(a.project && { query: { project: a.project } }), dryRun: dry(a), signal }), (r) => `Detached from ${a.app}. ${r.note}`),
    }),
    tool({
      name: "delete_database", title: "Delete a database", ops: ["storageServicesDelete"], destructive: true, idempotent: true,
      input: z.object({ database: z.string().min(1).describe("The database's slug or id.") }),
      description: "Delete a database: its container, its volume and every row in it, and its connections. Cannot be undone. Needs the owner and the `delete` scope. Call with `dry_run: true` first, and list_backups to see whether a backup exists.",
      run: async (a, { client, signal }) => written(await client.storageServicesDelete({ params: { service: a.database }, dryRun: dry(a), signal }), (r) => `Deleted ${r.id}.`),
    }),
    tool({
      name: "restart_database", title: "Restart a database", ops: ["storageServicesRestart"],
      input: z.object({ database: z.string().min(1).describe("The database's slug or id.") }),
      description: "Recreate the database's container on the same volume. Connections drop for a few seconds and the status is `creating` until it answers again: poll get_database. Needs the owner and the `deploy` scope.",
      run: async (a, { client, signal }) => written(await client.storageServicesRestart({ params: { service: a.database }, dryRun: dry(a), signal }), (s) => `Restarting ${s.slug}: ${s.status}.`),
    }),
    tool({
      name: "list_backups", title: "List backups", ops: ["backupsList"],
      input: z.object({
        limit, cursor, kind: z.enum(["platform", "service"]).optional().describe("`platform` (the server's own database) or `service` (a database)."), database: z.string().optional().describe("Only this database's backups: its id (`svc_...`)."),
        status: z.enum(["running", "succeeded", "failed"]).optional(),
      }),
      description: "List backups, newest first: target, status, size, when, and whether the copy off the server worked (`remote.status`). Postgres databases and the server's own database are backed up daily; Redis is not dumped. Owner only. Returns `{ items, nextCursor }`.",
      run: async (a, { client, signal }) => {
        const p = await client.backupsList({ query: dropUndefined({ limit: a.limit, cursor: a.cursor, kind: a.kind, service: a.database, status: a.status }), signal });
        return read(p, `${plural(p.items.length, "backup")}.${p.items.map((b) => `\n${b.id} ${b.target} ${b.startedAt} ${b.status}${b.sizeBytes !== null ? ` ${b.sizeBytes} bytes` : ""}, copy off the server: ${b.remote.status}${b.error ? `, ${b.error}` : ""}`).join("")}${more(p)}`);
      },
    }),
    tool({
      name: "run_backup", title: "Back up now", ops: ["backupsRun"], input: z.object({ target: z.string().optional().describe("`platform`, or a database by its name. Leave out for all of them.") }),
      description: "Take a backup now: the server's own database and every Postgres database, or one target. Returns at once with the backups `running`: poll list_backups until each is `succeeded` or `failed`. Owner only.",
      run: async (a, { client, signal }) => written(await client.backupsRun({ body: dropUndefined({ target: a.target }), dryRun: dry(a), signal }), (r) => `Started ${plural(r.items.length, "backup")}: ${r.items.map((b) => b.id).join(", ")}. Poll list_backups.`),
    }),
    tool({
      name: "restore_database", title: "Restore a database from a backup", ops: ["storageServicesRestore"], destructive: true,
      input: z.object({ database: z.string().min(1).describe("The database's slug or id."), backup_id: idSchema(idPrefixes.backup).describe("One of this database's own backups (`bak_...`), from list_backups.") }),
      description: "Replace what a Postgres database holds with one of its backups, in one transaction (if it fails, nothing changes). Anything written since the backup is lost for the tables the backup has. Connected apps keep running. Needs the owner or a project admin of a connected project, and the `delete` scope. Call with `dry_run: true` first: it refuses a backup that cannot be restored and says what is replaced.",
      run: async (a, { client, signal }) => written(await client.storageServicesRestore({ params: { service: a.database }, body: { backup: a.backup_id }, dryRun: dry(a), signal }), (r) => `Restored ${a.database} from ${r.backup} in ${r.durationMs} ms. ${r.note}`),
    }),
    tool({
      name: "list_buckets", title: "List buckets", ops: ["storageList"], output: z.object({ items: z.array(bucketSchema) }), input: z.object({ project: project.optional().describe("Only the buckets connected to this project. Leave out for the whole account.") }),
      description: "List the account's buckets (S3-compatible object storage), each public or private, with its size limit, status and the projects and apps it is connected to. The owner sees all of them, anyone else those connected to their projects. Never shows access keys.",
      run: async (a, { client, signal }) => {
        const { buckets } = await client.storageList({ query: dropUndefined({ project: a.project }), signal });
        return read({ items: buckets }, `${plural(buckets.length, "bucket")}.${buckets.map((b) => `\n${b.name}: ${b.public ? "public" : "private"}, ${b.status}${b.statusReason ? ` (${b.statusReason})` : ""}, ${b.maxSizeMb === null ? "no size limit" : `${b.maxSizeMb} MiB limit`}${b.attachments.length ? `, connected to ${b.attachments.map((x) => `${x.project}/${x.app}`).join(", ")}` : ""}`).join("")}`);
      },
    }),
    tool({
      name: "create_bucket", title: "Create a bucket", ops: ["storageBucketsCreate"],
      input: z.object({ name: z.string().min(1).max(40).describe("Lowercase letters, digits and dashes. Unique in the account."), public: z.boolean().optional().describe("Default false. Public means every object is readable by anyone who knows its address."), max_size_mb: z.number().int().min(1).optional().describe("A size limit in MiB. Default none.") }),
      description: "Create a bucket, private unless `public`. Returns at once with status `creating` (the first bucket on a server also starts the storage, which takes longer): poll list_buckets until `running`. Needs the owner and the `deploy` scope. Then attach_bucket gives an app its `S3_*` variables.",
      run: async (a, { client, signal }) => written(await client.storageBucketsCreate({ body: dropUndefined({ name: a.name, public: a.public, maxSizeMb: a.max_size_mb }), dryRun: dry(a), signal }), (b) => `Creating ${b.name}: ${b.status}. Poll list_buckets until it is running.`),
    }),
    tool({
      name: "attach_bucket", title: "Connect a bucket to an app", ops: ["storageBucketsAttach"],
      input: z.object({
        bucket: z.string().min(1).describe("The bucket's name or id (`bkt_...`)."), app: storageApp, project: appProject,
        prefix: z.string().optional().describe("What the variables start with, capital letters. Default `S3`."), environments: connectionEnvironments, sensitive: connectionSensitive,
      }),
      description: "Connect a bucket to an app in any project: give the app its own access key for the bucket and the variables `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` (and `S3_FORCE_PATH_STYLE`, `S3_PUBLIC_URL`) from the app's next deploy, and allow the app's addresses in the bucket's CORS rule. Redeploy the app afterwards. Needs the developer role on the app's project and the `deploy` scope; anyone but the owner connects only one already connected to a project they belong to.",
      run: async (a, { client, signal }) => written(
        await client.storageBucketsAttach({ params: { bucket: a.bucket }, body: dropUndefined({ app: a.app, project: a.project, prefix: a.prefix, environments: a.environments, sensitive: a.sensitive }), dryRun: dry(a), signal }),
        (r) => `Connected ${r.bucket.name} to ${r.attachment.project}/${r.attachment.app}: ${r.variables.join(", ")}. ${r.note}`),
    }),
    tool({
      name: "detach_bucket", title: "Disconnect a bucket from an app", ops: ["storageBucketsDetach"], destructive: true, idempotent: true,
      input: z.object({ bucket: z.string().min(1).describe("The bucket's name or id."), app: storageApp, project: appProject }),
      description: "Delete the app's access key for the bucket (the running app loses access at once) and remove its variables from the next deploy. The objects stay. Call with `dry_run: true` first. Needs the developer role on the app's project and the `deploy` scope.",
      run: async (a, { client, signal }) => written(await client.storageBucketsDetach({ params: { bucket: a.bucket, app: a.app }, ...(a.project && { query: { project: a.project } }), dryRun: dry(a), signal }), (r) => `Detached from ${a.app}. ${r.note}`),
    }),
    tool({
      name: "delete_bucket", title: "Delete a bucket", ops: ["storageBucketsDelete"], destructive: true, idempotent: true,
      input: z.object({ bucket: z.string().min(1).describe("The bucket's name or id."), force: z.boolean().optional().describe("Delete even though apps are connected: they lose their storage.") }),
      description: "Delete a bucket and every object in it. Cannot be undone, and there is no backup of the objects unless one was made. Refused while apps are connected unless `force`. Needs the owner and the `delete` scope. Call with `dry_run: true` first: it says how many objects and how much data would be lost.",
      run: async (a, { client, signal }) => written(await client.storageBucketsDelete({ params: { bucket: a.bucket }, query: dropUndefined({ force: a.force }), dryRun: dry(a), signal }), (r) => `Deleted ${r.id}.`),
    }),
    tool({
      name: "list_objects", title: "List the objects in a bucket", ops: ["storageBucketsObjectsList"],
      input: z.object({ bucket: z.string().min(1).describe("The bucket's name or id."), prefix: z.string().optional().describe("The folder to list: empty for the top, else ending in `/`."), limit: z.number().int().min(1).max(1000).optional().describe("How many entries, 1 to 1000. Default 100."), cursor }),
      description: "List one folder level of a bucket: `folders` (prefixes ending in `/`) and `items` (key, size, last modified), in key order, a page at a time. Needs the bucket running. Returns `{ prefix, folders, items, nextCursor }`.",
      run: async (a, { client, signal }) => {
        const l = await client.storageBucketsObjectsList({ params: { bucket: a.bucket }, query: dropUndefined({ prefix: a.prefix ?? "", limit: a.limit, cursor: a.cursor }), signal });
        return read(l, `${plural(l.folders.length, "folder")} and ${plural(l.items.length, "object")} under "${l.prefix}".${l.folders.map((f) => `\n${f}`).join("")}${l.items.map((o) => `\n${o.key} ${o.size} bytes`).join("")}${more(l)}`);
      },
    }),
];
