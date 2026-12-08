import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { docker } from "../../src/docker/client.ts";
import { type ContainerInfo, inspectContainer, listContainers, removeContainer, runContainer, setRestartPolicy, stopContainer } from "../../src/docker/containers.ts";
import { DockerError } from "../../src/docker/errors.ts";
import { buildImage, ensureImagePulled, listImages, removeImage } from "../../src/docker/images.ts";
import { LABEL_MANAGED } from "../../src/docker/labels.ts";
import { type LogEntry, streamLogs } from "../../src/docker/logs.ts";
import { ensureNetwork, removeNetwork } from "../../src/docker/networks.ts";
import { connectToNetwork, disconnectFromNetwork, ensureProjectNetwork, listProjectNetworks, removeProjectNetwork } from "../../src/docker/project-networks.ts";
import { getStats } from "../../src/docker/stats.ts";
import { buildCacheVolume, removeVolume } from "../../src/docker/volumes.ts";

const BASE = "busybox:1.36";
const rand = () => randomBytes(5).toString("hex");
const run = rand();
const owner = { appId: `app_${run}`, deploymentId: `dep_${run}` };
const netName = `nd-test-${run}`;
const tag = `nd-test/app-${run}:1`;
const started: string[] = [];
let ctxDir: string;
let foreign: string | undefined;

async function start(options: Partial<Parameters<typeof runContainer>[0]> & { image: string }): Promise<string> {
  const id = await runContainer({ name: `nd-test-${rand()}`, owner, network: netName, ...options });
  started.push(id);
  return id;
}

async function until<T>(fn: () => Promise<T | undefined | false>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 250));
  }
}

beforeAll(async () => {
  await ensureImagePulled(BASE);
  await ensureNetwork(netName);
  ctxDir = await mkdtemp(join(tmpdir(), "nd-docker-"));
  await writeFile(
    join(ctxDir, "Dockerfile"),
    [
      `FROM ${BASE}`,
      "RUN echo building-step",
      "HEALTHCHECK --interval=1s --timeout=1s --retries=2 CMD wget -qO- http://127.0.0.1:8080/ || exit 1",
      'CMD ["sh", "-c", "echo out-line; echo err-line >&2; mkdir -p /www && echo hi > /www/index.html && exec httpd -f -p 8080 -h /www"]',
    ].join("\n"),
  );
}, 120_000);

afterAll(async () => {
  for (const id of started) await removeContainer(id, { force: true }).catch(() => undefined);
  if (foreign) await docker().getContainer(foreign).remove({ force: true }).catch(() => undefined);
  await removeImage(tag, { force: true }).catch(() => undefined);
  await removeNetwork(netName).catch(() => undefined);
  if (ctxDir) await rm(ctxDir, { recursive: true, force: true });
});

describe("docker module against the real daemon", () => {
  it("ensureNetwork is idempotent", async () => {
    const a = await ensureNetwork(netName);
    const b = await ensureNetwork(netName);
    expect(a).toBe(b);
    await expect(ensureNetwork("host")).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("builds an image with limits, streams output, and labels it", async () => {
    const lines: string[] = [];
    const id = await buildImage({
      contextDir: ctxDir,
      tag,
      owner,
      memoryBytes: 256 * 1024 * 1024,
      cpus: 1,
      onOutput: (l) => lines.push(l),
    });
    expect(id).toMatch(/^sha256:/);
    expect(lines.some((l) => l.includes("building-step"))).toBe(true);
    const images = await listImages(owner);
    expect(images.map((i) => i.tags).flat()).toContain(tag);
    expect((await listImages({ appId: "app_nobody" })).length).toBe(0);
  });

  it("a failing build rejects with build_failed and the failing step", async () => {
    const bad = await mkdtemp(join(tmpdir(), "nd-docker-bad-"));
    try {
      await writeFile(join(bad, "Dockerfile"), `FROM ${BASE}\nRUN exit 3\n`);
      const err = await buildImage({ contextDir: bad, tag: `nd-test/bad-${run}:1`, owner }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DockerError);
      expect((err as DockerError).code).toBe("build_failed");
      expect((err as DockerError).step).toMatch(/RUN exit 3/);
    } finally {
      await rm(bad, { recursive: true, force: true });
    }
  });

  let info: ContainerInfo;
  let id: string;

  it("B14: a process limit stops a fork bomb at the limit", async () => {
    // 200 background processes in a container that may hold 20: the shell reports that it cannot fork and gives up.
    const bomb = await start({ image: tag, pidsLimit: 20, command: ["sh", "-c", "i=0; while [ $i -lt 200 ]; do sleep 30 & i=$((i+1)); done; echo all started"] });
    const out = await until(async () => {
      const text = (await docker().getContainer(bomb).logs({ stdout: true, stderr: true })).toString("utf8");
      return text.includes("can't fork") || text.includes("all started") ? text : undefined;
    });
    expect(out).toContain("can't fork");
    expect(out).not.toContain("all started");
    await removeContainer(bomb, { force: true }); // the image-removal test below needs the image unused
  });

  it("runs a container with limits, labels and a published port, and inspects it", async () => {
    id = await start({ image: tag, port: 8080, publishPort: true, cpus: 0.5, memoryBytes: 64 * 1024 * 1024, env: { FOO: "bar" } });
    info = await until(async () => {
      const i = await inspectContainer(id);
      return i?.health === "healthy" ? i : undefined;
    });
    expect(info.running).toBe(true);
    expect(info.owner).toEqual(owner);
    expect(info.internalAddress?.port).toBe(8080);
    expect(info.publishedAddress?.host).toBe("127.0.0.1");

    const raw = await docker().getContainer(id).inspect();
    expect(raw.HostConfig.Memory).toBe(64 * 1024 * 1024);
    expect(raw.HostConfig.NanoCpus).toBe(5e8);
    expect(raw.HostConfig.Privileged).toBe(false);
    expect(raw.HostConfig.CapDrop).toEqual(["NET_RAW"]);
    expect(raw.HostConfig.NetworkMode).toBe(netName);
    expect(raw.HostConfig.Binds ?? []).toEqual([]);
    expect(raw.Config.Labels[LABEL_MANAGED]).toBe("true");
    expect(raw.HostConfig.LogConfig).toEqual({ Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } });
    expect(raw.HostConfig.PidsLimit).toBe(2048); // B14: a default process limit

    const res = await fetch(`http://127.0.0.1:${info.publishedAddress?.port}/`);
    expect(await res.text()).toContain("hi");
  });

  it("leaves the log driver alone when rotation is switched off", async () => {
    const other = await start({ image: BASE, command: ["sleep", "30"], logRotation: false });
    const logConfig = (await docker().getContainer(other).inspect()).HostConfig.LogConfig;
    expect(logConfig?.Config ?? {}).not.toHaveProperty("max-size");
  });

  it("changes the restart policy of a running container", async () => {
    const other = await start({ image: BASE, command: ["sleep", "30"] });
    expect((await docker().getContainer(other).inspect()).HostConfig.RestartPolicy?.Name).toBe("no");
    await setRestartPolicy(other, "unless-stopped");
    expect((await docker().getContainer(other).inspect()).HostConfig.RestartPolicy?.Name).toBe("unless-stopped");
  });

  it("removes a volume, and a missing volume is success", async () => {
    const name = `nd-test-vol-${rand()}`;
    await docker().createVolume({ Name: name });
    await removeVolume(name);
    await expect(docker().getVolume(name).inspect()).rejects.toMatchObject({ statusCode: 404 });
    await removeVolume(name);
    expect(buildCacheVolume("app_a/b")).toBe("nomad-buildcache-app_a_b");
  });

  it("lists containers by label only", async () => {
    foreign = (await docker().createContainer({ name: `nd-test-foreign-${rand()}`, Image: BASE, Cmd: ["true"] })).id;
    const mine = await listContainers(owner);
    expect(mine.map((c) => c.id)).toContain(id);
    const all = await listContainers();
    expect(all.map((c) => c.id)).not.toContain(foreign);
    expect((await listContainers({ appId: "app_nobody" })).length).toBe(0);
  });

  it("refuses to stop or remove containers it did not create", async () => {
    await expect(removeContainer(foreign as string, { force: true })).rejects.toMatchObject({ code: "not_managed" });
    await expect(stopContainer(foreign as string)).rejects.toMatchObject({ code: "not_managed" });
    await expect(removeImage(BASE)).rejects.toMatchObject({ code: "not_managed" });
  });

  it("streams logs, with tail and follow", async () => {
    const got: LogEntry[] = [];
    await streamLogs(id, (e) => got.push(e));
    expect(got.find((e) => e.line === "out-line")?.stream).toBe("stdout");
    expect(got.find((e) => e.line === "err-line")?.stream).toBe("stderr");

    const tailed: LogEntry[] = [];
    await streamLogs(id, (e) => tailed.push(e), { tail: 1 });
    expect(tailed.length).toBe(1);

    const future: LogEntry[] = [];
    await streamLogs(id, (e) => future.push(e), { since: new Date(Date.now() + 60_000) });
    expect(future.length).toBe(0);

    // Follow: a second container prints later; abort ends the stream.
    const talker = await start({ image: BASE, command: ["sh", "-c", "sleep 1; echo later; sleep 30"] });
    const seen: string[] = [];
    const ac = new AbortController();
    const done = streamLogs(talker, (e) => {
      seen.push(e.line);
      if (e.line === "later") ac.abort();
    }, { follow: true, signal: ac.signal });
    await done;
    expect(seen).toContain("later");
  });

  it("returns one-shot stats", async () => {
    const s = await getStats(id);
    expect(s.memoryBytes).toBeGreaterThan(0);
    expect(s.memoryLimitBytes).toBe(64 * 1024 * 1024);
    expect(s.cpuPercent).toBeGreaterThanOrEqual(0);
    expect(s.networkRxBytes).toBeGreaterThanOrEqual(0);
  });

  it("reports exit code and OOM for a container that dies", async () => {
    const dead = await start({ image: BASE, command: ["sh", "-c", "exit 7"] });
    const i = await until(async () => {
      const x = await inspectContainer(dead);
      return x && !x.running ? x : undefined;
    });
    expect(i.exitCode).toBe(7);
    expect(i.oomKilled).toBe(false);
  });

  it("stop and remove are idempotent", async () => {
    await stopContainer(id, { timeoutSeconds: 1 });
    expect((await inspectContainer(id))?.running).toBe(false);
    await stopContainer(id);
    await removeContainer(id);
    await removeContainer(id);
    await stopContainer(id);
    expect(await inspectContainer(id)).toBeUndefined();
  });

  it("maps errors to clear codes", async () => {
    await expect(runContainer({ image: `nd-test/missing-${run}:1`, name: `nd-test-${rand()}`, owner, network: netName })).rejects.toMatchObject({
      code: "image_not_found",
    });
    await expect(runContainer({ image: BASE, name: "x", owner, network: "host" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(streamLogs(`nd-test-gone-${run}`, () => undefined)).rejects.toMatchObject({ code: "container_not_found" });
    const name = `nd-test-${rand()}`;
    started.push(await runContainer({ image: BASE, name, owner, network: netName, command: ["sleep", "30"] }));
    await expect(runContainer({ image: BASE, name, owner, network: netName })).rejects.toMatchObject({ code: "container_name_conflict" });
  });

  // Pins "unable to find image sha256:...": removing one app's image must not delete layers another build is using.
  it("removing an image does not break a build that shares its layers and is still running", async () => {
    const mk = async (extra: string) => {
      const d = await mkdtemp(join(tmpdir(), "nd-docker-share-"));
      await writeFile(join(d, "Dockerfile"), `FROM ${BASE}
RUN echo shared-${run}
${extra}`);
      return d;
    };
    const a = await mk("");
    const b = await mk("RUN sleep 4 && echo second-step\n");
    const tagA = `nd-test/share-a-${run}:1`;
    const tagB = `nd-test/share-b-${run}:1`;
    try {
      await buildImage({ contextDir: a, tag: tagA, owner: { appId: `app_share${run}` } });
      let sleeping: () => void = () => undefined;
      const reached = new Promise<void>((r) => (sleeping = r));
      const building = buildImage({
        contextDir: b, tag: tagB, owner: { appId: `app_share${run}` },
        onOutput: (l) => /Step 3\/\d+ : RUN sleep/.test(l) && sleeping(),
      });
      await reached; // B has taken the shared layer from the cache and is running the step after it
      await removeImage(tagA, { force: true });
      await expect(building).resolves.toMatch(/^sha256:/);
    } finally {
      await removeImage(tagA, { force: true }).catch(() => undefined);
      await removeImage(tagB, { force: true }).catch(() => undefined);
      await rm(a, { recursive: true, force: true });
      await rm(b, { recursive: true, force: true });
    }
  });

  it("removes an image it built, and tolerates it being gone", async () => {
    await removeImage(tag, { force: true });
    await removeImage(tag);
    expect((await listImages(owner)).length).toBe(0);
  });
});

describe("project networks", () => {
  const prjA = `prj_a${run}`;
  const prjB = `prj_b${run}`;
  const proxy = `nd-test-proxy-${run}`;
  const legacy = `nd-test-legacy-${run}`;
  const serve = ["sh", "-c", "mkdir -p /www && echo hi > /www/index.html && exec httpd -f -p 8080 -h /www"];
  const names: string[] = [];
  const web = async (project: string, command = serve) => {
    const name = `nd-test-${rand()}`;
    names.push(name);
    await runContainer({ image: BASE, name, owner, network: (await ensureProjectNetwork(project, { pool: "10.201.0.0/16", platform: [proxy] })).name, command, port: 8080 });
    return name;
  };
  const subnetOf = async (p: string): Promise<string | undefined> => (await docker().getNetwork(`nomad-prj-${p}`).inspect()).IPAM?.Config?.[0]?.Subnet;
  /** Whether `from` can fetch `url`: busybox wget's exit code. */
  async function reach(from: string, url: string): Promise<boolean> {
    const exec = await docker().getContainer(from).exec({ Cmd: ["wget", "-q", "-O", "-", "-T", "3", url], AttachStdout: true, AttachStderr: true });
    const stream = await exec.start({});
    await new Promise<void>((r) => { stream.on("end", r); stream.on("close", r); stream.resume(); });
    return (await exec.inspect()).ExitCode === 0;
  }

  beforeAll(async () => {
    names.push(proxy);
    await docker().createContainer({ name: proxy, Image: BASE, Cmd: ["sleep", "300"], Labels: { [LABEL_MANAGED]: "true" } }).then((c) => c.start());
  }, 60_000);

  afterAll(async () => {
    for (const n of names) await removeContainer(n, { force: true }).catch(() => undefined);
    await docker().getContainer(proxy).remove({ force: true }).catch(() => undefined);
    for (const n of [...(await listProjectNetworks()).filter((x) => x.endsWith(run)), legacy]) await removeNetwork(n).catch(() => undefined);
  }, 60_000);

  it("keeps apps of different projects apart, lets apps of one project and the proxy reach each other by name", async () => {
    const [a1, a2, b1] = [await web(prjA), await web(prjA), await web(prjB)];
    await until(() => reach(proxy, `http://${a1}:8080/`).catch(() => false));
    expect(await subnetOf(prjA)).toMatch(/^10\.201\.\d+\.0\/24$/);
    expect(await reach(a1, `http://${a2}:8080/`)).toBe(true);
    expect(await reach(proxy, `http://${a1}:8080/`)).toBe(true);
    expect(await reach(proxy, `http://${b1}:8080/`)).toBe(true);
    expect(await reach(a1, `http://${b1}:8080/`)).toBe(false);
    const b1Ip = (await inspectContainer(b1))!.internalAddress!.host;
    expect(await reach(a1, `http://${b1Ip}:8080/`)).toBe(false);
    expect((await inspectContainer(b1))!.networks).toEqual([`nomad-prj-${prjB}`]);
    const subnets = await Promise.all([prjA, prjB].map(subnetOf));
    expect(new Set(subnets).size).toBe(2);
    // Called again: same network, same subnet, nothing changes.
    await ensureProjectNetwork(prjA, { pool: "10.201.0.0/16", platform: [proxy, `nd-test-absent-${run}`] });
    expect(await subnetOf(prjA)).toBe(subnets[0]);
  }, 120_000);

  it("moves a running container from a shared network to its project's without a restart, and it still works after one", async () => {
    await ensureNetwork(legacy);
    const old = `nd-test-${rand()}`;
    names.push(old);
    await runContainer({ image: BASE, name: old, owner, network: legacy, command: serve, restart: "unless-stopped" });
    const before = (await inspectContainer(old))!.startedAt;
    const peer = await web(prjA);
    const net = (await ensureProjectNetwork(prjA, { pool: "10.201.0.0/16", platform: [proxy] })).name;
    expect(await connectToNetwork(net, old)).toBe(true);
    expect(await connectToNetwork(net, old)).toBe(true); // already there is fine
    expect(await connectToNetwork(net, `nd-test-absent-${run}`)).toBe(false);
    await disconnectFromNetwork(legacy, old);
    await disconnectFromNetwork(legacy, old); // and so is not being there
    const after = (await inspectContainer(old))!;
    expect(after.networks).toEqual([net]);
    expect(after.startedAt).toEqual(before);
    expect(await reach(proxy, `http://${old}:8080/`)).toBe(true);
    expect(await reach(peer, `http://${old}:8080/`)).toBe(true);
    await docker().getContainer(old).restart({ t: 1 });
    await until(() => reach(proxy, `http://${old}:8080/`).catch(() => false));
    expect((await inspectContainer(old))!.networks).toEqual([net]);
  }, 120_000);

  it("removes a project's network once its apps are gone, and leaves the proxy running", async () => {
    for (const n of names) if (n !== proxy) await removeContainer(n, { force: true });
    await removeProjectNetwork(prjA, [proxy]);
    await removeProjectNetwork(prjB, [proxy]);
    await removeProjectNetwork(prjB, [proxy]); // gone already is fine
    expect((await listProjectNetworks()).filter((n) => n.endsWith(run))).toEqual([]);
    expect((await docker().getContainer(proxy).inspect()).State.Running).toBe(true);
  }, 60_000);
});
