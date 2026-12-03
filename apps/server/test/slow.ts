import { describe, it } from "vitest";

/**
 * The one switch for slow tests: builds with the automatic builder (Railpack inside BuildKit) and the real install.
 * Default `pnpm test` skips them and says so in each name; `CAMP_SLOW_TESTS=1 pnpm test` runs everything. CI sets it.
 */
export const slow = ["1", "true"].includes(process.env.CAMP_SLOW_TESTS ?? "");

const tag = (name: string) => `[slow: set CAMP_SLOW_TESTS=1] ${name}`;

/** `it` that only runs with CAMP_SLOW_TESTS=1. Otherwise it shows as skipped, with the switch in its name. */
export const slowIt = (name: string, fn: () => Promise<void> | void, timeout?: number) =>
  it.skipIf(!slow)(tag(name), fn, timeout);

/** `describe` that only runs with CAMP_SLOW_TESTS=1. */
export const slowDescribe = (name: string, fn: () => void) => describe.skipIf(!slow)(tag(name), fn);
