import { eq } from "drizzle-orm";
import { beforeEach, expect, it } from "vitest";
import type { DbOrTx } from "../src/db/client.ts";
import { server } from "../src/db/schema.ts";
import { environmentUrl } from "../src/projects/address.ts";
import { routeHostname } from "../src/proxy/address.ts";
import { seedDeployable } from "./deploy-seed.ts";
import { seedOrganisation, withTestDb } from "./db.ts";

// A7: an address that cannot be made is "no URL"; a database failure is not.
const t = withTestDb();
beforeEach(() => t.reset());
const config = { publicBaseUrl: "http://203.0.113.10" };

it("routeHostname lives beside autoAddress and gives the app's address", async () => {
  const org = await seedOrganisation(t.db);
  const s = await seedDeployable(t.db, org.id);
  expect(await routeHostname(t.db, { appId: s.app.id, environmentId: s.env.id })).toBe("web-proj.203-0-113-10.sslip.io");
});

it("environmentUrl is null when the server's address is a domain name (no automatic address)", async () => {
  const org = await seedOrganisation(t.db);
  const s = await seedDeployable(t.db, org.id);
  await t.db.update(server).set({ address: "deploy.example.com" }).where(eq(server.organisationId, org.id));
  expect(await environmentUrl(t.db, config, { appId: s.app.id, environmentId: s.env.id })).toBeNull();
});

it("environmentUrl is null when the app is gone", async () => {
  expect(await environmentUrl(t.db, config, { appId: "app_gone", environmentId: "env_gone" })).toBeNull();
});

it("environmentUrl does not turn a database failure into 'no URL'", async () => {
  const broken = { select: () => { throw new Error("Connection terminated unexpectedly"); } } as unknown as DbOrTx;
  await expect(environmentUrl(broken, config, { appId: "app_x", environmentId: "env_x" })).rejects.toThrow("Connection terminated");
});
