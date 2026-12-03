/** The migrated database every test file's own database is copied from (see pg-global.ts and db.ts). */
export const TEMPLATE_DB = "nd_template";

declare module "vitest" {
  export interface ProvidedContext {
    /** Connection string to the shared Postgres's `postgres` database, for CREATE and DROP DATABASE. */
    pgAdminUrl: string;
  }
}
