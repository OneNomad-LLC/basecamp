import { describe, expect, it } from "vitest";
import { render, needsReview } from "./third-party-licenses.ts";

describe("which licences need a look", () => {
  it("passes the permissive ones, alone or as a choice", () => {
    for (const ok of ["MIT", "ISC", "Apache-2.0", "BSD-3-Clause", "BlueOak-1.0.0", "Unlicense", "(MIT OR GPL-3.0-only)", "MIT AND BSD-2-Clause"]) expect(needsReview(ok), ok).toBe(false);
  });

  it("flags copyleft, a choice that is all copyleft, and a licence that is unknown", () => {
    for (const bad of ["GPL-3.0-only", "AGPL-3.0-or-later", "LGPL-2.1", "MPL-2.0", "(GPL-2.0-only OR MPL-2.0)", "MIT AND GPL-3.0-only", "UNLICENSED", "Unknown", ""]) expect(needsReview(bad), bad).toBe(true);
  });
});

describe("the licence file", () => {
  const dep = (name: string, license: string) => ({ name, version: "1.0.0", license });

  it("lists the published packages' dependencies, then the server's own, once each", () => {
    const text = render({
      "@onenomad/schema": [dep("zod", "MIT")],
      "@onenomad/cli": [dep("zod", "MIT"), dep("commander", "MIT")],
      "@onenomad/server": [dep("zod", "MIT"), dep("fastify", "MIT")],
    });
    expect(text).toContain("| zod | 1.0.0 | MIT |");
    expect(text.match(/\| zod \|/g)).toHaveLength(1);
    expect(text.split("## Further dependencies")[1]).toContain("| fastify |");
    expect(text.split("## Further dependencies")[1]).not.toContain("| commander |");
    expect(text).not.toContain("Fix it before releasing");
  });

  it("says so when a copyleft licence reaches a published package", () => {
    expect(render({ "@onenomad/sdk": [dep("bad", "GPL-3.0-only")] })).toContain("Fix it before releasing");
  });
});
