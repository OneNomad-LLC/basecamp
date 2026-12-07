import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as details from "@onenomad/schema/error-details";

// Every `reason: "..."` the server writes in an error detail is in the registry (the types already enforce it where
// `apiError` is called; this catches one that got in through a cast or a spread).
const known = new Set<string>([
  ...details.forbiddenReasons, ...details.conflictReasons, ...details.notFoundReasons, ...details.validationReasons,
  ...details.rollbackReasons, ...details.uploadUnsafeReasons,
  // Not error details: a reason in a stream's `end` event.
  "finished", "failed", "cancelled",
  // Not error details: a flag evaluation's reason (packages/schema/src/flags/evaluate.ts).
  "error",
  // Not error details: the on-demand TLS ask endpoint's answer to Caddy (apps/server/src/domains/ask.ts).
  "outside", "limit",
]);

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return n === "static" || n === "migrations" ? [] : sources(p);
    return n.endsWith(".ts") && !n.endsWith(".test.ts") ? [p] : [];
  });
}

describe("error reasons", () => {
  it("are all listed in the schema registry", () => {
    const src = join(import.meta.dirname, "..", "src");
    const found: string[] = [];
    for (const file of sources(src)) {
      for (const m of readFileSync(file, "utf8").matchAll(/\breason:\s*"([a-z_]+)"/g)) found.push(`${m[1]} (${file.slice(src.length + 1)})`);
    }
    expect(found.length).toBeGreaterThan(10);
    const unknown = found.filter((f) => !known.has(f.split(" ")[0]!));
    expect(unknown).toEqual([]);
  });
});
