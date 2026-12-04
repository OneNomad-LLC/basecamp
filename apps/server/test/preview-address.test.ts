import { beforeEach, expect, it } from "vitest";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { environment } from "../src/db/schema.ts";
import { environmentUrl } from "../src/projects/address.ts";
import { autoAddress, routeHostname } from "../src/proxy/address.ts";
import { setHttpsReady } from "../src/proxy/certs.ts";
import { seedDeployable } from "./deploy-seed.ts";
import { seedOrganisation, withTestDb } from "./db.ts";

// Previews' addresses (task 2.9): `<app>-<project>-<branch>` as one label, in IP and domain mode.
const t = withTestDb();
beforeEach(() => t.reset());

const label = (o: { app?: string; project?: string; branch?: string; domain?: string }) =>
  autoAddress({ appSlug: o.app ?? "web", projectSlug: o.project ?? "shop", serverIp: "203.0.113.10", ...(o.branch !== undefined ? { previewBranch: o.branch } : {}), ...(o.domain ? { domain: o.domain } : {}) }).split(".")[0]!;

it("a preview's label is app, project, then the branch; a plain branch needs no hash", () => {
  expect(label({ branch: "login" })).toBe("web-shop-login");
  expect(autoAddress({ appSlug: "web", projectSlug: "shop", serverIp: "203.0.113.10", previewBranch: "login" })).toBe("web-shop-login.203-0-113-10.sslip.io");
  expect(autoAddress({ appSlug: "web", projectSlug: "shop", serverIp: "203.0.113.10", previewBranch: "login", domain: "Apps.Example.com" })).toBe("web-shop-login.apps.example.com");
});

it("a branch with slashes, dots, capitals or unicode is cleaned and told apart by a hash; the same branch always gets the same label", () => {
  for (const branch of ["feature/login", "Feature.Login", "féature/lögin", "日本語/ブランチ", "🚀", "a--b", "feature_login"]) {
    const l = label({ branch });
    expect(l, branch).toMatch(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/);
    expect(l.length).toBeLessThanOrEqual(63);
    expect(l, branch).toMatch(/-[0-9a-f]{8}$|^[0-9a-f]{8}$/);
    expect(label({ branch })).toBe(l);
  }
  expect(label({ branch: "feature/login" })).toMatch(/^web-shop-feature-login-[0-9a-f]{8}$/);
});

it("branches that slug alike do not collide, and neither collides with a plain branch of that slug", () => {
  const names = ["feature-login", "feature/login", "Feature/Login", "feature_login", "feature.login", "feature login", "FEATURE-LOGIN"];
  expect(new Set(names.map((branch) => label({ branch }))).size).toBe(names.length);
  expect(new Set(["日本", "日本語", "🚀", "🎉"].map((branch) => label({ branch }))).size).toBe(4); // nothing but the hash survives the cleaning
});

it("a long branch is cut inside 63 characters and still told apart by its hash", () => {
  const a = label({ branch: `feature/${"x".repeat(100)}1` });
  const b = label({ branch: `feature/${"x".repeat(100)}2` });
  expect(a.length).toBeLessThanOrEqual(63);
  expect(a).not.toBe(b);
  expect(a).toMatch(/^web-shop-feature-x+-[0-9a-f]{8}$/);
  const longNames = label({ app: "a".repeat(55), project: "p".repeat(55), branch: "login" });
  expect(longNames.length).toBeLessThanOrEqual(63);
  expect(longNames).toMatch(/-[0-9a-f]{8}$/);
});

it("a preview's label is never a production label, whatever the branch is called", () => {
  const production = new Set([label({}), label({ app: "web-shop", project: "x" }), label({ app: "web", project: "shop-x" })]);
  for (const branch of ["web", "shop", "web-shop", "x", "shop-x", "login", "web-shop-x"]) expect(production.has(label({ branch })), branch).toBe(false);
  // a branch named like the hash of a production label must not make a label that looks hashed and plain at once
  const hash = label({ app: "web-shop", project: "x" }).slice(-8);
  expect(label({ app: "web", project: "shop", branch: hash })).not.toBe(`web-shop-${hash}`);
  expect(label({ app: "web", project: "shop", branch: `x-${hash}` })).toMatch(/-[0-9a-f]{8}$/);
});

it("a preview's address goes through urlFor like an app's: http until Caddy has its certificate, https after; always https in domain mode", async () => {
  const org = await seedOrganisation(t.db);
  const s = await seedDeployable(t.db, org.id);
  const [env] = await t.db.insert(environment).values({ id: newId(idPrefixes.environment), organisationId: org.id, appId: s.app.id, kind: "preview", branch: "feature/a" }).returning();
  const d = { appId: s.app.id, environmentId: env!.id };
  const host = await routeHostname(t.db, d);
  expect(host).toMatch(/^web-proj-feature-a-[0-9a-f]{8}\.203-0-113-10\.sslip\.io$/);
  expect(host).not.toBe(await routeHostname(t.db, { appId: s.app.id, environmentId: s.env.id }));
  const ipTls = { appsDomain: null, ipTls: true };
  expect(await environmentUrl(t.db, ipTls, d)).toBe(`http://${host}`);
  setHttpsReady(host);
  expect(await environmentUrl(t.db, ipTls, d)).toBe(`https://${host}`);
  setHttpsReady(host, false);
  expect(await environmentUrl(t.db, { appsDomain: "apps.example.com", ipTls: false }, d)).toMatch(/^https:\/\//);
});
