import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { errorFields } from "../logger.ts";
import * as schema from "./schema.ts";

export type Db = ReturnType<typeof createDb>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
/** Accept this when a function should run on the handle or inside a transaction. */
export type DbOrTx = Db | Tx;

/** One JSON line on stderr, the shape the server's logger writes. Only the safe fields of the error (see logger.ts). */
const logPoolError = (e: unknown): void => {
  console.error(JSON.stringify({ level: 50, time: Date.now(), msg: "An idle database connection failed; the pool replaces it.", ...errorFields(e) }));
};

/**
 * The connection string comes from the caller; this file reads no environment. A pool emits `error` when an idle
 * connection dies (Postgres restarting is the usual cause); with no listener Node treats that as an uncaught
 * exception and the whole server exits, so one is always attached.
 */
export function createDb(connectionString: string, onPoolError: (e: unknown) => void = logPoolError) {
  const db = drizzle(connectionString, { schema });
  db.$client.on("error", onPoolError);
  return db;
}

/** What a migration reports with RAISE NOTICE (the names 0022 changed) goes to stderr as a log line, so an upgrade's output lists it. */
const logNotice = (n: { message?: string }): void => {
  console.error(JSON.stringify({ level: 30, time: Date.now(), msg: n.message ?? "" }));
};

export async function migrateDb(db: Db): Promise<void> {
  db.$client.on("connect", (c) => { c.on("notice", logNotice); });
  await migrate(db, { migrationsFolder: fileURLToPath(new URL("./migrations", import.meta.url)) });
}

export async function closeDb(db: Db): Promise<void> {
  await db.$client.end();
}
