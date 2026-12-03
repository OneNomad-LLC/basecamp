import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import * as schema from "./schema.ts";

export type Db = ReturnType<typeof createDb>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
/** Accept this when a function should run on the handle or inside a transaction. */
export type DbOrTx = Db | Tx;

/** The connection string comes from the caller; this file reads no environment. */
export function createDb(connectionString: string) {
  return drizzle(connectionString, { schema });
}

export async function migrateDb(db: Db): Promise<void> {
  await migrate(db, { migrationsFolder: fileURLToPath(new URL("./migrations", import.meta.url)) });
}

export async function closeDb(db: Db): Promise<void> {
  await db.$client.end();
}
