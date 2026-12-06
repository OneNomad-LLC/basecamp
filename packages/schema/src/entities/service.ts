import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { openEnum } from "../open-enum.ts";
import { actorSchema } from "./actor.ts";
import { idSchema, timestamp } from "./common.ts";
import { envVarSchema } from "./env-var.ts";

// A data service: a Postgres or a Redis (run as Valkey, its BSD-licensed fork, which speaks the same protocol) that belongs to the account and is attached to apps in any project.
// The kind is an open list: a new kind adds a value here and a provisioner on the server, nothing else in the contract.

export const serviceKinds = ["postgres", "redis"] as const;
export type ServiceKind = (typeof serviceKinds)[number];

/**
 * `creating`: being set up, or recreated after a change (memory, public access, restart).
 * `running`: its container is up and answering. `failed`: it could not be started, `statusReason` says why. `stopped`: reserved, nothing sets it yet.
 * `deleting`: its removal was started and has not finished; deleting again finishes it.
 */
export const serviceStatuses = ["creating", "running", "stopped", "failed", "deleting"] as const;
export type ServiceStatus = (typeof serviceStatuses)[number];

/** The Postgres majors offered (all in support). A service never changes its major by itself. */
export const postgresVersions = ["16", "17", "18"] as const;
export const defaultPostgresVersion = "18";
/**
 * The Postgres extensions a database can be created with: `vector` (pgvector) runs pgvector's image for the major and makes the extension in the app database.
 * Chosen at create time only: it cannot be added to or removed from a database that exists.
 */
export const postgresExtensions = ["vector"] as const;

/** The Redis kind runs Valkey 9 (`valkey/valkey`), which reports itself as Redis 7.2 to clients. One major is offered. */
export const redisVersions = ["9"] as const;
export const defaultRedisVersion = "9";
/** Redis's default memory limit; Postgres's is `serviceLimits.memoryDefaultMb`. */
export const redisMemoryDefaultMb = 128;

export const serviceLimits = { memoryMinMb: 128, memoryMaxMb: 16384, memoryDefaultMb: 256, perAccount: 50 } as const;

/** The sentence every attach and detach carries, as env variables do. */
export const serviceAttachNote = "This takes effect on the app's next deploy: the variable is added to (or removed from) the version that starts then. The running version is not touched.";
export const servicePublicWarning = "Anyone on the internet can now reach this database's port. It needs the password and TLS, but it is exposed: use a firewall if you can, and turn this off when you are done.";

const variableName = envVarSchema.shape.key;

/** Which of an app's environments a connection reaches. A preview of the app is an environment of its own. */
export const connectionEnvironments = ["production", "preview"] as const;
export type ConnectionEnvironment = (typeof connectionEnvironments)[number];
export const connectionEnvironmentsSchema = z.array(z.enum(connectionEnvironments)).min(1).max(2)
  .describe("Which environments of the app get the variables: `production`, `preview`, or both (the default).");
export const sensitiveSchema = z.boolean().describe("Whether the injected values are secrets (the default). A secret is never shown again in the dashboard or the API.");

/** A project a store is connected to: through at least one of its apps. */
export const storageProjectSchema = z.object({ id: idSchema(idPrefixes.project), slug: z.string(), name: z.string() }).meta({ id: "StorageProject" });
export type StorageProject = z.infer<typeof storageProjectSchema>;

export const serviceAttachmentSchema = z.object({
  appId: idSchema(idPrefixes.app),
  app: z.string().describe("The app's slug."),
  projectId: idSchema(idPrefixes.project).describe("The project the app is in."),
  project: z.string().describe("That project's slug."),
  variable: z.string().describe("The environment variable the connection string is injected as."),
  environments: connectionEnvironmentsSchema,
  sensitive: z.boolean(),
}).meta({ id: "ServiceAttachment" });
export type ServiceAttachment = z.infer<typeof serviceAttachmentSchema>;

export const serviceSchema = z.object({
  id: idSchema(idPrefixes.service),
  kind: openEnum(serviceKinds),
  name: z.string(),
  slug: z.string().describe("Unique in the account. It is also the host name apps use to reach the service on its private network."),
  version: z.string().describe("The major version, for example `18` (Postgres) or `9` (Redis, which runs Valkey 9)."),
  status: openEnum(serviceStatuses),
  statusReason: z.string().nullable().describe("Why it is `failed`; null otherwise."),
  memoryMb: z.number().int().describe("The container's memory limit."),
  extensions: z.array(openEnum(postgresExtensions)).describe("The Postgres extensions it was created with, for example `vector`; empty for a plain database and for Redis. Fixed for the database's life."),
  publicAccess: z.boolean().describe("Whether the database's port is published on the server (off by default)."),
  projects: z.array(storageProjectSchema).describe("The projects it is connected to: those with an app attached to it."),
  attachments: z.array(serviceAttachmentSchema),
  createdAt: timestamp,
  updatedAt: timestamp,
  updatedBy: actorSchema.describe("Who changed it last."),
}).meta({ id: "Service" });
export type Service = z.infer<typeof serviceSchema>;

export const serviceListSchema = z.object({ items: z.array(serviceSchema) }).meta({ id: "ServiceList" });

export const serviceConnectionSchema = z.object({
  host: z.string().describe("The host apps use on the private network: the service's slug."),
  port: z.number().int(),
  database: z.string().describe("Empty for Redis."),
  user: z.string().describe("`default` for Redis, whose one password belongs to its default user."),
  password: z.string(),
  url: z.string().describe("The connection string an attached app gets: `postgresql://user:password@host:5432/database`, or `redis://default:password@host:6379` for Redis. Works from inside the private network only."),
  publicUrl: z.string().nullable().describe("The connection string from outside, with `sslmode=require`; null while public access is off, and always null for Redis, which is never public."),
}).meta({ id: "ServiceConnection" });
export type ServiceConnection = z.infer<typeof serviceConnectionSchema>;

export const serviceDetailSchema = serviceSchema.extend({
  connection: serviceConnectionSchema.nullable().describe("Null unless the caller may read secrets (the owner, a project admin, or a token with `secrets:read`)."),
}).meta({ id: "ServiceDetail" });
export type ServiceDetail = z.infer<typeof serviceDetailSchema>;

const memoryMb = z.number().int().min(serviceLimits.memoryMinMb).max(serviceLimits.memoryMaxMb).describe(`The container's memory limit in MiB, ${serviceLimits.memoryMinMb} to ${serviceLimits.memoryMaxMb}. Default ${serviceLimits.memoryDefaultMb} (${redisMemoryDefaultMb} for Redis).`);

export const createServiceInputSchema = z.object({
  kind: z.enum(serviceKinds),
  name: z.string().trim().min(1).max(100),
  version: z.string().max(10).optional().describe("The major version: 16, 17 or 18 for Postgres (default 18); 9 for Redis (default 9)."),
  memoryMb: memoryMb.optional(),
  extensions: z.array(z.enum(postgresExtensions)).max(postgresExtensions.length).optional()
    .describe("Postgres only: extensions to create the database with. `vector` runs the pgvector image and makes the `vector` extension in the database. Cannot be added to or removed from the database later."),
}).meta({ id: "CreateServiceInput" });
export type CreateServiceInput = z.infer<typeof createServiceInputSchema>;

export const updateServiceInputSchema = z.object({ memoryMb }).meta({ id: "UpdateServiceInput" });

export const attachServiceInputSchema = z.object({
  app: z.string().min(1).max(100).describe("The app's slug or id, in the project the route names."),
  variable: variableName.optional().describe("The variable to inject. Default `DATABASE_URL` for Postgres, `REDIS_URL` for Redis."),
  environments: connectionEnvironmentsSchema.optional(),
  sensitive: sensitiveSchema.optional(),
}).meta({ id: "AttachServiceInput" });

/** Connecting from the account: the app can be in any project, so the project is named (unless the app is given by id). */
export const accountAttachServiceInputSchema = attachServiceInputSchema.extend({
  project: z.string().min(1).max(100).optional().describe("The project of the app (slug or id). Not needed when `app` is an id."),
}).meta({ id: "AccountAttachServiceInput" });

export const serviceAttachedSchema = z.object({
  service: serviceSchema,
  attachment: serviceAttachmentSchema,
  appliesOnNextDeploy: z.literal(true),
  note: z.string(),
}).meta({ id: "ServiceAttached" });

export const serviceDetachedSchema = z.object({
  id: idSchema(idPrefixes.service),
  appId: idSchema(idPrefixes.app),
  detached: z.literal(true),
  appliesOnNextDeploy: z.literal(true),
  note: z.string(),
}).meta({ id: "ServiceDetached" });

export const publicAccessInputSchema = z.object({ enabled: z.boolean() }).meta({ id: "ServicePublicAccessInput" });

export const servicePublicAccessSchema = z.object({
  service: serviceSchema,
  warning: z.string().nullable().describe("Set when public access is on."),
}).meta({ id: "ServicePublicAccess" });
