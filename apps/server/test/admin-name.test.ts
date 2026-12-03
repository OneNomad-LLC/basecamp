import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { brand } from "@nomad-deploy/schema/brand";

// The shell wrapper cannot import the constant, so this reads both and fails when they differ.
describe("the admin command's name", () => {
  it("is the name of the install wrapper file and the one the wrapper prints in its own messages", () => {
    const wrapper = readFileSync(new URL(`../../../install/${brand.adminCommand}`, import.meta.url), "utf8");
    expect(wrapper).toContain(`# ${brand.adminCommand}: run the server-only admin command`);
    expect(wrapper).toContain(`echo "${brand.adminCommand}: Docker is not installed`);
    expect(wrapper).toContain(`echo "${brand.adminCommand}: the server container`);
  });
});
