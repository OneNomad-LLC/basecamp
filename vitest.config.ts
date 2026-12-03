import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "packages/*/{src,test}/**/*.test.ts",
      "apps/*/{src,test}/**/*.test.ts",
    ],
    // Tests that start Postgres or Docker containers need room to pull and boot.
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
