import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { domainAddedSchema, domainChangedSchema } from "@onenomad/schema/entities/domain";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { dryRunPlanSchema } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import { app, environment } from "../src/db/schema.ts";
import { cookieSettings } from "../src/http/cookie.ts";
import { seedProject, seedServer } from "./db.ts";
import { withTestApp, type Credentials, type SignedIn } from "./app.ts";
import { startFakeGitHub } from "./fake-github.ts";

// 11.2: a domain set to a branch the app's GitHub repository does not have (and that has no preview) is added all the same, with a warning; with GitHub out of reach there is none.

const fake = await startFakeGitHub();
afterAll(() => fake.close());
const PUBLIC = "https://nomad.test";
const t = withTestApp({ config: { publicBaseUrl: PUBLIC, cookie: cookieSettings(PUBLIC), githubWebUrl: fake.url, githubApiUrl: fake.url } });
beforeEach(() => t.reset());

const asPerson = (u: SignedIn): Credentials => ({ ...u, headers: { cookie: u.cookie, origin: PUBLIC } });
const hop = async (url: string, form?: Record<string, string>) => {
  const res = await fetch(url, { method: form ? "POST" : "GET", redirect: "manual", ...(form ? { body: new URLSearchParams(form) } : {}) });
  expect(res.status, url).toBe(302);
  return res.headers.get("location")!;
};
const pathOf = (location: string) => { const u = new URL(location); return u.pathname + u.search; };
const get = (url: string, u: SignedIn) => t.app.inject({ method: "GET", url, headers: asPerson(u).headers });

async function connect(owner: SignedIn) {
  const s = (await t.call(routes.githubManifestStart, { as: asPerson(owner), body: {} })).json();
  const callback = await hop(s.postUrl, { [s.formField]: JSON.stringify(s.manifest) });
  const installPage = (await get(pathOf(callback), owner)).headers.location as string;
  await get(pathOf(await hop(installPage)), owner);
}

/** A project with an app imported from a fake repository that has a `develop` branch. */
async function world() {
  const owner = await t.signedInOwner();
  await seedServer(t.db, owner.organisationId);
  const project = await seedProject(t.db, owner.organisationId);
  await connect(owner);
  const full = `fake-user/shop-${randomBytes(3).toString("hex")}`;
  fake.addRepository({ fullName: full, files: { Dockerfile: "FROM busybox\nCMD [\"true\"]\n" } });
  fake.push(full, "develop", { create: true });
  const imported = await t.call(routes.appsImport, { as: asPerson(owner), params: { project: project.slug }, body: { repository: full } as never });
  expect(imported.statusCode, imported.body).toBe(201);
  const appSlug = (imported.json() as { app: { slug: string; id: string } }).app;
  return { owner, project, appSlug: appSlug.slug, appId: appSlug.id };
}
type World = Awaited<ReturnType<typeof world>>;

const add = (x: World, body: Record<string, unknown>, dryRun = false) => t.call(routes.domainsAdd, { as: asPerson(x.owner), params: { project: x.project.slug, app: x.appSlug }, body: body as never, query: { dryRun } as never });
const update = (x: World, name: string, body: Record<string, unknown>, dryRun = false) => t.call(routes.domainsUpdate, { as: asPerson(x.owner), params: { project: x.project.slug, app: x.appSlug, domain: name }, body: body as never, query: { dryRun } as never });

describe("a domain set to a branch GitHub does not have", () => {
  it("is added with a warning, and the dry run lists it", async () => {
    const x = await world();
    const dry = dryRunPlanSchema.parse((await add(x, { hostname: "beta.example.com", branch: "nope" }, true)).json());
    expect(dry.warnings.join("\n")).toMatch(/has no branch "nope"/);
    const res = await add(x, { hostname: "beta.example.com", branch: "nope" });
    expect(res.statusCode, res.body).toBe(201);
    const added = domainAddedSchema.parse(res.json());
    expect(added.branch).toBe("nope");
    expect(added.warning).toMatch(/has no branch "nope"/);
  });

  it("says nothing for a branch the repository has, or one that already has a preview", async () => {
    const x = await world();
    expect(domainAddedSchema.parse((await add(x, { hostname: "beta.example.com", branch: "develop" })).json()).warning).toBeNull();
    await t.db.insert(environment).values({ id: newId(idPrefixes.environment), organisationId: x.owner.organisationId, appId: x.appId, kind: "preview", branch: "gone-from-github" });
    expect(domainAddedSchema.parse((await add(x, { hostname: "gone.example.com", branch: "gone-from-github" })).json()).warning).toBeNull();
    expect(domainAddedSchema.parse((await add(x, { hostname: "shop.example.com" })).json()).warning).toBeNull();
  });

  it("warns on an update to such a branch, in the dry run and the answer, and not for production", async () => {
    const x = await world();
    await add(x, { hostname: "beta.example.com" });
    const dry = dryRunPlanSchema.parse((await update(x, "beta.example.com", { branch: "nope" }, true)).json());
    expect(dry.warnings.join("\n")).toMatch(/has no branch "nope"/);
    const res = await update(x, "beta.example.com", { branch: "nope" });
    expect(domainChangedSchema.parse(res.json()).warning).toMatch(/has no branch "nope"/);
    expect(domainChangedSchema.parse((await update(x, "beta.example.com", { branch: null })).json()).warning).toBeNull();
  });

  it("says nothing when GitHub cannot be asked, or the app is not from GitHub", async () => {
    const x = await world();
    // GitHub's connection gone: the lookup fails, and that is not a reason to warn.
    const { gitConnection } = await import("../src/db/schema.ts");
    await t.db.delete(gitConnection);
    expect(domainAddedSchema.parse((await add(x, { hostname: "beta.example.com", branch: "nope" })).json()).warning).toBeNull();
    await t.db.update(app).set({ source: { type: "upload" } }).where(eq(app.id, x.appId));
    expect(domainAddedSchema.parse((await add(x, { hostname: "other.example.com", branch: "nope" })).json()).warning).toBeNull();
  });
});
