import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { TestProject } from "vitest/node";
import { TEMPLATE_DB } from "./pg-template.ts";
import { closeDb, createDb, migrateDb } from "../src/db/client.ts";

// Pinned to the major version the install script will run.
const POSTGRES_IMAGE = "postgres:17.6-alpine";

/**
 * One Postgres for the whole run, started by vitest's global setup (see vitest.global-setup.ts). It is migrated once into
 * a template database; apps/server/test/db.ts copies that template into a fresh database for each test file.
 * Testcontainers removes the container when the run ends, or through its reaper if the run is killed.
 * Returns the function that stops it.
 */
export async function startSharedPostgres(project: TestProject): Promise<() => Promise<void>> {
  const container = await new PostgreSqlContainer(POSTGRES_IMAGE)
    // Every file holds a few pools open at once; the default of 100 connections is too few for 15 files. No fsync: the data is throwaway.
    .withCommand(["-c", "max_connections=1000", "-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off"])
    .start();
  const adminUrl = container.getConnectionUri(); // the `test` database; `postgres` exists too
  // 127.0.0.1, not `localhost`: Node tries ::1 and 127.0.0.1 for the name, and one connection reset on connect (ECONNRESET) was seen under load; one address removes the dual-stack path (a precaution, not a proven fix).
  const at = (database: string) => {
    const u = new URL(adminUrl);
    if (u.hostname === "localhost") u.hostname = "127.0.0.1";
    u.pathname = `/${database}`;
    return u.toString();
  };

  const admin = createDb(at("postgres"));
  await admin.$client.query(`create database ${TEMPLATE_DB}`);
  await closeDb(admin);
  const template = createDb(at(TEMPLATE_DB));
  await migrateDb(template);
  await closeDb(template); // a template cannot be copied while anything is connected to it

  project.provide("pgAdminUrl", at("postgres"));
  return async () => { await container.stop(); };
}
