import type { TestProject } from "vitest/node";
import { startSharedPostgres } from "./apps/server/test/pg-global.ts";
import { sweepTestLeftovers } from "./apps/server/test/sweep.ts";

/**
 * At the top of every run: says whether the slow tests are in it (so a green default run is not read as full
 * coverage), removes what an earlier interrupted run left on the Docker daemon, and starts the one Postgres every
 * database test file shares (see apps/server/test/db.ts). Returns the function that stops it.
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const full = ["1", "true"].includes(process.env.CAMP_SLOW_TESTS ?? "");
  console.log(
    full
      ? "\n[nomad-deploy] FULL run: slow tests included (CAMP_SLOW_TESTS is set).\n"
      : "\n[nomad-deploy] DEFAULT run: tests named [slow: set CAMP_SLOW_TESTS=1] are skipped (automatic-builder builds, the real install). Run them with CAMP_SLOW_TESTS=1.\n",
  );

  // Containers and networks the tests create carry this run's id (see testRunLabels), so a later run can tell them from anything else.
  process.env.CAMP_TEST_RUN = String(process.pid);
  const swept = await sweepTestLeftovers();
  if (swept.containers || swept.networks) {
    console.log(`[nomad-deploy] Removed ${swept.containers} container(s) and ${swept.networks} network(s) left by an earlier test run.`);
  }
  return startSharedPostgres(project);
}
