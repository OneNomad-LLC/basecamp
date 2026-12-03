import { expect, test } from "vitest";
import { schemaPackage } from "@nomad-deploy/schema/placeholder";

test("workspace subpath exports resolve and the runner works", () => {
  expect(schemaPackage).toBe("@nomad-deploy/schema");
});
