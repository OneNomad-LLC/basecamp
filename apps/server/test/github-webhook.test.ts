import { createHmac, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { routes } from "@onenomad/schema/routes/registry";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { MAX_PREVIEWS_PER_APP } from "@onenomad/schema/entities/environment";
import { app, auditEvent, deployment, domain, environment, gitInstallation, githubDelivery, job, projectMember } from "../src/db/schema.ts";
import { FETCH_JOB_TYPE } from "../src/github/source.ts";
import registerReportJob, { commentBody, runReport, standingOf } from "../src/github/report.job.ts";
import { tryReport } from "../src/github/report.ts";
import registerWebhookJob, { WEBHOOK_JOB_TYPE } from "../src/github/webhook.job.ts";
import { MAX_BODY_BYTES } from "../src/github/webhooks.ts";
import { cookieSettings } from "../src/http/cookie.ts";
import { registerHandler, resetHandlers, runWorker } from "../src/jobs/queue.ts";
import { seedProject, seedServer } from "./db.ts";
import { withTestApp, type Credentials, type SignedIn } from "./app.ts";
import { startFakeGitHub, type Delivery } from "./fake-github.ts";

// The GitHub webhook (task 2.10) against the fake GitHub's signed deliveries. The deploys are not built here: the fetch job is a
// stub that does nothing, so a deployment stays "queued" and the tests move its status by hand where a status matters. The real
// build, for a push and a pull request, is github-deploy.e2e.test.ts.

const fake = await startFakeGitHub();
afterAll(() => fake.close());

const PUBLIC = "https://nomad.test";
const t = withTestApp({ config: { publicBaseUrl: PUBLIC, cookie: cookieSettings(PUBLIC), githubWebUrl: fake.url, githubApiUrl: fake.url } });
beforeEach(() => t.reset());

const stopWorker = new AbortController();
let worker: Promise<void> | undefined;
let hook = "";
// Removing a preview that has deployments asks the proxy for its routes: a proxy with none stands in (and Docker is asked, read-only, for containers).
let caddy: Server;
beforeAll(async () => {
  caddy = createServer((_req, res) => { res.setHeader("content-type", "application/json"); res.end("[]"); });
  await new Promise<void>((ok) => caddy.listen(0, "127.0.0.1", ok));
  t.deps.config.caddyAdminUrl = `http://127.0.0.1:${(caddy.address() as AddressInfo).port}`;
  hook = `${await t.listen()}/v1/github/webhook`;
  resetHandlers();
  registerHandler(FETCH_JOB_TYPE, async () => undefined);
  registerWebhookJob(t.deps);
  registerReportJob(t.deps);
  worker = runWorker({ db: t.db as never, workerId: "webhook-test", pollIntervalMs: 25, concurrency: 4, groupLimits: { [WEBHOOK_JOB_TYPE]: 1 }, signal: stopWorker.signal }); // as main.ts
});
afterAll(async () => {
  stopWorker.abort();
  await worker;
  resetHandlers();
  caddy.closeAllConnections();
  caddy.close();
});

const asPerson = (u: SignedIn): Credentials => ({ ...u, headers: { cookie: u.cookie, origin: PUBLIC } });
const hop = async (url: string, form?: Record<string, string>) => {
  const res = await fetch(url, { method: form ? "POST" : "GET", redirect: "manual", ...(form ? { body: new URLSearchParams(form) } : {}) });
  expect(res.status, url).toBe(302);
  return res.headers.get("location")!;
};
const pathOf = (location: string) => { const u = new URL(location); return u.pathname + u.search; };
const get = (url: string, u: SignedIn) => t.app.inject({ method: "GET", url, headers: asPerson(u).headers });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let n = 0;
const repoName = () => `fake-user/hooked${++n}-${randomBytes(2).toString("hex")}`;
const DOCKERFILE = "FROM busybox\nCMD [\"true\"]\n";

/** A connected GitHub app installed on `fake-user`, and an app imported from a new repository's main branch. */
async function world(opts: { files?: Record<string, string> } = {}) {
  const owner = await t.signedInOwner();
  await seedServer(t.db, owner.organisationId);
  const project = await seedProject(t.db, owner.organisationId);
  const s = (await t.call(routes.githubManifestStart, { as: asPerson(owner), body: {} })).json();
  const callback = await hop(s.postUrl, { [s.formField]: JSON.stringify(s.manifest) });
  const installPage = (await get(pathOf(callback), owner)).headers.location as string;
  await get(pathOf(await hop(installPage)), owner);
  const slug = (await t.call(routes.githubStatus, { as: asPerson(owner) })).json().connection.slug as string;
  const repo = repoName();
  fake.addRepository({ fullName: repo, files: { Dockerfile: DOCKERFILE, ...opts.files }, message: "First" });
  const imported = await t.call(routes.appsImport, { as: asPerson(owner), params: { project: project.slug }, body: { repository: repo } });
  expect(imported.statusCode, imported.body).toBe(201);
  const theApp = imported.json().app as { id: string; slug: string };
  return { owner, project, slug, repo, theApp, firstDeployment: imported.json().deployment.id as string };
}
type World = Awaited<ReturnType<typeof world>>;

const send = (d: Delivery, signature?: "valid" | "bad" | "none") => fake.deliver(d, { url: hook, signature });
/** Waits until the worker has nothing queued or running. */
async function settle() {
  for (let i = 0; i < 400; i++) {
    const open = await t.db.select({ id: job.id }).from(job).where(inArray(job.status, ["queued", "running"]));
    if (open.length === 0) { await sleep(40); const again = await t.db.select({ id: job.id }).from(job).where(inArray(job.status, ["queued", "running"])); if (again.length === 0) return; }
    await sleep(25);
  }
  throw new Error("the job queue did not settle");
}
const deploymentsOf = (appId: string) => t.db.select().from(deployment).where(eq(deployment.appId, appId)).orderBy(deployment.createdAt);
const envOf = async (appId: string, kind: "production" | "preview", branch?: string) =>
  (await t.db.select().from(environment).where(and(eq(environment.appId, appId), eq(environment.kind, kind)))).filter((e) => branch === undefined || e.branch === branch);
const pushed = (w: World, branch = "main", message = "Next") => {
  const p = fake.push(w.repo, branch, { files: { marker: `${message}${Math.random()}` }, message, create: branch !== "main" });
  return { ...p, event: fake.pushEvent(w.repo, branch, { app: w.slug }) };
};
const audits = (action: string) => t.db.select().from(auditEvent).where(eq(auditEvent.action, action));
const context = (kind: "production" | "preview") => `Nomad Basecamp/${kind}`;

/** Signs and sends a body of our own, for what the fake would not build (not JSON, huge). */
async function rawPost(w: World, body: string | Buffer, headers: Record<string, string> = {}) {
  const secret = fake.app(w.slug).webhookSecret;
  const res = await fetch(hook, {
    method: "POST", body,
    headers: { "content-type": "application/json", "x-github-event": "push", "x-github-delivery": randomBytes(8).toString("hex"), "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`, ...headers },
  });
  return { status: res.status, body: await res.text() };
}

describe("a delivery is checked before anything else", () => {
  it("answers 401 to a bad or a missing signature, and keeps nothing", async () => {
    const w = await world();
    const p = pushed(w);
    for (const signature of ["bad", "none"] as const) {
      const res = await send(p.event, signature);
      expect(res.status, signature).toBe(401);
    }
    expect((await rawPost(w, "{}", { "x-hub-signature-256": "sha256=" + "0".repeat(64) })).status).toBe(401);
    expect((await rawPost(w, "{}", { "x-hub-signature-256": "not a signature" })).status).toBe(401);
    await settle();
    expect(await t.db.select().from(githubDelivery)).toHaveLength(0);
    expect(await deploymentsOf(w.theApp.id)).toHaveLength(1); // only the import's
  });

  it("answers 401 when GitHub is not connected at all", async () => {
    const owner = await t.signedInOwner();
    expect(owner.organisationId).toBeTruthy();
    const res = await fetch(hook, { method: "POST", body: "{}", headers: { "content-type": "application/json", "x-github-event": "push", "x-github-delivery": "d1", "x-hub-signature-256": "sha256=" + "1".repeat(64) } });
    expect(res.status).toBe(401);
  });

  it("answers 200 to a ping, 202 to an installation it does not know, and 202 to events and actions it does not act on", async () => {
    const w = await world();
    const ping = await send(fake.pingEvent(w.slug));
    expect(ping.status).toBe(200);
    expect(JSON.parse(ping.body)).toEqual({ status: "pong" });

    const p = pushed(w);
    const stranger = { ...p.event, id: "stranger-1", payload: { ...p.event.payload, installation: { id: 987654321 } } };
    expect((await send(stranger)).status).toBe(202);
    expect(await t.db.select().from(githubDelivery).where(eq(githubDelivery.id, "stranger-1"))).toHaveLength(0);

    const issues = { ...p.event, id: "other-event-1", event: "issues" as never };
    expect((await send(issues)).status).toBe(202);
    const labelled = fake.pullRequestEvent(w.repo, fake.openPullRequest(w.repo, { branch: (pushed(w, "feat").branch) }).number, "opened", { app: w.slug });
    expect((await send({ ...labelled, payload: { ...labelled.payload, action: "labeled" } })).status).toBe(202);
    await settle();
    expect(await deploymentsOf(w.theApp.id)).toHaveLength(1);
  });

  it("answers 400 to a signed body that is not JSON or not the event's shape, and 413 to one that is too big", async () => {
    const w = await world();
    expect((await rawPost(w, "not json")).status).toBe(400);
    expect((await rawPost(w, JSON.stringify({ ref: 5 }))).status).toBe(400);
    // Through inject: a real socket is reset while the body is still being sent, which GitHub would see as a failed delivery too.
    const big = await t.app.inject({ method: "POST", url: "/v1/github/webhook", headers: { "content-type": "application/json", "x-github-event": "push", "x-github-delivery": "big" }, payload: Buffer.alloc(MAX_BODY_BYTES + 1, 32) });
    expect(big.statusCode).toBe(413);
  });

  it("deduplicates by delivery id: a redelivery says duplicate and does nothing", async () => {
    const w = await world();
    const p = pushed(w);
    const first = await send(p.event);
    expect(first.status).toBe(200);
    expect(JSON.parse(first.body).status).toBe("queued");
    await settle();
    expect(await deploymentsOf(w.theApp.id)).toHaveLength(2);

    const again = await send(p.event);
    expect(again.status).toBe(200);
    expect(JSON.parse(again.body).status).toBe("duplicate");
    await settle();
    expect(await deploymentsOf(w.theApp.id)).toHaveLength(2);
    expect(await t.db.select().from(githubDelivery).where(eq(githubDelivery.id, p.event.id))).toHaveLength(1);
  });

  it("forgets deliveries after a week", async () => {
    const w = await world();
    await t.db.insert(githubDelivery).values({ id: "ancient", event: "push", createdAt: new Date(Date.now() - 8 * 24 * 3600_000) });
    await send(fake.pingEvent(w.slug)); // a ping is answered before any bookkeeping
    expect((await send(pushed(w).event)).status).toBe(200);
    expect(await t.db.select().from(githubDelivery).where(eq(githubDelivery.id, "ancient"))).toHaveLength(0);
  });
});

describe("push", () => {
  it("to the production branch deploys that commit as production, audited as the server with the pusher named", async () => {
    const w = await world();
    const p = pushed(w, "main", "Ship it");
    expect((await send(p.event)).status).toBe(200);
    await settle();
    const deps = await deploymentsOf(w.theApp.id);
    expect(deps).toHaveLength(2);
    const made = deps[1]!;
    expect(made).toMatchObject({ commitSha: p.sha, ref: p.sha, status: "queued", repository: w.repo, commitMessage: "Ship it" });
    const [prod] = await envOf(w.theApp.id, "production");
    expect(made.environmentId).toBe(prod!.id);
    expect(made.actorUserId).toBe(w.owner.userId);

    const [event] = (await audits("deployment.create")).filter((e) => e.targetId === made.id);
    expect(event).toMatchObject({ origin: "server", actorUserId: w.owner.userId, detail: { trigger: "push", sender: "fake-user", sha: p.sha, environment: "production" } });

    // GitHub is told: pending, in the product's own context, for the commit.
    expect(fake.statuses(w.repo, p.sha)).toEqual([expect.objectContaining({ state: "pending", context: context("production"), target_url: null })]);
  });

  it("does not deploy a commit that is live or already on its way, even from a new delivery", async () => {
    const w = await world();
    const p = pushed(w);
    await send(p.event);
    await settle();
    await send({ ...p.event, id: "second-delivery-of-the-same-push" });
    await settle();
    expect(await deploymentsOf(w.theApp.id)).toHaveLength(2);

    // Live: the same again is a no-op, but a newer commit is not.
    await t.db.update(deployment).set({ status: "live" }).where(eq(deployment.commitSha, p.sha));
    await send({ ...p.event, id: "third" });
    await settle();
    expect(await deploymentsOf(w.theApp.id)).toHaveLength(2);
    const q = pushed(w);
    await send(q.event);
    await settle();
    expect(await deploymentsOf(w.theApp.id)).toHaveLength(3);
  });

  it("is tried again when GitHub's API fails for a moment, and the commit is deployed once", async () => {
    const w = await world();
    await settle();
    const p = pushed(w);
    const real = t.deps.config.githubApiUrl;
    let failures = 0;
    // GitHub answers 503 once, then is back.
    const down = createServer((_req, res) => { failures++; t.deps.config.githubApiUrl = real; res.statusCode = 503; res.end("{}"); });
    await new Promise<void>((ok) => down.listen(0, "127.0.0.1", ok));
    t.deps.config.githubApiUrl = `http://127.0.0.1:${(down.address() as AddressInfo).port}`;
    try {
      expect((await send(p.event)).status).toBe(200);
      await settle();
    } finally {
      t.deps.config.githubApiUrl = real;
      down.closeAllConnections();
      down.close();
    }
    expect(failures).toBe(1);
    expect((await deploymentsOf(w.theApp.id)).filter((d) => d.commitSha === p.sha)).toHaveLength(1);
    expect((await t.db.select().from(job).where(eq(job.type, WEBHOOK_JOB_TYPE)))[0]).toMatchObject({ status: "succeeded", attempts: 2 });
  });

  it("to a tag, or deleting the production branch, deploys nothing", async () => {
    const w = await world();
    const main = pushed(w);
    const deleted = { ...main.event, id: "deleted-1", payload: { ...main.event.payload, deleted: true, after: "0".repeat(40) } };
    const tag = { ...main.event, id: "tag-1", payload: { ...main.event.payload, ref: "refs/tags/v1" } };
    expect((await send(deleted)).status).toBe(200);
    expect((await send(tag)).status).toBe(200);
    await settle();
    expect(await deploymentsOf(w.theApp.id)).toHaveLength(1);
    expect(await envOf(w.theApp.id, "preview")).toHaveLength(0);
  });
});

describe("push to a branch with a domain", () => {
  const branchDomain = (w: World, branch: string) => t.db.insert(domain).values({ id: newId(idPrefixes.domain), organisationId: w.owner.organisationId, appId: w.theApp.id, hostname: `${branch}-${randomBytes(3).toString("hex")}.example.test`, branch });

  it("deploys that branch's preview at the pushed commit, making the environment, audited and reported as a push", async () => {
    const w = await world();
    await branchDomain(w, "stage");
    const p = pushed(w, "stage", "Stage it");
    expect((await send(p.event)).status).toBe(200);
    await settle();
    const [env] = await envOf(w.theApp.id, "preview", "stage");
    expect(env).toBeDefined();
    const made = (await deploymentsOf(w.theApp.id)).filter((d) => d.environmentId === env!.id);
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ commitSha: p.sha, status: "queued" });
    const [event] = (await audits("deployment.create")).filter((e) => e.targetId === made[0]!.id);
    expect(event).toMatchObject({ origin: "server", detail: { trigger: "push", sender: "fake-user", sha: p.sha } });
    expect(fake.statuses(w.repo, p.sha)).toEqual([expect.objectContaining({ state: "pending", context: context("preview") })]);

    // The next push is the next deployment to the same environment; a redelivery is nothing.
    await send({ ...p.event, id: "again" });
    const q = pushed(w, "stage", "More");
    await send(q.event);
    await settle();
    expect((await deploymentsOf(w.theApp.id)).filter((d) => d.environmentId === env!.id)).toHaveLength(2);
    expect(await envOf(w.theApp.id, "preview")).toHaveLength(1);
  });

  it("builds each commit once when the branch also has an open pull request, whichever event comes first", async () => {
    const w = await world();
    await branchDomain(w, "stage");
    fake.push(w.repo, "stage", { create: true, files: { marker: "stage" }, message: "Work" });
    const pr = fake.openPullRequest(w.repo, { branch: "stage" });
    await send(fake.pullRequestEvent(w.repo, pr.number, "opened", { app: w.slug }));
    await settle();
    await send(fake.pushEvent(w.repo, "stage", { app: w.slug }));
    await settle();
    const q = fake.push(w.repo, "stage", { files: { more: "x" }, message: "More" });
    await send(fake.pushEvent(w.repo, "stage", { app: w.slug }));
    await settle();
    await send(fake.pullRequestEvent(w.repo, pr.number, "synchronize", { app: w.slug }));
    await settle();
    const [env] = await envOf(w.theApp.id, "preview", "stage");
    const made = (await deploymentsOf(w.theApp.id)).filter((d) => d.environmentId === env!.id);
    expect(made.map((d) => d.commitSha).filter((sha) => sha === q.sha)).toHaveLength(1);
    expect(made).toHaveLength(2);
  });

  it("still deploys the branch with a domain when previews are off or leave it out", async () => {
    const w = await world();
    await branchDomain(w, "stage");
    await setPreviews(w, { enabled: false });
    await send(pushed(w, "stage").event);
    await send(pushed(w, "feature").event);
    await settle();
    expect(await envOf(w.theApp.id, "preview")).toEqual([expect.objectContaining({ branch: "stage" })]);
    await setPreviews(w, { enabled: true, patterns: ["feature/*"] });
    await send(pushed(w, "stage", "Again").event);
    await settle();
    const [env] = await envOf(w.theApp.id, "preview", "stage");
    expect((await deploymentsOf(w.theApp.id)).filter((d) => d.environmentId === env!.id)).toHaveLength(2);
  });
});

const setPreviews = async (w: World, previewBranches: Record<string, unknown>) => {
  const res = await t.call(routes.appsUpdate, { as: asPerson(w.owner), params: { project: w.project.slug, app: w.theApp.slug }, body: { previewBranches } as never });
  expect(res.statusCode, res.body).toBe(200);
  return res;
};

describe("push to a branch without a domain (preview branches)", () => {
  it("makes the branch's preview and deploys the pushed commit by default, and the next push deploys to the same one", async () => {
    const w = await world();
    const p = pushed(w, "feature/x", "Try it");
    await send(p.event);
    await settle();
    const [env] = await envOf(w.theApp.id, "preview", "feature/x");
    const made = (await deploymentsOf(w.theApp.id)).filter((d) => d.environmentId === env!.id);
    expect(made).toEqual([expect.objectContaining({ commitSha: p.sha })]);
    await send(pushed(w, "feature/x", "More").event);
    await settle();
    expect(await envOf(w.theApp.id, "preview")).toHaveLength(1);
    expect((await deploymentsOf(w.theApp.id)).filter((d) => d.environmentId === env!.id)).toHaveLength(2);
  });

  it("deploys only the branches the patterns allow", async () => {
    const w = await world();
    await setPreviews(w, { patterns: ["*", "!dependabot/*"] });
    await send(pushed(w, "dependabot/npm/x").event);
    await send(pushed(w, "feature/a").event);
    await settle();
    expect((await envOf(w.theApp.id, "preview")).map((e) => e.branch)).toEqual(["feature/a"]);
  });

  it("deploys nothing when previews are off, and the production branch is deployed as before", async () => {
    const w = await world();
    await setPreviews(w, { enabled: false });
    await send(pushed(w, "feature").event);
    await send(pushed(w).event);
    await settle();
    expect(await envOf(w.theApp.id, "preview")).toHaveLength(0);
    expect(await deploymentsOf(w.theApp.id)).toHaveLength(2);
  });

  it("deploys nothing for production when deploy on push is off, still deploys previews, and a sync still deploys production", async () => {
    const w = await world();
    const off = await t.call(routes.appsUpdate, { as: asPerson(w.owner), params: { project: w.project.slug, app: w.theApp.slug }, body: { deployOnPush: false } as never });
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json()).toMatchObject({ deployOnPush: false, appliesOnNextDeploy: false });
    await send(pushed(w, "main").event);
    await send(pushed(w, "feature").event);
    await settle();
    const [prod] = await envOf(w.theApp.id, "production");
    const deps = await deploymentsOf(w.theApp.id);
    expect(deps.filter((d) => d.environmentId === prod!.id)).toHaveLength(1); // the seeded one: the push made none
    expect(await envOf(w.theApp.id, "preview")).toHaveLength(1);
    const sync = await t.call(routes.appsSync, { as: asPerson(w.owner), params: { project: w.project.slug, app: w.theApp.slug }, body: {} as never });
    expect([200, 201, 202], sync.body).toContain(sync.statusCode);
  });

  it("refuses a push past the cap, and logs it", async () => {
    const w = await world();
    for (let i = 0; i < MAX_PREVIEWS_PER_APP; i++) {
      await t.db.insert(environment).values({ id: `env_cap${i}x${randomBytes(3).toString("hex")}`, organisationId: w.owner.organisationId, appId: w.theApp.id, kind: "preview", branch: `old-${i}` });
    }
    await send(pushed(w, "one-too-many").event);
    await settle();
    expect(await envOf(w.theApp.id, "preview")).toHaveLength(MAX_PREVIEWS_PER_APP);
    expect(await deploymentsOf(w.theApp.id)).toHaveLength(1);
  });

  it("removes the branch's preview when the branch is deleted, and deploying it again brings it back", async () => {
    const w = await world();
    await send(pushed(w, "feature").event);
    await settle();
    expect(await envOf(w.theApp.id, "preview", "feature")).toHaveLength(1);
    const gone = fake.pushEvent(w.repo, "feature", { app: w.slug });
    await send({ ...gone, id: "deleted-feature", payload: { ...gone.payload, deleted: true, after: "0".repeat(40) } });
    await settle();
    expect(await envOf(w.theApp.id, "preview")).toHaveLength(0);
    expect((await audits("environment.remove")).at(-1)).toMatchObject({ detail: { branch: "feature", trigger: "push", deleted: true } });
    await send(pushed(w, "feature", "Back").event);
    await settle();
    expect(await envOf(w.theApp.id, "preview", "feature")).toHaveLength(1);
  });

  it("never removes production when the production branch is deleted", async () => {
    const w = await world();
    const main = fake.pushEvent(w.repo, "main", { app: w.slug });
    await send({ ...main, id: "deleted-main", payload: { ...main.payload, deleted: true, after: "0".repeat(40) } });
    await settle();
    expect(await envOf(w.theApp.id, "production")).toHaveLength(1);
  });
});

describe("pull requests", () => {
  const openPr = (w: World, branch = "feature") => {
    fake.push(w.repo, branch, { create: true, files: { marker: branch }, message: `Work on ${branch}` });
    const pr = fake.openPullRequest(w.repo, { branch });
    return pr;
  };

  it("opened makes the branch's preview and deploys the head, synchronize deploys the next commit to it, closed removes it", async () => {
    const w = await world();
    const pr = openPr(w);
    expect((await send(fake.pullRequestEvent(w.repo, pr.number, "opened", { app: w.slug }))).status).toBe(200);
    await settle();
    const [env] = await envOf(w.theApp.id, "preview", "feature");
    expect(env).toMatchObject({ kind: "preview", branch: "feature", pullRequestNumber: pr.number });
    let deps = (await deploymentsOf(w.theApp.id)).filter((d) => d.environmentId === env!.id);
    expect(deps).toHaveLength(1);
    expect(deps[0]).toMatchObject({ commitSha: pr.head.sha, status: "queued" });
    expect((await audits("deployment.create")).find((e) => e.targetId === deps[0]!.id)).toMatchObject({
      origin: "server", detail: { trigger: "pull_request", pullRequest: pr.number, sender: "fake-user", environment: "preview" },
    });
    expect(fake.statuses(w.repo, pr.head.sha)).toEqual([expect.objectContaining({ state: "pending", context: context("preview") })]);
    expect(fake.comments(w.repo, pr.number)).toHaveLength(1);

    // A new commit on the branch.
    const next = fake.push(w.repo, "feature", { files: { more: "x" }, message: "More work" });
    await send(fake.pullRequestEvent(w.repo, pr.number, "synchronize", { app: w.slug }));
    await settle();
    deps = (await deploymentsOf(w.theApp.id)).filter((d) => d.environmentId === env!.id);
    expect(deps.map((d) => d.commitSha)).toEqual([pr.head.sha, next.sha]);
    expect(await envOf(w.theApp.id, "preview")).toHaveLength(1);
    // The same single comment, edited.
    const comments = fake.comments(w.repo, pr.number);
    expect(comments).toHaveLength(1);
    expect(comments[0]!.history.length).toBeGreaterThan(0);
    expect(comments[0]!.body).toContain(next.sha.slice(0, 7));

    // Closed (merged or not): the preview goes, with an audit event by the server, and the production environment is untouched.
    fake.closePullRequest(w.repo, pr.number);
    await send(fake.pullRequestEvent(w.repo, pr.number, "closed", { app: w.slug }));
    await settle();
    expect(await envOf(w.theApp.id, "preview")).toHaveLength(0);
    expect(await envOf(w.theApp.id, "production")).toHaveLength(1);
    expect(await audits("environment.remove")).toEqual([expect.objectContaining({ origin: "server", detail: expect.objectContaining({ branch: "feature", pullRequest: pr.number, sender: "fake-user" }) })]);
    expect(fake.comments(w.repo, pr.number)[0]!.body).toContain("Removed");
    // A second close (a redelivery with a new id, or a close of a preview that is gone) does nothing.
    await send({ ...fake.pullRequestEvent(w.repo, pr.number, "closed", { app: w.slug }) });
    await settle();
    expect(await audits("environment.remove")).toHaveLength(1);
  });

  it("deploys a draft pull request like any other, and a reopened one again", async () => {
    const w = await world();
    fake.push(w.repo, "wip", { create: true, files: { a: "1" }, message: "WIP" });
    const pr = fake.openPullRequest(w.repo, { branch: "wip", draft: true });
    await send(fake.pullRequestEvent(w.repo, pr.number, "opened", { app: w.slug }));
    await settle();
    expect(await envOf(w.theApp.id, "preview", "wip")).toHaveLength(1);
    fake.closePullRequest(w.repo, pr.number);
    await send(fake.pullRequestEvent(w.repo, pr.number, "closed", { app: w.slug }));
    await settle();
    expect(await envOf(w.theApp.id, "preview")).toHaveLength(0);
    await send(fake.pullRequestEvent(w.repo, pr.number, "reopened", { app: w.slug }));
    await settle();
    expect(await envOf(w.theApp.id, "preview", "wip")).toHaveLength(1);
  });

  it("builds a commit once when the push and the pull request's event both arrive", async () => {
    const w = await world();
    const pr = openPr(w);
    await send(fake.pullRequestEvent(w.repo, pr.number, "opened", { app: w.slug }));
    await settle();
    fake.push(w.repo, "feature", { files: { more: "x" }, message: "More" });
    // Together, as GitHub sends them: the webhook jobs run one at a time, so the second finds the first's deployment.
    await Promise.all([send(fake.pushEvent(w.repo, "feature", { app: w.slug })), send(fake.pullRequestEvent(w.repo, pr.number, "synchronize", { app: w.slug }))]);
    await settle();
    expect((await deploymentsOf(w.theApp.id)).filter((d) => d.commitMessage === "More")).toHaveLength(1);
  });

  it("gives no preview to a pull request whose branch the patterns leave out, and says why on the pull request", async () => {
    const w = await world();
    await setPreviews(w, { patterns: ["*", "!dependabot/*"] });
    const pr = openPr(w, "dependabot/npm/x");
    await send(fake.pullRequestEvent(w.repo, pr.number, "opened", { app: w.slug }));
    await settle();
    expect(await envOf(w.theApp.id, "preview")).toHaveLength(0);
    expect(await deploymentsOf(w.theApp.id)).toHaveLength(1);
    const comments = fake.comments(w.repo, pr.number);
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain("No preview");
    expect(comments[0]!.body).toContain("leave this branch out");
  });

  it("skips a fork's pull request unless the app allows forks, and names the fork's preview apart from a branch of the repository", async () => {
    const w = await world();
    const pr = fake.openPullRequest(w.repo, { fork: { owner: "forker", branch: "main", files: { sneaky: "1" }, message: "From a fork" } });
    expect(pr.head.fork).toBe(true);
    await send(fake.pullRequestEvent(w.repo, pr.number, "opened", { app: w.slug }));
    await settle();
    expect(await envOf(w.theApp.id, "preview")).toHaveLength(0);
    expect(await deploymentsOf(w.theApp.id)).toHaveLength(1);
    expect(fake.comments(w.repo, pr.number)).toHaveLength(0);

    const on = await t.call(routes.appsUpdate, { as: asPerson(w.owner), params: { project: w.project.slug, app: w.theApp.slug }, body: { previewsFromForks: true } });
    expect(on.statusCode, on.body).toBe(200);
    expect(on.json()).toMatchObject({ previewsFromForks: true, appliesOnNextDeploy: false });
    await send({ ...fake.pullRequestEvent(w.repo, pr.number, "synchronize", { app: w.slug }) });
    await settle();
    const [env] = await envOf(w.theApp.id, "preview");
    expect(env).toMatchObject({ branch: "forker:main", pullRequestNumber: pr.number });
    expect((await deploymentsOf(w.theApp.id)).filter((d) => d.environmentId === env!.id)).toEqual([expect.objectContaining({ commitSha: pr.head.sha })]);

    fake.closePullRequest(w.repo, pr.number);
    await send(fake.pullRequestEvent(w.repo, pr.number, "closed", { app: w.slug }));
    await settle();
    expect(await envOf(w.theApp.id, "preview")).toHaveLength(0);
  });

  it("says on the pull request when the preview cannot be made (the cap), instead of failing silently", async () => {
    const w = await world();
    for (let i = 0; i < MAX_PREVIEWS_PER_APP; i++) {
      await t.db.insert(environment).values({ id: `env_cap${i}x${randomBytes(3).toString("hex")}`, organisationId: w.owner.organisationId, appId: w.theApp.id, kind: "preview", branch: `old-${i}` });
    }
    const pr = openPr(w);
    expect((await send(fake.pullRequestEvent(w.repo, pr.number, "opened", { app: w.slug }))).status).toBe(200);
    await settle();
    expect(await envOf(w.theApp.id, "preview")).toHaveLength(MAX_PREVIEWS_PER_APP);
    const comments = fake.comments(w.repo, pr.number);
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain("Not deployed");
    expect(comments[0]!.body).toContain(`${MAX_PREVIEWS_PER_APP} previews`);
    expect(await deploymentsOf(w.theApp.id)).toHaveLength(1);
  });
});

describe("what GitHub is told", () => {
  it("a status for each state, success with the address, and one comment that is edited, never a second", async () => {
    const w = await world();
    fake.push(w.repo, "ui", { create: true, files: { a: "1" }, message: "UI work" });
    const pr = fake.openPullRequest(w.repo, { branch: "ui" });
    await send(fake.pullRequestEvent(w.repo, pr.number, "opened", { app: w.slug }));
    await settle();
    const [env] = await envOf(w.theApp.id, "preview", "ui");
    const [dep] = (await deploymentsOf(w.theApp.id)).filter((d) => d.environmentId === env!.id);
    const report = async (set: Partial<typeof deployment.$inferInsert>) => {
      await t.db.update(deployment).set(set).where(eq(deployment.id, dep!.id));
      await tryReport(t.db, dep!);
      await settle();
    };

    await report({ status: "building" });
    await report({ status: "live" });
    const states = fake.statuses(w.repo, pr.head.sha);
    expect(states.map((s) => s.state)).toEqual(["pending", "pending", "success"]);
    const ok = states.at(-1)!;
    expect(ok).toMatchObject({ context: context("preview"), description: "Live" });
    expect(ok.target_url).toMatch(/^http:\/\/.+\.203\.0\.113\.10\.sslip\.io$|^http:\/\/.+203-0-113-10/);
    const [comment] = fake.comments(w.repo, pr.number);
    expect(fake.comments(w.repo, pr.number)).toHaveLength(1);
    expect(comment!.body).toContain(ok.target_url!);
    expect(comment!.body).toContain("Live");
    expect(comment!.body).toContain("<!-- basecamp-preview:");
    expect(comment!.history.length).toBeGreaterThanOrEqual(2);

    await report({ status: "failed", failure: { step: "build", kind: "build_failed", reason: "The build failed. Step 3 said: secret line\nand more.", reasonWithoutLog: "The build failed at step 3. See the log in the dashboard.", lastLines: ["secret line"], nextAction: "x", command: null } as never });
    const failed = fake.statuses(w.repo, pr.head.sha).at(-1)!;
    expect(failed.state).toBe("failure");
    expect(failed.description!.length).toBeLessThanOrEqual(140);
    expect(failed.description).toContain("build_failed");
    expect(failed.description).not.toContain("secret line");
    expect(fake.comments(w.repo, pr.number)).toHaveLength(1);

    await report({ status: "cancelled", failure: null });
    expect(fake.statuses(w.repo, pr.head.sha).at(-1)).toMatchObject({ state: "error", description: "Cancelled" });
  });

  it("reports production deployments too, including the one an import starts, and nothing for an uploaded folder", async () => {
    const w = await world();
    await settle();
    const [first] = await deploymentsOf(w.theApp.id);
    expect(fake.statuses(w.repo, first!.commitSha!)).toEqual([expect.objectContaining({ state: "pending", context: context("production") })]);
    await t.db.update(deployment).set({ status: "live" }).where(eq(deployment.id, first!.id));
    await tryReport(t.db, first!);
    await settle();
    expect(fake.statuses(w.repo, first!.commitSha!).at(-1)).toMatchObject({ state: "success", context: context("production"), target_url: expect.stringMatching(/^http/) });
    expect(fake.comments(w.repo)).toHaveLength(0); // a comment is for a pull request

    await tryReport(t.db, { id: first!.id, organisationId: first!.organisationId, repository: null, commitSha: null });
    await settle();
    expect(await t.db.select().from(job).where(and(eq(job.type, "github_report"), eq(job.status, "queued")))).toHaveLength(0);
  });

  it("is not stopped by a GitHub that is down: the report ends quietly, and nothing about the deployment changes", async () => {
    const w = await world();
    await settle();
    const [dep] = await deploymentsOf(w.theApp.id);
    await t.db.update(deployment).set({ status: "live" }).where(eq(deployment.id, dep!.id));
    const before = fake.statuses(w.repo, dep!.commitSha!).length;
    const real = t.deps.config.githubApiUrl;
    t.deps.config.githubApiUrl = "http://127.0.0.1:1"; // nothing listens
    try {
      await expect(runReport(t.deps, { payload: { deploymentId: dep!.id } })).resolves.toBeUndefined();
    } finally {
      t.deps.config.githubApiUrl = real;
    }
    expect(fake.statuses(w.repo, dep!.commitSha!)).toHaveLength(before);
    expect((await t.db.select().from(deployment).where(eq(deployment.id, dep!.id)))[0]!.status).toBe("live");
    // And a report for a deployment that is gone, or for GitHub not being connected, does not throw either.
    await expect(runReport(t.deps, { payload: { deploymentId: "dep_gone" } })).resolves.toBeUndefined();
  }, 30_000);

  it("describes each state, without any line of the build's output", () => {
    const base = { failure: null, steps: [] };
    expect(standingOf({ ...base, status: "queued" })?.state).toBe("pending");
    expect(standingOf({ ...base, status: "checking" })?.state).toBe("pending");
    expect(standingOf({ ...base, status: "superseded" })).toBeNull();
    expect(standingOf({ ...base, status: "superseded", steps: [{ name: "switch_traffic", status: "skipped" }] })?.state).toBe("error");
    expect(commentBody({ appId: "app_1", standing: standingOf({ ...base, status: "live" })!, url: "http://x.test", sha: "abcdef1234567", message: "fix @someone `now`" })).toBe(
      ["<!-- basecamp-preview:app_1 -->", "### Nomad Basecamp preview", "", "**Status:** Live", "**Preview:** http://x.test", "**Commit:** `abcdef1` `fix @someone 'now'`"].join("\n"),
    );
  });
});

describe("installations", () => {
  it("deleted marks it removed: the apps keep their source, a sync answers github_access_removed, and a push is not deployed", async () => {
    const w = await world();
    const [inst] = await t.db.select().from(gitInstallation);
    const res = await send(fake.installationEvent(inst!.installationId, "deleted"));
    expect(res.status).toBe(200);
    await settle();
    expect((await t.db.select().from(gitInstallation))[0]!.removedAt).not.toBeNull();
    expect((await audits("github.uninstall"))[0]).toMatchObject({ origin: "server", detail: expect.objectContaining({ installationId: inst!.installationId }) });

    const kept = (await t.call(routes.appsGet, { as: asPerson(w.owner), params: { project: w.project.slug, app: w.theApp.slug } })).json();
    expect(kept.source).toMatchObject({ type: "github", repo: w.repo });
    const sync = await t.call(routes.appsSync, { as: asPerson(w.owner), params: { project: w.project.slug, app: w.theApp.slug }, body: { force: true } });
    expect(sync.statusCode).toBe(409);
    expect(sync.json().detail.reason).toBe("github_access_removed");
    expect(sync.json().message).toContain("GitHub access was removed");

    const status = (await t.call(routes.githubStatus, { as: asPerson(w.owner) })).json();
    expect(status.installations).toHaveLength(0);
    await send(pushed(w).event);
    await settle();
    expect(await deploymentsOf(w.theApp.id)).toHaveLength(1);
  });

  it("created only refreshes an installation the setup page recorded: a stranger's install is not recorded, and its pushes are ignored", async () => {
    const w = await world();
    const [inst] = await t.db.select().from(gitInstallation);
    const created = fake.installationEvent(inst!.installationId, "created");
    expect((await send(created)).status).toBe(200);
    await settle();
    expect(await t.db.select().from(gitInstallation)).toHaveLength(1);

    // Refreshed: the account's name and selection follow GitHub's.
    await t.db.update(gitInstallation).set({ repositorySelection: "selected" });
    await send({ ...created, id: "created-again" });
    await settle();
    expect((await t.db.select().from(gitInstallation))[0]!.repositorySelection).toBe("all");

    // Removed, then "created" again under the same id: stays removed (only the setup page brings one back).
    await send(fake.installationEvent(inst!.installationId, "deleted"));
    await settle();
    await send({ ...created, id: "created-after-delete" });
    await settle();
    expect((await t.db.select().from(gitInstallation))[0]!.removedAt).not.toBeNull();

    // Never recorded (a stranger installed the public app): nothing is made, the delivery is ignored, and neither is its push.
    await t.db.delete(gitInstallation);
    const res = await send({ ...created, id: "created-first" });
    expect(res.status).toBe(202);
    await settle();
    expect(await t.db.select().from(gitInstallation)).toHaveLength(0);
    const before = await deploymentsOf(w.theApp.id);
    expect((await send({ ...pushed(w).event, id: "push-unrecorded" })).status).toBe(202);
    await settle();
    expect(await deploymentsOf(w.theApp.id)).toHaveLength(before.length);
  });
});

describe("production branch and preview branches settings", () => {
  const update = (as: Credentials, w: World, body: Record<string, unknown>, query: Record<string, string> = {}) =>
    t.call(routes.appsUpdate, { as, params: { project: w.project.slug, app: w.theApp.slug }, body: body as never, query: query as never });

  it("shows the default, changes each field alone, and audits it", async () => {
    const w = await world();
    const shown = (await t.call(routes.appsGet, { as: asPerson(w.owner), params: { project: w.project.slug, app: w.theApp.slug } })).json();
    expect(shown.previewBranches).toEqual({ enabled: true, patterns: [] });
    const a = await update(asPerson(w.owner), w, { previewBranches: { patterns: ["feature/*"] } });
    expect(a.json()).toMatchObject({ previewBranches: { enabled: true, patterns: ["feature/*"] }, appliesOnNextDeploy: false, note: null });
    const b = await update(asPerson(w.owner), w, { previewBranches: { enabled: false } });
    expect(b.json().previewBranches).toEqual({ enabled: false, patterns: ["feature/*"] });
    expect((await audits("app.update")).at(-1)!.detail).toMatchObject({ changes: { previewBranches: { from: { enabled: true, patterns: ["feature/*"] }, to: { enabled: false, patterns: ["feature/*"] } } } });
  });

  it("changes the production branch for the app and its production environment, deploys nothing, and says so", async () => {
    const w = await world();
    fake.push(w.repo, "release", { create: true, files: { r: "1" }, message: "Release" });
    const res = await update(asPerson(w.owner), w, { productionBranch: "release" });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ source: { type: "github", repo: w.repo, branch: "release" }, appliesOnNextDeploy: false, note: expect.stringContaining("Nothing is deployed now") });
    expect(await envOf(w.theApp.id, "production")).toEqual([expect.objectContaining({ branch: "release" })]);
    await settle();
    expect(await deploymentsOf(w.theApp.id)).toHaveLength(1);
    // A push to the new production branch is a production deploy; one to the old branch is a preview now.
    await send(fake.pushEvent(w.repo, "release", { app: w.slug }));
    await send(pushed(w, "main", "Old").event);
    await settle();
    const [prod] = await envOf(w.theApp.id, "production");
    expect((await deploymentsOf(w.theApp.id)).filter((d) => d.environmentId === prod!.id)).toHaveLength(2);
    expect(await envOf(w.theApp.id, "preview", "main")).toHaveLength(1);
  });

  it("refuses a bad branch name and, for an uploaded app, any production branch", async () => {
    const w = await world();
    expect((await update(asPerson(w.owner), w, { productionBranch: "a b" })).statusCode).toBe(400);
    await t.db.update(app).set({ source: { type: "upload" } }).where(eq(app.id, w.theApp.id));
    expect((await update(asPerson(w.owner), w, { productionBranch: "main" })).statusCode).toBe(400);
    expect((await update(asPerson(w.owner), w, { deployOnPush: false })).statusCode).toBe(400);
  });

  it("is for the owner and project admins: a developer is refused, even on a dry run", async () => {
    const w = await world();
    const member = async (role: "admin" | "developer") => {
      const u = await t.signedIn({ organisationId: w.owner.organisationId, isOwner: false });
      await t.db.insert(projectMember).values({ organisationId: w.owner.organisationId, projectId: w.project.id, userId: u.userId, role });
      return asPerson(u);
    };
    const dev = await member("developer");
    for (const body of [{ previewBranches: { enabled: false } }, { productionBranch: "release" }, { deployOnPush: false }]) {
      expect((await update(dev, w, body)).statusCode).toBe(403);
      expect((await update(dev, w, body, { dryRun: "true" })).statusCode).toBe(403);
    }
    expect((await update(dev, w, { previewBranches: {} })).statusCode).toBe(200); // nothing changes
    expect((await update(await member("admin"), w, { previewBranches: { enabled: false } })).statusCode).toBe(200);
  });
});

describe("previewsFromForks", () => {
  it("is off by default and shown on the app; the owner and a project admin may turn it on, a developer may not, and anyone may turn it off", async () => {
    const w = await world();
    const path = { project: w.project.slug, app: w.theApp.slug };
    const shown = (await t.call(routes.appsGet, { as: asPerson(w.owner), params: path })).json();
    expect(shown.previewsFromForks).toBe(false);

    const member = async (role: "admin" | "developer") => {
      const u = await t.signedIn({ organisationId: w.owner.organisationId, isOwner: false });
      await t.db.insert(projectMember).values({ organisationId: w.owner.organisationId, projectId: w.project.id, userId: u.userId, role });
      return asPerson(u);
    };
    const dev = await member("developer");
    const refused = await t.call(routes.appsUpdate, { as: dev, params: path, body: { previewsFromForks: true } });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().detail).toMatchObject({ reason: "role_too_low", needs: "admin" });
    expect((await t.db.select().from(app).where(eq(app.id, w.theApp.id)))[0]!.previewsFromForks).toBe(false);
    // A dry run refuses the same way, and a developer's other changes still work.
    expect((await t.call(routes.appsUpdate, { as: dev, params: path, query: { dryRun: "true" } as never, body: { previewsFromForks: true } })).statusCode).toBe(403);
    expect((await t.call(routes.appsUpdate, { as: dev, params: path, body: { port: 4000 } })).statusCode).toBe(200);

    const admin = await member("admin");
    expect((await t.call(routes.appsUpdate, { as: admin, params: path, body: { previewsFromForks: true } })).json().previewsFromForks).toBe(true);
    expect((await audits("app.update")).at(-1)!.detail).toMatchObject({ changes: { previewsFromForks: { from: false, to: true } } });
    expect((await t.call(routes.appsUpdate, { as: dev, params: path, body: { previewsFromForks: false } })).json().previewsFromForks).toBe(false);
    expect((await t.call(routes.appsUpdate, { as: asPerson(w.owner), params: path, body: { previewsFromForks: true } })).json().previewsFromForks).toBe(true);

    // A token acts as its person: one for a developer cannot, one for the owner can.
    const devToken = await t.tokenFor({ userId: dev.userId, organisationId: dev.organisationId });
    await t.call(routes.appsUpdate, { as: asPerson(w.owner), params: path, body: { previewsFromForks: false } });
    expect((await t.call(routes.appsUpdate, { as: devToken, params: path, body: { previewsFromForks: true } })).statusCode).toBe(403);
  });
});

describe("the rate limit", () => {
  it("answers 429 to one address that sends more than 300 deliveries in a minute, before it reads the body", async () => {
    const w = await world();
    const statuses: number[] = [];
    for (let i = 0; i < 305; i++) statuses.push((await rawPost(w, "{}", { "x-hub-signature-256": "bad" })).status);
    expect(statuses.filter((c) => c === 429).length).toBeGreaterThan(0);
    expect(statuses[0]).toBe(401);
  });
});
