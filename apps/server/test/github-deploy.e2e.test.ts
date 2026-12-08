import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { deploymentSchema } from "@onenomad/schema/entities/deployment";
import { routes } from "@onenomad/schema/routes/registry";
import { deployment as deploymentTable, environment } from "../src/db/schema.ts";
import { routeHostname } from "../src/proxy/address.ts";
import registerBuildJob from "../src/build/build.job.ts";
import registerDeployJob from "../src/deploy/deploy.job.ts";
import { docker } from "../src/docker/client.ts";
import { listContainers, removeContainer } from "../src/docker/containers.ts";
import { ensureImagePulled, removeImage } from "../src/docker/images.ts";
import { ensureNetwork, removeNetwork } from "../src/docker/networks.ts";
import registerFetchJob from "../src/github/fetch.job.ts";
import registerReportJob from "../src/github/report.job.ts";
import registerWebhookJob from "../src/github/webhook.job.ts";
import { resetHandlers, runWorker } from "../src/jobs/queue.ts";
import { ensureBaseConfig } from "../src/proxy/caddy.ts";
import { cookieSettings } from "../src/http/cookie.ts";
import { withTestApp, type Credentials, type SignedIn } from "./app.ts";
import { seedProject, seedServer } from "./db.ts";
import { startFakeGitHub } from "./fake-github.ts";

// Import and sync through the real parts (task 2.8): the fake GitHub's repository, the fetch job, a real image build, a real container and a real Caddy.
// Needs Docker. About a minute. The same rig as deployments.e2e.test.ts.
const CADDY_IMAGE = "caddy:2.11.2-alpine"; // keep in step with deploy.job.test.ts
const BASE = "busybox:1.36";
const PUBLIC = "https://nomad.test";
const fake = await startFakeGitHub();
const t = withTestApp({ config: { sseHeartbeatMs: 300, publicBaseUrl: PUBLIC, cookie: cookieSettings(PUBLIC), githubWebUrl: fake.url, githubApiUrl: fake.url } });
const sfx = randomBytes(4).toString("hex");
const net = `nd-test-apps-${sfx}`;
const caddyName = `nd-test-caddy-${sfx}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stopWorker = new AbortController();
let worker: Promise<void> | undefined;
let httpPort = 0;
let owner: SignedIn;
let as: Credentials;
let projectSlug = "";
let hook = "";
let appSlug = "";
const appIds: string[] = [];

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => { const { port } = srv.address() as { port: number }; srv.close(() => resolve(port)); });
  });
async function until<T>(fn: () => Promise<T | undefined | false>, what: string, ms: number): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}
const hop = async (url: string, form?: Record<string, string>) => {
  const res = await fetch(url, { method: form ? "POST" : "GET", redirect: "manual", ...(form ? { body: new URLSearchParams(form) } : {}) });
  expect(res.status, url).toBe(302);
  return res.headers.get("location")!;
};
const pathOf = (location: string) => { const u = new URL(location); return u.pathname + u.search; };

beforeAll(async () => {
  const adminPort = await freePort();
  httpPort = await freePort();
  const adminUrl = `http://127.0.0.1:${adminPort}`;
  await Promise.all([ensureImagePulled(CADDY_IMAGE), ensureImagePulled(BASE)]);
  await ensureNetwork(net);
  const config = JSON.stringify({ admin: { listen: "0.0.0.0:2019", origins: [`127.0.0.1:${adminPort}`] } });
  const c = await docker().createContainer({
    name: caddyName, Image: CADDY_IMAGE, Cmd: ["sh", "-c", `echo '${config}' > /c.json && exec caddy run --config /c.json`],
    ExposedPorts: { "2019/tcp": {}, "80/tcp": {} },
    HostConfig: { NetworkMode: net, PortBindings: { "2019/tcp": [{ HostIp: "127.0.0.1", HostPort: String(adminPort) }], "80/tcp": [{ HostIp: "127.0.0.1", HostPort: String(httpPort) }] } },
  });
  await c.start();
  await until(() => fetch(`${adminUrl}/config/`, { headers: { origin: adminUrl } }).then((r) => r.ok).catch(() => false), "Caddy", 30_000);
  await ensureBaseConfig({ adminUrl });

  resetHandlers();
  t.deps.config.caddyAdminUrl = adminUrl;
  t.deps.config.appsNetwork = net;
  t.deps.config.caddyContainer = caddyName;
  t.deps.config.caddyHttpUrl = `http://127.0.0.1:${httpPort}`;
  registerFetchJob(t.deps);
  registerReportJob(t.deps);
  registerWebhookJob(t.deps);
  registerBuildJob(t.deps);
  await registerDeployJob(t.deps);
  worker = runWorker({ db: t.db as never, workerId: `e2e-${sfx}`, pollIntervalMs: 200, concurrency: 4, groupLimits: { build: 2 }, signal: stopWorker.signal });

  owner = await t.signedInOwner();
  as = { ...owner, headers: { cookie: owner.cookie, origin: PUBLIC } };
  await seedServer(t.db, owner.organisationId);
  projectSlug = (await seedProject(t.db, owner.organisationId)).slug;
  // Connect GitHub the way the owner does, and install the app on the fake account.
  const s = (await t.call(routes.githubManifestStart, { as, body: {} })).json();
  const callback = await hop(s.postUrl, { [s.formField]: JSON.stringify(s.manifest) });
  const installPage = (await t.app.inject({ method: "GET", url: pathOf(callback), headers: as.headers })).headers.location as string;
  await t.app.inject({ method: "GET", url: pathOf(await hop(installPage)), headers: as.headers });
  appSlug = (await t.call(routes.githubStatus, { as })).json().connection.slug;
  hook = `${await t.listen()}/v1/github/webhook`;
}, 180_000);

afterAll(async () => {
  stopWorker.abort();
  await worker?.catch(() => undefined);
  for (const appId of appIds) {
    for (const c of await listContainers({ appId }).catch(() => [])) await removeContainer(c.id, { force: true }).catch(() => undefined);
    const images = await docker().listImages({ filters: { reference: [`nomad/${appId}`] } }).catch(() => []);
    for (const i of images) await removeImage(i.Id, { force: true }).catch(() => undefined);
  }
  await docker().getContainer(caddyName).remove({ force: true }).catch(() => undefined);
  await removeNetwork(net).catch(() => undefined);
  await fake.close();
  await rm(t.deps.config.dataDir, { recursive: true, force: true });
}, 120_000);

const hit = (hostname: string) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: httpPort, headers: { host: hostname }, agent: false }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: body.trim() }));
    });
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(new Error("timeout")));
    req.end();
  });

const serve = (word: string) => `FROM ${BASE}\nRUN mkdir /www && echo ${word} > /www/index.html\nCMD ["sh","-c","exec httpd -f -p $PORT -h /www"]\n`;
const get = async (id: string) => (await t.call(routes.deploymentsGet, { as, params: { deployment: id as never } })).json();
const finalOf = (id: string) => until(async () => { const d = await get(id); return ["live", "failed", "cancelled", "superseded"].includes(d.status) && d; }, `deployment ${id} to end`, 120_000);
const addressOf = async (appId: string) => {
  const [env] = await t.db.select().from(environment).where(eq(environment.appId, appId));
  return routeHostname(t.db, { appId, environmentId: env!.id });
};
const serves = (host: string, word: string) => until(async () => (await hit(host).catch(() => null))?.body === word && true, `${host} to answer ${word}`, 20_000);

describe("import and sync, through the real build", () => {
  it("imports a repository, deploys its head, and a sync deploys the next commit; the deployments name their commits", async () => {
    const first = fake.addRepository({ fullName: "fake-user/site", files: { Dockerfile: serve("one"), "README.md": "# not needed" }, message: "Say one" });
    const res = await t.call(routes.appsImport, { as, params: { project: projectSlug }, body: { repository: "fake-user/site" } });
    expect(res.statusCode, res.body).toBe(201);
    const { app: made, deployment: dep } = res.json();
    appIds.push(made.id);
    expect(dep.commit).toMatchObject({ sha: first.sha, message: "Say one", repository: "fake-user/site" });

    const live = await finalOf(dep.id);
    expect(live.status, JSON.stringify(live.failure)).toBe("live");
    expect(deploymentSchema.safeParse(live).error?.issues).toBeUndefined();
    expect(live.commit).toMatchObject({ sha: first.sha, message: "Say one", author: "fake-user" });
    expect(live.ref).toBe(first.sha);
    await serves(await addressOf(made.id), "one");

    // Nothing new on the branch: the same commit is not deployed again.
    const same = await t.call(routes.appsSync, { as, params: { project: projectSlug, app: made.slug }, body: {} });
    expect(same.statusCode).toBe(409);
    expect(same.json().detail).toMatchObject({ reason: "already_live", liveDeploymentId: dep.id });

    const second = fake.push("fake-user/site", "main", { files: { Dockerfile: serve("two") }, message: "Say two\n\nwith a body" });
    const synced = await t.call(routes.appsSync, { as, params: { project: projectSlug, app: made.slug }, body: {} });
    expect(synced.statusCode, synced.body).toBe(202);
    expect(synced.json().commit).toMatchObject({ sha: second.sha, message: "Say two" });
    const next = await finalOf(synced.json().id);
    expect(next.status, JSON.stringify(next.failure)).toBe("live");
    expect((await get(dep.id)).status).toBe("superseded");
    await serves(await addressOf(made.id), "two");

    const list = (await t.call(routes.deploymentsList, { as, params: { project: projectSlug, app: made.slug }, query: {} })).json();
    expect(list.items.map((d: { commit: { message: string } }) => d.commit.message)).toEqual(["Say two", "Say one"]);
  }, 240_000);

  it("builds the root directory, not the repository's top folder", async () => {
    fake.addRepository({ fullName: "fake-user/mono", files: { "Dockerfile": "FROM busybox:1.36\nCMD [\"false\"]\n", "apps/web/Dockerfile": serve("web") }, message: "Monorepo" });
    const res = await t.call(routes.appsImport, { as, params: { project: projectSlug }, body: { repository: "fake-user/mono", rootDirectory: "apps/web" } });
    expect(res.statusCode, res.body).toBe(201);
    appIds.push(res.json().app.id);
    expect(res.json().app.buildSettings.rootDirectory).toBe("apps/web");
    const live = await finalOf(res.json().deployment.id);
    expect(live.status, JSON.stringify(live.failure)).toBe("live");
    await serves(await addressOf(res.json().app.id), "web");
  }, 240_000);

  it("a repository that disappears fails the deployment with a diagnosis, and the live version keeps serving", async () => {
    const live = (await t.call(routes.appsGet, { as, params: { project: projectSlug, app: "site" } })).json();
    expect(live.url).toBeTruthy();
    const { installationId, repositoryId } = live.source;
    const { app } = await import("../src/db/schema.ts");
    await t.db.update(app).set({ source: { type: "github", repo: "fake-user/vanished", branch: "main", repositoryId, installationId } }).where(eq(app.id, live.id));
    // The sync cannot even ask for the commit: answered at once, nothing queued.
    const res = await t.call(routes.appsSync, { as, params: { project: projectSlug, app: "site" }, body: { force: true } });
    expect(res.statusCode).toBe(404);
    expect(res.json().detail.reason).toBe("repository_gone");
    await serves(await addressOf(live.id), "two");
  }, 60_000);
});

describe("webhooks, through the real build (task 2.10)", () => {
  const repo = "fake-user/hooked";
  const deliver = async (d: Parameters<typeof fake.deliver>[0]) => { const r = await fake.deliver(d, { url: hook }); expect(r.status, r.body).toBe(200); };
  const deployed = (sha: string) => until(async () => (await t.db.select().from(deploymentTable).where(eq(deploymentTable.commitSha, sha)))[0], `a deployment of ${sha.slice(0, 7)}`, 30_000);
  const hostOf = async (appId: string, kind: "production" | "preview") => {
    const [env] = await t.db.select().from(environment).where(and(eq(environment.appId, appId), eq(environment.kind, kind)));
    return { env: env!, host: await routeHostname(t.db, { appId, environmentId: env!.id }) };
  };

  it("a push to main deploys production, a pull request gets a live preview and one comment, a new commit updates both, closing it removes the preview", async () => {
    fake.addRepository({ fullName: repo, files: { Dockerfile: serve("one") }, message: "Say one" });
    const res = await t.call(routes.appsImport, { as, params: { project: projectSlug }, body: { repository: repo } });
    expect(res.statusCode, res.body).toBe(201);
    const appId: string = res.json().app.id;
    appIds.push(appId);
    expect((await finalOf(res.json().deployment.id)).status).toBe("live");
    const production = await hostOf(appId, "production");
    await serves(production.host, "one");

    // A push to the production branch.
    const two = fake.push(repo, "main", { files: { Dockerfile: serve("two") }, message: "Say two" });
    await deliver(fake.pushEvent(repo, "main", { app: appSlug }));
    const pushedDeployment = await deployed(two.sha);
    expect((await finalOf(pushedDeployment.id)).status, "the push's deployment").toBe("live");
    await serves(production.host, "two");
    await until(async () => fake.statuses(repo, two.sha).at(-1)?.state === "success", "the success status", 20_000);
    expect(fake.statuses(repo, two.sha).map((s) => s.state)).toEqual(["pending", "success"]);
    expect(fake.statuses(repo, two.sha).at(-1)).toMatchObject({ context: "Nomad Basecamp/production", target_url: `http://${production.host}` });

    // A pull request: its own address, production keeps answering.
    const first = fake.push(repo, "feature", { create: true, files: { Dockerfile: serve("preview one") }, message: "Try it" });
    const pr = fake.openPullRequest(repo, { branch: "feature" });
    await deliver(fake.pullRequestEvent(repo, pr.number, "opened", { app: appSlug }));
    const previewDeployment = await deployed(first.sha);
    expect((await finalOf(previewDeployment.id)).status, "the preview's deployment").toBe("live");
    const preview = await hostOf(appId, "preview");
    expect(preview.host).not.toBe(production.host);
    await serves(preview.host, "preview one");
    await serves(production.host, "two");
    await until(async () => fake.statuses(repo, first.sha).at(-1)?.state === "success", "the preview's success status", 20_000);
    expect(fake.statuses(repo, first.sha).at(-1)).toMatchObject({ context: "Nomad Basecamp/preview", target_url: `http://${preview.host}` });
    await until(async () => fake.comments(repo, pr.number)[0]?.body.includes(`http://${preview.host}`), "the comment with the address", 20_000);

    // A new commit on the branch: the same environment and the same comment.
    const next = fake.push(repo, "feature", { files: { Dockerfile: serve("preview two") }, message: "Try it again" });
    await deliver(fake.pullRequestEvent(repo, pr.number, "synchronize", { app: appSlug }));
    expect((await finalOf((await deployed(next.sha)).id)).status).toBe("live");
    await serves(preview.host, "preview two");
    await until(async () => fake.comments(repo, pr.number)[0]?.body.includes(next.sha.slice(0, 7)) && fake.comments(repo, pr.number)[0]?.body.includes("Live"), "the edited comment", 20_000);
    expect(fake.comments(repo, pr.number)).toHaveLength(1);
    expect(fake.comments(repo, pr.number)[0]!.history.length).toBeGreaterThan(0);

    // Closed: the preview goes, production stays.
    fake.closePullRequest(repo, pr.number);
    await deliver(fake.pullRequestEvent(repo, pr.number, "closed", { app: appSlug }));
    await until(async () => (await t.db.select().from(environment).where(and(eq(environment.appId, appId), eq(environment.kind, "preview")))).length === 0, "the preview to be removed", 60_000);
    await until(async () => (await hit(preview.host).catch(() => null))?.body !== "preview two", `${preview.host} to stop answering`, 20_000);
    await serves(production.host, "two");
  }, 400_000);
});
