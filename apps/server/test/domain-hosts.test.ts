import { describe, expect, it, vi } from "vitest";
import { createHostResolver } from "../src/metrics/scheduler.ts";
import type { Route } from "../src/proxy/caddy.ts";
import { seedDeployable, seedDeployment } from "./deploy-seed.ts";
import { seedOrganisation, seedUser, withTestDb } from "./db.ts";

// 11.4: the metrics' host lookup takes a name under a wildcard for the wildcard's app, unless the name has a route of its own (a redirect included): that is its own.

let routes: Route[] = [];
vi.mock("../src/proxy/caddy.ts", async (orig) => ({ ...(await orig<typeof import("../src/proxy/caddy.ts")>()), listRoutes: async () => [], listDomainRoutes: async () => routes }));

const t = withTestDb();

describe("the host resolver", () => {
  it("sends a name under a wildcard to the wildcard's app, and an exact domain to its own, even when it only redirects", async () => {
    const org = await seedOrganisation(t.db);
    const user = await seedUser(t.db, org.id, "hash");
    const shop = await seedDeployable(t.db, org.id, { projectSlug: "shop", appSlug: "web" });
    const blog = await seedDeployable(t.db, org.id, { projectSlug: "blog", appSlug: "web" });
    const shopDep = await seedDeployment(t.db, shop, user.id, { status: "live", image: "x" });
    const blogDep = await seedDeployment(t.db, blog, user.id, { status: "live", image: "x", index: 2 });
    const route = (hostname: string, deploymentId: string, redirect?: Route["redirect"]): Route => ({ hostname, upstream: "x:1", deploymentId, ...(redirect ? { redirect } : {}) });
    routes = [route("*.example.com", shopDep.id), route("blog.example.com", blogDep.id), route("old.example.com", "", { to: "blog.example.com", status: 308 })];

    const resolve = createHostResolver(t.db, {});
    expect(await resolve("any.example.com", 0)).toMatchObject({ appId: shop.app.id });
    expect(await resolve("blog.example.com", 0)).toMatchObject({ appId: blog.app.id });
    expect(await resolve("old.example.com", 0)).toBeNull(); // answered by Caddy itself: no app, and not the wildcard's
  });
});
