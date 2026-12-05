import { defineConfig } from "vitest/config";

/**
 * Test files that build images or run containers on the Docker daemon (builds, deploys, the proxy, installer runs,
 * the end-to-end stack). They are slow and heavy, and a dozen at once starve each other: a tiny build took longer
 * than its limit, a container did not start in time, a Postgres did not answer. They run in their own project with a
 * few workers (below); every other file runs with the default parallelism. A new test that builds or runs
 * containers beyond a throwaway Postgres belongs here.
 */
const containerTests = [
  "apps/server/src/build/build.job.test.ts",
  "apps/server/src/build/plan.test.ts",
  "apps/server/src/deploy/deploy.job.test.ts",
  "apps/server/src/deploy/next-cache.test.ts",
  "apps/server/src/deploy/retention.test.ts",
  "apps/server/src/proxy/caddy.accesslog.test.ts",
  "apps/server/src/proxy/caddy.insights.test.ts",
  "apps/server/src/proxy/caddy.rollout.test.ts",
  "apps/server/src/rollout/rollout.test.ts",
  "apps/server/src/proxy/caddy.skew.test.ts",
  "apps/server/src/deploy/rollback.test.ts",
  "apps/server/test/apps.test.ts",
  "apps/server/test/build-limits.test.ts",
  "apps/server/test/builder-confinement.test.ts",
  "apps/server/test/package-managers.test.ts",
  "apps/server/test/cron.scheduler.test.ts",
  "apps/server/test/deployments.e2e.test.ts",
  "apps/server/test/docker/docker.test.ts",
  "apps/server/test/insights.browser.test.ts",
  "apps/server/test/install.dryrun.test.ts",
  "apps/server/test/install.upgrade.test.ts",
  "apps/server/test/measure-memory.test.ts",
  "apps/server/test/next-caches.e2e.test.ts",
  "apps/server/test/notify.monitor.test.ts",
  "apps/server/test/next-skew.e2e.test.ts",
  "apps/server/test/previews.e2e.test.ts",
  "apps/server/test/services.e2e.test.ts",
  "apps/server/test/projects.test.ts",
  "apps/server/test/start-prune.test.ts",
  "apps/server/test/sweep.test.ts",
  "apps/server/test/teardown.test.ts",
  "apps/server/test/usage.sampler.test.ts",
];

/**
 * Test files that install a whole stack, or use the one real storage container (Garage runs under a fixed name, as on a
 * real server). Two of them at once on one Docker daemon interfere: one's clean-up removes the other's storage
 * container or server image. They run one at a time, after the container tests.
 */
const stackTests = [
  "apps/server/test/install.e2e.test.ts",
  "apps/server/test/install.domain.e2e.test.ts",
  "apps/server/test/upgrade.e2e.test.ts",
  "apps/server/test/backups.e2e.test.ts",
  "apps/server/test/bucket-objects.e2e.test.ts",
  "apps/server/test/buckets.e2e.test.ts",
  "apps/server/test/garage-backup.e2e.test.ts",
  "apps/server/test/restore.e2e.test.ts",
  "e2e/core-loop.test.ts",
  "e2e/mcp.test.ts",
  "e2e/phase-2.test.ts",
  "e2e/phase-5.test.ts",
  "e2e/phase-6.test.ts",
  "e2e/phase-7.test.ts",
];

/** How many container test files run at once. */
const CONTAINER_WORKERS = 3;

export default defineConfig({
  test: {
    // Prints whether this is the default run or the full one (CAMP_SLOW_TESTS=1), starts the one shared Postgres and
    // removes containers an earlier, interrupted run left behind.
    globalSetup: ["./vitest.global-setup.ts"],
    projects: [
      {
        extends: true,
        test: {
          name: "fast",
          sequence: { groupOrder: 1 },
          include: ["packages/*/{src,test}/**/*.test.ts", "apps/*/{src,test}/**/*.test.ts", "e2e/**/*.test.ts", "scripts/**/*.test.ts"],
          exclude: ["**/node_modules/**", ...containerTests, ...stackTests],
        },
      },
      {
        extends: true,
        test: { name: "containers", include: containerTests, maxWorkers: CONTAINER_WORKERS, sequence: { groupOrder: 2 } },
      },
      {
        extends: true,
        test: { name: "stacks", include: stackTests, maxWorkers: 1, sequence: { groupOrder: 3 } },
      },
    ],
    // A ceiling for a test that hangs, not an expectation of speed: a loaded machine takes many times longer.
    testTimeout: 120_000,
    hookTimeout: 180_000,
  },
});
