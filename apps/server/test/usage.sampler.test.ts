import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { hostSample, schedulerLease, usageHourly, usageSample } from "../src/db/schema.ts";
import { containerName } from "../src/deploy/names.ts";
import { docker } from "../src/docker/client.ts";
import { inspectContainer, removeContainer, runContainer } from "../src/docker/containers.ts";
import { ensureImagePulled } from "../src/docker/images.ts";
import { LABEL_APP, LABEL_DEPLOYMENT, testRunLabels } from "../src/docker/labels.ts";
import { ensureNetwork, removeNetwork } from "../src/docker/networks.ts";
import { ensureVolume, NEXT_CACHE_KIND, nextCacheVolume, removeVolume, runVolumeHelper } from "../src/docker/volumes.ts";
import { MINUTE_MS, minuteOf } from "../src/usage/maths.ts";
import { measureDisk, newSamplerState, sampleRound } from "../src/usage/sample.ts";
import { startUsageScheduler } from "../src/usage/scheduler.ts";
import { seedDeployable, seedDeployment, type Deployable } from "./deploy-seed.ts";
import { withTestApp } from "./app.ts";

// The sampler against real containers (task 7.4): a busy loop shows CPU, a file in shared memory shows memory, requests to a small web server show
// network, a restart shows a counter that starts again. Container tests: run with --no-file-parallelism.
const BASE = "busybox:1.36";
const t = withTestApp();
const sfx = randomBytes(4).toString("hex");
const network = `nd-test-usage-${sfx}`;
const started: string[] = [];
const volumes: string[] = [];
let s: Deployable;
let userId: string;

beforeAll(async () => {
  await ensureImagePulled(BASE);
  await ensureNetwork(network);
  const owner = await t.signedInOwner();
  userId = owner.userId;
  s = await seedDeployable(t.db, owner.organisationId);
}, 120_000);
afterAll(async () => {
  for (const id of started) await removeContainer(id, { force: true }).catch(() => undefined);
  await removeNetwork(network).catch(() => undefined);
  for (const v of volumes) await removeVolume(v).catch(() => undefined);
});
beforeEach(async () => {
  for (const id of started.splice(0)) await removeContainer(id, { force: true }).catch(() => undefined);
  await t.db.delete(usageSample);
  await t.db.delete(usageHourly);
  await t.db.delete(hostSample);
});

/** A running container the way the deploy job makes it: a deployment row, a container named for it, both labels. */
async function deployed(command: string, opts: { memoryMb?: number; publish?: boolean; index?: number } = {}) {
  const d = await seedDeployment(t.db, s, userId, { status: "superseded", index: opts.index ?? 0 });
  const id = await runContainer({
    image: BASE, name: containerName(d.id), owner: { appId: s.app.id, deploymentId: d.id }, network, command: ["sh", "-c", command],
    memoryBytes: (opts.memoryMb ?? 256) * 1024 * 1024, ...(opts.publish ? { port: 8080, publishPort: true } : {}),
  });
  started.push(id);
  return { id, deploymentId: d.id };
}
const nextMinute = (() => { let n = Math.floor(Date.now() / MINUTE_MS); return () => new Date(++n * MINUTE_MS); })();
const sampler = () => {
  const state = newSamplerState();
  let now = nextMinute();
  return { state, advance: () => { now = nextMinute(); }, deps: { db: t.db, clock: () => now, dataDir: t.deps.config.dataDir } };
};
const waitFor = async (fn: () => Promise<boolean>, ms = 20_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 300))) if (await fn()) return;
  throw new Error("timed out waiting");
};
const rowOf = async (deploymentId: string) => (await t.db.select().from(usageSample).where(eq(usageSample.deploymentId, deploymentId)).orderBy(usageSample.at)).at(-1)!;

describe("one round against real containers", () => {
  it("shows a busy loop as CPU, a file in shared memory as memory, and the limit as the limit", async () => {
    const busy = await deployed("dd if=/dev/zero of=/dev/shm/f bs=1M count=40 2>/dev/null; while :; do :; done", { memoryMb: 200 });
    await waitFor(async () => (await inspectContainer(busy.id))?.running === true);
    await new Promise((r) => setTimeout(r, 2000));
    const x = sampler();
    expect(await sampleRound(x.deps, x.state)).toBe(1);
    const row = await rowOf(busy.deploymentId);
    expect(row.cpu).toBeGreaterThan(20);
    expect(row.mem).toBeGreaterThan(38 * 1024 * 1024);
    expect(row.mem).toBeLessThan(120 * 1024 * 1024);
    expect(row.memLimit).toBe(200 * 1024 * 1024);
    expect(row).toMatchObject({ appId: s.app.id, environmentId: s.env.id, netRx: 0, netTx: 0 }); // the first sight of a container knows no traffic yet
    const [host] = await t.db.select().from(hostSample);
    expect(host).toMatchObject({ at: minuteOf(x.deps.clock()) });
    expect(host!.memTotal).toBeGreaterThan(host!.memUsed);
    expect(host!.diskFree).toBeGreaterThan(0);
    expect(host!.cpu).toBeGreaterThanOrEqual(0);
  });

  it("shows traffic as the bytes of the minute, and a restarted container as a counter that starts again", async () => {
    const web = await deployed("mkdir -p /www && head -c 20000 /dev/zero > /www/index.html && exec httpd -f -p 8080 -h /www", { publish: true });
    await waitFor(async () => !!(await inspectContainer(web.id))?.publishedAddress);
    const addr = (await inspectContainer(web.id))!.publishedAddress!;
    await waitFor(async () => { try { return (await fetch(`http://127.0.0.1:${addr.port}/`)).ok; } catch { return false; } });
    const x = sampler();
    await sampleRound(x.deps, x.state);
    for (let i = 0; i < 6; i++) await (await fetch(`http://127.0.0.1:${addr.port}/`)).arrayBuffer();
    x.advance();
    await sampleRound(x.deps, x.state);
    const grown = await rowOf(web.deploymentId);
    expect(grown.netTx).toBeGreaterThan(6 * 20000); // the pages it sent
    expect(grown.netRx).toBeGreaterThan(0);
    // it quiets down, then restarts: the totals fall back to near zero, which must not turn into a negative or a huge number
    x.advance();
    await sampleRound(x.deps, x.state);
    const quiet = await rowOf(web.deploymentId);
    expect(quiet.netTx).toBeLessThan(grown.netTx);
    const before = x.state.totals.get(web.id)!;
    await docker().getContainer(web.id).restart({ t: 1 });
    await waitFor(async () => !!(await inspectContainer(web.id))?.publishedAddress);
    x.advance();
    await sampleRound(x.deps, x.state);
    const after = await rowOf(web.deploymentId);
    expect(after.netRx).toBeGreaterThanOrEqual(0);
    expect(after.netTx).toBeGreaterThanOrEqual(0);
    expect(after.netTx).toBeLessThan(before.tx + 1_000_000);
  }, 120_000);

  it("takes the containers of deployments only: not a build's, not one with no deployment row, not one that is stopped", async () => {
    const live = await deployed("sleep 300");
    const builder = await runContainer({ image: BASE, name: `nd-test-builder-${sfx}`, owner: { appId: s.app.id, deploymentId: live.deploymentId }, network, command: ["sleep", "300"] });
    const orphan = await runContainer({ image: BASE, name: containerName(`dep_${sfx}`), owner: { appId: s.app.id, deploymentId: `dep_${sfx}` }, network, command: ["sleep", "300"] });
    const stopped = await deployed("sleep 300", { index: 1 });
    started.push(builder, orphan);
    await docker().getContainer(stopped.id).stop({ t: 1 });
    await waitFor(async () => !(await docker().getContainer(stopped.id).inspect()).State.Running);
    const x = sampler();
    const taken = await sampleRound(x.deps, x.state);
    // the deployments first: when this fails, it says which container was taken
    expect((await t.db.select().from(usageSample)).map((r) => r.deploymentId)).toEqual([live.deploymentId]);
    expect(taken).toBe(1);
    // a container that is not ours at all is not even listed
    const foreign = await docker().createContainer({ Image: BASE, Cmd: ["sleep", "300"], name: `nd-test-foreign-${sfx}`, Labels: { [LABEL_APP]: s.app.id, [LABEL_DEPLOYMENT]: live.deploymentId, ...testRunLabels() } });
    await foreign.start();
    started.push(foreign.id);
    x.advance();
    expect(await sampleRound(x.deps, x.state)).toBe(1);
  });

  it("measures the writable layer and the Next.js cache volume, and writes the figure into the rows", async () => {
    const writer = await deployed("dd if=/dev/zero of=/tmp/big bs=1M count=24 2>/dev/null; sleep 300");
    await new Promise((r) => setTimeout(r, 1500));
    const measured = await measureDisk([{ containerId: writer.id, deploymentId: writer.deploymentId, appId: s.app.id }]);
    expect(measured.get(writer.id)).toBeGreaterThan(23 * 1024 * 1024);
    expect(measured.get(writer.id)).toBeLessThan(40 * 1024 * 1024);
    // the app's Next.js cache is counted once, on its newest container
    const cache = nextCacheVolume(s.app.id);
    await ensureVolume(cache, { appId: s.app.id }, NEXT_CACHE_KIND);
    volumes.push(cache);
    await runVolumeHelper({ volume: cache, owner: { appId: s.app.id }, script: "dd if=/dev/zero of=/v/c bs=1M count=6 2>/dev/null" });
    const older = await deployed("sleep 300", { index: 5 });
    const both = [{ containerId: writer.id, deploymentId: writer.deploymentId, appId: s.app.id }, { containerId: older.id, deploymentId: older.deploymentId, appId: s.app.id }];
    const withCache = await measureDisk(both);
    const extra = withCache.get(writer.id)! + withCache.get(older.id)! - measured.get(writer.id)!; // the 6 MB cache, once, not once per container
    expect(extra).toBeGreaterThan(5.5 * 1024 * 1024);
    expect(extra).toBeLessThan(8 * 1024 * 1024);
    const x = sampler();
    await sampleRound(x.deps, x.state); // starts the measurement in the background: this round does not wait for it
    await x.state.diskRunning;
    x.advance();
    await sampleRound(x.deps, x.state);
    expect((await rowOf(writer.deploymentId)).disk).toBeGreaterThan(23 * 1024 * 1024);
  }, 90_000);
});

describe("the timer", () => {
  it("takes one round for each minute, holds the lease, rolls the hour up, and does not stack a slow round", async () => {
    const one = await deployed("sleep 300");
    let now = nextMinute();
    const logged: string[] = [];
    const log = { warn: (o: Record<string, unknown>, m: string) => { logged.push(`${m} ${JSON.stringify(o)}`); }, error: (o: Record<string, unknown>, m: string) => { logged.push(`${m} ${JSON.stringify(o)}`); } };
    const u = startUsageScheduler({ db: t.db, clock: () => now, dataDir: t.deps.config.dataDir, holder: "me", manual: true, log });
    await u.tick();
    await u.tick(); // the same minute: nothing more
    expect(logged).toEqual([]);
    expect(await t.db.select().from(usageSample)).toHaveLength(1);
    expect(await t.db.select().from(hostSample)).toHaveLength(1);
    expect((await t.db.select().from(schedulerLease).where(eq(schedulerLease.name, "usage")))[0]!.holder).toBe("me");
    expect((await t.db.select().from(usageHourly))[0]).toMatchObject({ deploymentId: one.deploymentId, samples: 1 });
    // two ticks at once in a new minute are one round
    now = nextMinute();
    await Promise.all([u.tick(), u.tick()]);
    expect(await t.db.select().from(usageSample)).toHaveLength(2);
    // another holder waits
    const other = startUsageScheduler({ db: t.db, clock: () => new Date(now.getTime() + 10_000), dataDir: t.deps.config.dataDir, holder: "them", manual: true });
    await other.tick();
    expect((await t.db.select().from(schedulerLease).where(eq(schedulerLease.name, "usage")))[0]!.holder).toBe("me");
    await u.stop();
    await other.stop();
  });
});

describe("what a round costs", () => {
  it("reads eight containers: about a second for the first round (Docker's own two-sample reading), milliseconds after", async () => {
    for (let i = 0; i < 8; i++) await deployed("while :; do :; done", { memoryMb: 64, index: i });
    await new Promise((r) => setTimeout(r, 1500));
    const x = sampler();
    const timed = async () => { const t0 = performance.now(); const n = await sampleRound(x.deps, x.state); return { n, ms: Math.round(performance.now() - t0) }; };
    const first = await timed();
    x.advance();
    const second = await timed();
    console.info(`usage round, 8 containers: first ${first.ms} ms, next ${second.ms} ms`);
    expect([first.n, second.n]).toEqual([8, 8]);
    expect(second.ms).toBeLessThan(3_000);
    // the second round's CPU is the share since the first reading, so a busy loop is still about one core
    const rows = await t.db.select().from(usageSample).where(eq(usageSample.at, x.deps.clock()));
    expect(rows.every((r) => r.cpu > 5)).toBe(true);
  }, 90_000);
});
