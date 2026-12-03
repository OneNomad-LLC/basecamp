import type { TestProject } from "vitest/node";
import { startSharedPostgres } from "./apps/server/test/pg-global.ts";

/**
 * At the top of every run: says whether the slow tests are in it (so a green default run is not read as full
 * coverage) and starts the one Postgres every database test file shares (see apps/server/test/db.ts).
 * Returns the function that stops it.
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const full = ["1", "true"].includes(process.env.ND_SLOW_TESTS ?? "");
  console.log(
    full
      ? "\n[nomad-deploy] FULL run: slow tests included (ND_SLOW_TESTS is set).\n"
      : "\n[nomad-deploy] DEFAULT run: tests named [slow: set ND_SLOW_TESTS=1] are skipped (automatic-builder builds, the real install). Run them with ND_SLOW_TESTS=1.\n",
  );
  return startSharedPostgres(project);
}
