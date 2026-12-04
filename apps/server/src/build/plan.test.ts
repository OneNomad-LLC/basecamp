import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { docker } from "../docker/client.ts";
import { inspectContainer, removeContainer, runContainer } from "../docker/containers.ts";
import { removeImage } from "../docker/images.ts";
import { ensureNetwork, removeNetwork } from "../docker/networks.ts";
import { BUILDER_PIDS_LIMIT, builderHostConfig, ensureBuilderImage, RailpackFailure, runRailpack } from "./railpack.ts";
import { type BuildPlan, BuildPlanError, BuildStepError, declaredArgs, executePlan, planBuild } from "./plan.ts";
import { slowIt } from "../../test/slow.ts";

const fixtures = resolve(import.meta.dirname, "../../../../e2e/fixtures");
const fx = (name: string) => join(fixtures, name);
const rand = () => randomBytes(5).toString("hex");
const run = rand();
const net = `nd-test-build-${run}`;
const limits = { cpus: 2, memoryBytes: 2 * 1024 ** 3 };
const images: string[] = [];
const containers: string[] = [];

async function buildFixture(name: string, plan?: BuildPlan, signal?: AbortSignal, watch?: (line: string) => void) {
  const p = plan ?? (await planBuild(fx(name)));
  const tag = `nd-test/${name}-${run}:1`;
  const owner = { appId: `app_${run}`, deploymentId: `dep_${rand()}` };
  const log: string[] = [];
  const started = Date.now();
  const build = executePlan(p, {
    contextDir: fx(name), tag, owner, limits, ...(signal ? { signal } : {}),
    onOutput: (l) => {
      log.push(l);
      watch?.(l);
    },
  });
  return { p, tag, owner, log, build, started };
}

/** Run the built image and fetch `path` from it through the published port. */
async function fetchFrom(tag: string, owner: { appId: string; deploymentId: string }, port: number, path: string): Promise<Response> {
  const id = await runContainer({
    image: tag, name: `nd-test-${rand()}`, owner, network: net, port, publishPort: true, env: { PORT: String(port) },
  });
  containers.push(id);
  for (let i = 0; i < 120; i++) {
    const info = await inspectContainer(id);
    if (info?.publishedAddress) {
      try {
        const res = await fetch(`http://${info.publishedAddress.host}:${info.publishedAddress.port}${path}`);
        if (res.status !== 502) return res;
      } catch {
        // not listening yet
      }
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("the app never answered");
}

describe("planBuild", () => {
  it("uses the Dockerfile when there is one, and reads the port from EXPOSE", async () => {
    const plan = await planBuild(fx("dockerfile-app"));
    expect(plan).toMatchObject({ method: "dockerfile", dockerfile: "Dockerfile", rootDirectory: ".", port: 8080 });
    expect(plan.summary).toMatch(/Dockerfile/);
    expect(JSON.parse(JSON.stringify(plan))).toEqual(plan);
  });

  it("detects Next.js and its version from package.json", async () => {
    const plan = await planBuild(fx("nextjs"));
    expect(plan.method).toBe("automatic");
    expect(plan.stack).toEqual({ name: "Next.js", version: "16.2.1", source: "package.json" });
    expect(plan.summary).toBe("Next.js 16.2.1 from package.json (automatic build)");
    expect(plan.port).toBe(3000);
    expect(plan.warnings).toEqual([]);
  });

  it("marks a Next.js app (automatic or Dockerfile build) and nothing else (task 5.2)", async () => {
    expect((await planBuild(fx("nextjs"))).framework).toBe("nextjs");
    expect((await planBuild(fx("nextjs-isr"))).framework).toBe("nextjs");
    expect((await planBuild(fx("node-api"))).framework).toBeUndefined();
    expect((await planBuild(fx("static-site"))).framework).toBeUndefined();
    expect((await planBuild(fx("dockerfile-app"))).framework).toBeUndefined();
    const dir = await mkdtemp(join(tmpdir(), "nd-planfw-"));
    try {
      await writeFile(join(dir, "Dockerfile"), "FROM busybox:1.36\n");
      await writeFile(join(dir, "package.json"), JSON.stringify({ dependencies: { next: "^16.0.0" } }));
      expect((await planBuild(dir)).framework).toBe("nextjs");
      await writeFile(join(dir, "package.json"), "not json");
      expect((await planBuild(dir)).framework).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("detects a plain Node API and warns that it has no lockfile", async () => {
    const plan = await planBuild(fx("node-api"));
    expect(plan.stack).toEqual({ name: "Node.js", version: "22", source: "package.json engines" });
    expect(plan.warnings).toEqual([expect.stringMatching(/No lockfile/)]);
  });

  it("detects a static site", async () => {
    const plan = await planBuild(fx("static-site"));
    expect(plan).toMatchObject({ method: "automatic", stack: { name: "Static site" } });
  });

  it("plans the broken fixture normally: it only fails when built", async () => {
    expect((await planBuild(fx("broken"))).method).toBe("automatic");
  });

  it("a Dockerfile wins even when package.json is there, and commands are flagged as ignored", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nd-plan-"));
    try {
      await writeFile(join(dir, "Dockerfile"), "FROM busybox:1.36\n");
      await writeFile(join(dir, "package.json"), "{}");
      const plan = await planBuild(dir, { buildCommand: "make" });
      expect(plan.method).toBe("dockerfile");
      expect(plan.warnings).toEqual([expect.stringMatching(/ignored/)]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("honours the root directory and keeps the user's commands", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nd-plan-"));
    try {
      await mkdir(join(dir, "apps/web"), { recursive: true });
      await writeFile(join(dir, "apps/web/package.json"), JSON.stringify({ dependencies: { next: "^15.0.0" }, scripts: { start: "next start -p 4000" } }));
      const plan = await planBuild(dir, { rootDirectory: "apps/web", startCommand: "node x.js" });
      expect(plan).toMatchObject({ rootDirectory: "apps/web", port: 4000, commands: { start: "node x.js", install: null, build: null } });
      expect(plan.stack?.version).toBe("15.0.0");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects an unrecognisable directory with a hint that names the files it looks for", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nd-plan-"));
    try {
      await writeFile(join(dir, "notes.txt"), "hello");
      const err = await planBuild(dir).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BuildPlanError);
      const { hint } = err as BuildPlanError;
      expect(hint).toMatch(/Dockerfile/);
      expect(hint).toMatch(/package.json/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses a forced Dockerfile build with no Dockerfile, and a root directory outside the upload", async () => {
    await expect(planBuild(fx("node-api"), { builder: "dockerfile" })).rejects.toBeInstanceOf(BuildPlanError);
    await expect(planBuild(fx("node-api"), { rootDirectory: "../x" })).rejects.toBeInstanceOf(BuildPlanError);
    await expect(planBuild(fx("node-api"), { rootDirectory: "nope" })).rejects.toBeInstanceOf(BuildPlanError);
  });
});

describe("executePlan (real Docker)", () => {
  beforeAll(async () => {
    await ensureNetwork(net);
    await ensureBuilderImage();
  }, 120_000);

  afterAll(async () => {
    for (const c of containers) await removeContainer(c, { force: true }).catch(() => undefined);
    for (const i of images) await removeImage(i, { force: true }).catch(() => undefined);
    await docker().getVolume(`nomad-buildcache-app_${run}`).remove().catch(() => undefined);
    await removeNetwork(net).catch(() => undefined);
  }, 120_000);

  it("builds the Dockerfile fixture, runs it and answers /health", async () => {
    const b = await buildFixture("dockerfile-app");
    const id = await b.build;
    images.push(b.tag);
    expect(id).toMatch(/^sha256:/);
    expect(b.log[0]).toBe(b.p.summary);
    const res = await fetchFrom(b.tag, b.owner, 8080, "/health");
    expect(res.status).toBe(200);
    console.log(`dockerfile-app built in ${Date.now() - b.started}ms`);
  });

  slowIt("builds the Node API automatically under limits, runs it and answers /health", async () => {
    const b = await buildFixture("node-api");
    const id = await b.build;
    images.push(b.tag);
    expect(id).toMatch(/^sha256:/);
    expect(b.log.join("\n")).toMatch(/==> build/);
    const res = await fetchFrom(b.tag, b.owner, 3000, "/health");
    expect(await res.json()).toEqual({ ok: true });
    console.log(`node-api built in ${Date.now() - b.started}ms`);
  }, 240_000);

  slowIt("passes the user's build command to the automatic builder", async () => {
    // The broken fixture only fails because of its build script: overriding the command makes it build.
    const plan = await planBuild(fx("broken"), { buildCommand: "echo custom-build-ran" });
    const b = await buildFixture("broken", plan);
    await b.build;
    images.push(b.tag);
    expect(b.log.join("\n")).toMatch(/custom-build-ran/);
  }, 240_000);

  it("builds the static site automatically and serves /health", async () => {
    const b = await buildFixture("static-site");
    await b.build;
    images.push(b.tag);
    const res = await fetchFrom(b.tag, b.owner, 80, "/health");
    expect(res.status).toBe(200);
    console.log(`static-site built in ${Date.now() - b.started}ms`);
  }, 240_000);

  // Two automatic builds run at once (the build group allows two). They once shared one temporary image name.
  slowIt("two automatic builds at the same time each end up with their own app", async () => {
    const one = { appId: `app_${rand()}`, deploymentId: `dep_${rand()}` };
    const two = { appId: `app_${rand()}`, deploymentId: `dep_${rand()}` };
    const tags = [`nd-test/par-a-${run}:1`, `nd-test/par-b-${run}:1`];
    const mk = async (name: string, tag: string, owner: { appId: string; deploymentId: string }) =>
      executePlan(await planBuild(fx(name)), { contextDir: fx(name), tag, owner, limits });
    try {
      const [a, b] = await Promise.all([mk("static-site", tags[0]!, one), mk("node-api", tags[1]!, two)]);
      images.push(...tags);
      expect(a).not.toBe(b);
      const [ra, rb] = [
        await (await fetchFrom(tags[0]!, one, 80, "/")).text(),
        await (await fetchFrom(tags[1]!, two, 3000, "/")).text(),
      ];
      expect(ra).not.toBe(rb);
    } finally {
      for (const o of [one, two]) await docker().getVolume(`nomad-buildcache-${o.appId}`).remove().catch(() => undefined);
    }
  }, 240_000);

  it("B14: the builder container has a process limit, no privilege and no host mounts", () => {
    expect(builderHostConfig(limits, "cache-vol", { seccomp: "{}", network: "nomad-build" })).toMatchObject({
      PidsLimit: BUILDER_PIDS_LIMIT, Privileged: false, NetworkMode: "nomad-build", Memory: limits.memoryBytes, MemorySwap: limits.memoryBytes, Binds: ["cache-vol:/home/user/.local/share/buildkit"],
    });
    expect(BUILDER_PIDS_LIMIT).toBeGreaterThan(0);
  });

  slowIt("B11: stops a build whose image is larger than the cap, with nothing left on disk or in Docker", async () => {
    const owner = { appId: `app_${run}`, deploymentId: `dep_${rand()}` };
    const tag = `nd-test/capped-${run}:1`;
    const err = await runRailpack({ contextDir: fx("static-site"), tag, owner, limits, commands: {}, maxImageBytes: 100_000 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RailpackFailure);
    expect((err as RailpackFailure).step).toBe("image size");
    expect((err as RailpackFailure).message).toMatch(/larger than/);
    const left = await docker().listContainers({ all: true, filters: { label: [`dev.nomad-deploy.app=app_${run}`] } });
    expect(left.filter((c) => c.Labels["dev.nomad-deploy.role"] === "builder")).toEqual([]);
  }, 240_000);

  it("stops a running automatic build when the signal aborts, and leaves no builder container", async () => {
    const ac = new AbortController();
    const b = await buildFixture("node-api", undefined, ac.signal, (l) => /^==> analyse/.test(l) && ac.abort());
    const err = await b.build.then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(BuildStepError);
    expect((err as BuildStepError).message).toMatch(/cancelled/);
    const left = await docker().listContainers({ all: true, filters: { label: [`dev.nomad-deploy.app=app_${run}`] } });
    expect(left.filter((c) => c.Labels["dev.nomad-deploy.role"] === "builder")).toEqual([]);
  }, 120_000);

  it("stops a Dockerfile build when the signal aborts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nd-abort-"));
    try {
      await writeFile(join(dir, "Dockerfile"), "FROM busybox:1.36\nRUN sleep 60\n");
      const ac = new AbortController();
      const plan = await planBuild(dir);
      const build = executePlan(plan, {
        contextDir: dir, tag: `nd-test/abort-${run}:1`, owner: { appId: `app_${run}` }, limits, signal: ac.signal,
        onOutput: (l) => /Step \d+\/\d+ : RUN sleep/.test(l) && ac.abort(),
      });
      await expect(build).rejects.toBeInstanceOf(BuildStepError);
      await expect(build).rejects.toMatchObject({ message: expect.stringMatching(/cancelled/) });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // Cold, this build takes over a minute (about 80s here), longer than the 60s test default.
  slowIt("builds the Next.js fixture automatically and serves / and /health", async () => {
    const b = await buildFixture("nextjs");
    await b.build;
    images.push(b.tag);
    const res = await fetchFrom(b.tag, b.owner, 3000, "/health");
    expect(await res.json()).toEqual({ ok: true });
    console.log(`nextjs built in ${Date.now() - b.started}ms`);
  }, 240_000);

  slowIt("fails the broken fixture with the failing step and the output recorded", async () => {
    const b = await buildFixture("broken");
    const err = await b.build.then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(BuildStepError);
    const e = err as BuildStepError;
    expect(e.method).toBe("automatic");
    expect(e.step).toBe("build: npm run build");
    expect(e.logTail.join("\n")).toMatch(/failed on purpose/);
    expect(e.cause).toBeDefined();
    console.log(`broken failed in ${Date.now() - b.started}ms at step: ${e.step}`);
  }, 240_000);

  it("records the failing Dockerfile step with the DockerError preserved", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nd-bad-"));
    try {
      await writeFile(join(dir, "Dockerfile"), "FROM busybox:1.36\nRUN exit 3\n");
      const plan = await planBuild(dir);
      const tag = `nd-test/bad-${run}:1`;
      const err = await executePlan(plan, { contextDir: dir, tag, owner: { appId: `app_${run}` }, limits }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BuildStepError);
      expect((err as BuildStepError).step).toMatch(/Step \d+\/\d+ : RUN exit 3/);
      expect(((err as BuildStepError).cause as { code: string }).code).toBe("build_failed");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("declaredArgs", () => {
  it("lists the names a Dockerfile declares with ARG, with or without a default, and nothing else", () => {
    const text = 'FROM x\nARG A\n  arg B=1\nARG C D=2\nENV E=3\nRUN echo "ARG F"\n# ARG G\n';
    expect([...declaredArgs(text)].sort()).toEqual(["A", "B", "C", "D"]);
  });
});
