import type { RunServiceContainerOptions } from "../docker/services.ts";
import { postgres } from "./postgres.ts";
import { redis } from "./redis.ts";

/** What a kind of data service stores encrypted: strings by name. Postgres keeps `database`, `user`, `password`, `tlsCert` and `tlsKey`. */
export type Credentials = Record<string, string>;

/** What a provisioner is told about the service it starts. */
export interface ProvisionInput {
  id: string;
  slug: string;
  version: string;
  memoryMb: number;
  credentials: Credentials;
  /** The extensions it was created with (Postgres: `vector`); empty for most. */
  extensions: readonly string[];
  /** The service network's IPv4 range, which the kind may use to tell the private network from the outside. */
  network: { subnet: string; gateway: string };
  /** The published host port while public access is on. */
  hostPort?: number;
}

/**
 * One data kind. Adding a kind (Redis was the second) is one entry in `kinds` below plus its name in the contract's `serviceKinds`:
 * the routes, attachments, injection, teardown and the job are the same for every kind.
 */
export interface ServiceKind {
  versions: readonly string[];
  defaultVersion: string;
  /** The variable an attachment injects unless one is chosen. */
  defaultVariable: string;
  port: number;
  /** The memory limit in MiB when the owner gives none. */
  defaultMemoryMb: number;
  /** The extensions it may be created with; none when unset. */
  extensions?: readonly string[];
  /** Set when the kind's port is never published: turning public access on refuses, with this as the reason. */
  neverPublic?: string;
  /** Fresh credentials for a new service. */
  newCredentials(): Credentials;
  /** The container to run: image, settings, mounts and the health check. */
  container(input: ProvisionInput): RunServiceContainerOptions;
  /** The connection string. `host`/`port` are the private ones, or the server's and the published port for `external`. */
  connectionUrl(credentials: Credentials, host: string, port: number, external: boolean): string;
}

export const kinds: Record<string, ServiceKind> = { postgres, redis };
