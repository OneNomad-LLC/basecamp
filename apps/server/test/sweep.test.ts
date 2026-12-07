import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { docker } from "../src/docker/client.ts";
import { LABEL_TEST_RUN, testRunLabels } from "../src/docker/labels.ts";
import { sweepTestLeftovers } from "./sweep.ts";

const IMAGE = "busybox:1.36";
const made: string[] = [];
const networks: string[] = [];

afterAll(async () => {
  for (const id of made) await docker().getContainer(id).remove({ force: true }).catch(() => undefined);
  for (const id of networks) await docker().getNetwork(id).remove().catch(() => undefined);
});

async function create(labels: Record<string, string>): Promise<string> {
  const c = await docker().createContainer({ Image: IMAGE, name: `nd-sweep-${randomBytes(4).toString("hex")}`, Cmd: ["sleep", "300"], Labels: labels });
  made.push(c.id);
  return c.id;
}
const exists = (id: string) => docker().getContainer(id).inspect().then(() => true, () => false);

describe("testRunLabels", () => {
  it("labels only when the suite has set CAMP_TEST_RUN", () => {
    expect(testRunLabels({})).toEqual({});
    expect(testRunLabels({ CAMP_TEST_RUN: "123" })).toEqual({ [LABEL_TEST_RUN]: "123" });
  });
});

describe("the start-of-run sweep", () => {
  it("removes containers and networks of a test run that has ended, and nothing else", async () => {
    await new Promise<void>((resolve, reject) => docker().pull(IMAGE, (e: unknown, stream: NodeJS.ReadableStream) =>
      e ? reject(e as Error) : docker().modem.followProgress(stream, (err: unknown) => (err ? reject(err as Error) : resolve()))));
    const endedPid = String(spawnSync(process.execPath, ["-e", ""]).pid); // a process id that was just used and is free again
    const stale = await create({ [LABEL_TEST_RUN]: endedPid });
    const staleNet = (await docker().createNetwork({ Name: `nd-sweep-${randomBytes(4).toString("hex")}`, Labels: { [LABEL_TEST_RUN]: endedPid } })).id;
    networks.push(staleNet);
    const running = await create({ [LABEL_TEST_RUN]: String(process.pid) }); // a run that is still going
    const other = await create({}); // not ours: no test label
    const managedOnly = await create({ "dev.nomad-deploy.managed": "true" }); // a real install's kind of container

    const removed = await sweepTestLeftovers();

    expect(removed.containers).toBeGreaterThanOrEqual(1);
    expect(removed.networks).toBeGreaterThanOrEqual(1);
    expect(await exists(stale)).toBe(false);
    await expect(docker().getNetwork(staleNet).inspect()).rejects.toMatchObject({ statusCode: 404 });
    expect(await exists(running)).toBe(true);
    expect(await exists(other)).toBe(true);
    expect(await exists(managedOnly)).toBe(true);
  }, 120_000);
});
