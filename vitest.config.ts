import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "packages/*/{src,test}/**/*.test.ts",
      "apps/*/{src,test}/**/*.test.ts",
      "e2e/**/*.test.ts",
    ],
    // Prints whether this is the default run or the full one (ND_SLOW_TESTS=1). The slow tests skip themselves: see apps/server/test/slow.ts.
    globalSetup: ["./vitest.global-setup.ts"],
    // Tests that start Postgres or Docker containers need room to pull and boot.
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
