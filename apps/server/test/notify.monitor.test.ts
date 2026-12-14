import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { appEvent, appHealth, notificationSetting } from "../src/db/schema.ts";
import { containerName } from "../src/deploy/names.ts";
import { docker } from "../src/docker/client.ts";
import { inspectContainer, removeContainer, runContainer } from "../src/docker/containers.ts";
import { ensureImagePulled } from "../src/docker/images.ts";
import { ensureNetwork, removeNetwork } from "../src/docker/networks.ts";
import { deliverPending } from "../src/notify/deliver.ts";
import { DOWN_AFTER, probeApps } from "../src/notify/monitor.ts";
import { startNotifyScheduler } from "../src/notify/scheduler.ts";
import { appSchema } from "@onenomad/schema/entities/app";
import { projectListItemSchema } from "@onenomad/schema/entities/project";
import { routes } from "@onenomad/schema/routes/registry";
import { seedDeployable, seedDeployment } from "./deploy-seed.ts";
import { withTestApp } from "./app.ts";
import { startReceiver } from "./receivers.ts";

// The app-down monitor against a real container that stops and starts (task 7.3): three failed probes in a row raise one app.down, however long the app stays
// down; the first answer afterwards raises one app.recovered; an app in the middle of a deploy is left alone; a container that runs but no longer answers is
// restarted once; and the API says an app is down for as long as it is, whatever its deployment's status.
const IMAGE = "node:24-bookworm-slim";
const t = withTestApp();
const network = `nd-test-notify-${randomBytes(4).toString("hex")}`;
// `/hang` never returns: the process stays up and Docker calls the container running, but nothing is answered any more (what a render loop does).
const FIXTURE = `require("http").createServer((req, res) => { if (req.url === "/hang") for (;;) {} res.statusCode = req.url === "/health" ? 200 : 404; res.end("ok"); }).listen(3000);`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const containers: string[] = [];
beforeAll(async () => {
  await ensureImagePulled(IMAGE);
  await ensureNetwork(network);
}, 180_000);
afterAll(async () => {
  await Promise.allSettled(containers.map((n) => removeContainer(n, { force: true })));
  await removeNetwork(network).catch(() => undefined);
});
beforeEach(() => t.reset());

let now = new Date("2026-12-04T10:00:00.000Z");
const minute = () => { now = new Date(now.getTime() + 60_000); };
const monitor = () => ({ db: t.db, clock: () => now, reach: "published" as const });
const events = async () => (await t.db.select().from(appEvent).orderBy(appEvent.createdAt)).map((e) => e.type);

async function seedLive(healthCheckPath = "/health") {
  const owner = await t.signedInOwner();
  await t.db.insert(notificationSetting).values({ organisationId: owner.organisationId, allowPrivateWebhookTargets: true }); // the receiver is on 127.0.0.1
  const s = await seedDeployable(t.db, owner.organisationId, { projectSlug: "shop", appSlug: "web" });
  const dep = await seedDeployment(t.db, s, owner.userId, { status: "live", image: IMAGE, configSnapshot: { port: 3000, healthCheckPath } });
  const name = containerName(dep.id);
  containers.push(name);
  await runContainer({ image: IMAGE, name, owner: { appId: s.app.id, deploymentId: dep.id }, network, port: 3000, publishPort: true, restart: "no", env: {}, command: ["node", "-e", FIXTURE] });
  return { owner, s, dep, name };
}

/** What the API says about the app's outage, in the three places that carry it: the app, the project's apps and the projects overview. */
async function downSinceInApi(x: Awaited<ReturnType<typeof seedLive>>): Promise<(string | null)[]> {
  const one = appSchema.parse((await t.call(routes.appsGet, { as: x.owner, params: { project: "shop", app: "web" } })).json());
  const list = (await t.call(routes.appsList, { as: x.owner, params: { project: "shop" } })).json() as { items: unknown[] };
  const projects = (await t.call(routes.projectsList, { as: x.owner })).json() as { items: unknown[] };
  return [one.downSince, appSchema.parse(list.items[0]).downSince, projectListItemSchema.parse(projects.items[0]).apps[0]!.downSince];
}

/** Probes until the app answers (it takes node a moment to listen after a start). */
async function untilAnswering(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    await probeApps(monitor());
    if ((await t.db.select().from(appHealth))[0]?.failures === 0) return;
    await sleep(200);
  }
  throw new Error("the fixture did not answer");
}

describe("the app-down monitor", () => {
  it("raises one app.down after three failed probes however long it stays down, and one app.recovered when it answers", async () => {
    const x = await seedLive();
    await untilAnswering();
    expect(await events()).toEqual([]);

    await docker().getContainer(x.name).stop({ t: 1 });
    for (let i = 1; i < DOWN_AFTER; i++) { minute(); await probeApps(monitor()); }
    expect(await events()).toEqual([]); // two failures are not an outage
    expect((await t.db.select().from(appHealth))[0]).toMatchObject({ failures: DOWN_AFTER - 1, downSince: null });
    expect(await downSinceInApi(x)).toEqual([null, null, null]);
    minute(); await probeApps(monitor());
    const since = now.toISOString();
    for (let i = 0; i < 5; i++) { minute(); await probeApps(monitor()); } // still down: no more events
    const down = await t.db.select().from(appEvent);
    expect(down).toHaveLength(1);
    expect(down[0]).toMatchObject({ type: "app.down", projectId: x.s.project.id, appId: x.s.app.id, handledAt: null });
    // The container is stopped, not hung: there is nothing running to restart.
    expect(down[0]!.detail).toMatchObject({ deploymentId: x.dep.id, failures: DOWN_AFTER, path: "/health", restarted: false });
    expect((await inspectContainer(x.name))!.running).toBe(false);
    // The deployment is still `live`; the app says it is down, and since when.
    expect(await downSinceInApi(x)).toEqual([since, since, since]);

    await docker().getContainer(x.name).start();
    await untilAnswering();
    expect(await events()).toEqual(["app.down", "app.recovered"]);
    const [recovered] = await t.db.select().from(appEvent).where(eq(appEvent.type, "app.recovered"));
    expect(recovered!.detail).toMatchObject({ deploymentId: x.dep.id });
    expect(Number((recovered!.detail as { downMs: number }).downMs)).toBeGreaterThanOrEqual(5 * 60_000);
    for (let i = 0; i < 3; i++) { minute(); await probeApps(monitor()); } // up for good: nothing more
    expect(await events()).toEqual(["app.down", "app.recovered"]);
    expect(await downSinceInApi(x)).toEqual([null, null, null]);
  }, 120_000);

  it("restarts a container that is running but has stopped answering, once, and says so in the outage", async () => {
    const x = await seedLive();
    await untilAnswering();
    const before = (await inspectContainer(x.name))!;
    await fetch(`http://${before.publishedAddress!.host}:${before.publishedAddress!.port}/hang`, { signal: AbortSignal.timeout(1000) }).catch(() => undefined);
    for (let i = 1; i < DOWN_AFTER; i++) { minute(); await probeApps(monitor()); }
    expect((await inspectContainer(x.name))!.startedAt).toEqual(before.startedAt); // not before it is an outage
    minute(); await probeApps(monitor());
    const [down] = await t.db.select().from(appEvent);
    expect(down).toMatchObject({ type: "app.down", detail: { deploymentId: x.dep.id, failures: DOWN_AFTER, restarted: true } });
    const after = (await inspectContainer(x.name))!;
    expect(after.running).toBe(true);
    expect(after.startedAt!.getTime()).toBeGreaterThan(before.startedAt!.getTime());

    await untilAnswering();
    expect(await events()).toEqual(["app.down", "app.recovered"]);

    // Hung again while the first outage is over: a new outage, a new restart. Within one outage there is only ever one.
    const again = (await inspectContainer(x.name))!;
    await fetch(`http://${again.publishedAddress!.host}:${again.publishedAddress!.port}/hang`, { signal: AbortSignal.timeout(1000) }).catch(() => undefined);
    for (let i = 0; i < DOWN_AFTER; i++) { minute(); await probeApps(monitor()); }
    expect((await inspectContainer(x.name))!.startedAt!.getTime()).toBeGreaterThan(again.startedAt!.getTime());
    expect(await events()).toEqual(["app.down", "app.recovered", "app.down"]);
  }, 180_000);

  it("a wrong health path counts as down, and an app in the middle of a deploy is not counted at all", async () => {
    const x = await seedLive("/nope");
    for (let i = 0; i < DOWN_AFTER; i++) { minute(); await probeApps(monitor()); }
    expect(await events()).toEqual(["app.down"]);

    const y = await seedLive("/health");
    await untilAnswering();
    await t.db.delete(appEvent);
    await docker().getContainer(y.name).stop({ t: 1 });
    await seedDeployment(t.db, y.s, y.owner.userId, { status: "building", index: 5 });
    for (let i = 0; i < DOWN_AFTER + 2; i++) { minute(); await probeApps(monitor()); }
    expect(await events()).toEqual([]);
    expect((await t.db.select().from(appHealth).where(eq(appHealth.appId, y.s.app.id)))[0]!.failures).toBe(0);
    void x;
  }, 120_000);

  it("reaches a channel through the scheduler: the outage and the recovery arrive once each", async () => {
    const x = await seedLive();
    await untilAnswering();
    const r = await startReceiver();
    try {
      const made = await t.call(routes.notificationsCreate, { as: x.owner, params: { project: "shop" }, body: { name: "pager", kind: "webhook", url: r.url, events: ["app.down"] } });
      expect(made.statusCode, made.body).toBe(201);
      const scheduler = startNotifyScheduler({ db: t.db, key: t.deps.key, clock: () => now, baseUrl: "https://basecamp.example.test", holder: "test", manual: true, reach: "published", probeEveryMs: 0 });
      await docker().getContainer(x.name).stop({ t: 1 });
      for (let i = 0; i < DOWN_AFTER + 1; i++) { minute(); await scheduler.tick(); }
      expect(r.requests.map((q) => JSON.parse(q.body).event)).toEqual(["app.down"]);
      await docker().getContainer(x.name).start();
      for (let i = 0; i < 100 && r.requests.length < 2; i++) { minute(); await scheduler.tick(); await sleep(200); }
      expect(r.requests.map((q) => JSON.parse(q.body).event)).toEqual(["app.down", "app.recovered"]);
      await scheduler.stop();
      await deliverPending({ db: t.db, key: t.deps.key, clock: () => now, baseUrl: "https://basecamp.example.test" });
      expect(r.requests).toHaveLength(2);
    } finally {
      await r.close();
    }
  }, 120_000);
});
