import { eq } from "drizzle-orm";
import { beforeEach, expect, it } from "vitest";
import type { DbOrTx } from "../src/db/client.ts";
import { server } from "../src/db/schema.ts";
import { environmentUrl, urlFor } from "../src/projects/address.ts";
import { routeHostname } from "../src/proxy/address.ts";
import { setHttpsReady } from "../src/proxy/certs.ts";
import { seedDeployable } from "./deploy-seed.ts";
import { seedOrganisation, withTestDb } from "./db.ts";

// A7: an address that cannot be made is "no URL"; a database failure is not.
const t = withTestDb();
beforeEach(() => t.reset());
const config = { appsDomain: null };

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

// Task 1.49: a server with a domain.
it("on a server with a domain, an app's address is one label below the domain, over https, with the same label as in IP mode", async () => {
  const org = await seedOrganisation(t.db);
  const s = await seedDeployable(t.db, org.id);
  const ipForm = await routeHostname(t.db, { appId: s.app.id, environmentId: s.env.id });
  await t.db.update(server).set({ address: "203.0.113.10", wildcardDomain: "basecamp.example.com" }).where(eq(server.organisationId, org.id));
  const host = await routeHostname(t.db, { appId: s.app.id, environmentId: s.env.id });
  expect(host).toBe("web-proj.basecamp.example.com");
  expect(host.split(".")[0]).toBe(ipForm.split(".")[0]);
  expect(await environmentUrl(t.db, { appsDomain: "basecamp.example.com" }, { appId: s.app.id, environmentId: s.env.id })).toBe("https://web-proj.basecamp.example.com");
  // The mode decides the scheme, and nothing about the public URL does.
  expect(await environmentUrl(t.db, { appsDomain: null }, { appId: s.app.id, environmentId: s.env.id })).toBe("http://web-proj.basecamp.example.com");
});

// Task 2.13: IP mode with HTTPS. The address is https only while the name has a certificate; http answers on it before.
it("with HTTPS in IP mode, an app's address is http until its certificate is in, https after, and http again if it lapses", async () => {
  const org = await seedOrganisation(t.db);
  const s = await seedDeployable(t.db, org.id);
  const d = { appId: s.app.id, environmentId: s.env.id };
  const host = await routeHostname(t.db, d);
  const ipTls = { appsDomain: null, ipTls: true };
  expect(await environmentUrl(t.db, ipTls, d)).toBe(`http://${host}`);
  setHttpsReady(host);
  expect(await environmentUrl(t.db, ipTls, d)).toBe(`https://${host}`);
  expect(await environmentUrl(t.db, { appsDomain: null, ipTls: false }, d)).toBe(`http://${host}`); // plain http on purpose stays http
  expect(urlFor(ipTls, "shop.customer.test")).toBe("http://shop.customer.test"); // a custom domain follows its own certificate
  setHttpsReady("shop.customer.test");
  expect(urlFor(ipTls, "shop.customer.test")).toBe("https://shop.customer.test");
  setHttpsReady(host, false);
  setHttpsReady("shop.customer.test", false);
  expect(await environmentUrl(t.db, ipTls, d)).toBe(`http://${host}`);
});
