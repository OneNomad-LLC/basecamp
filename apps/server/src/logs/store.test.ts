import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { removeContainer, runContainer } from "../docker/containers.ts";
import { ensureImagePulled } from "../docker/images.ts";
import { ensureNetwork, removeNetwork } from "../docker/networks.ts";
import {
  FINAL_SYSTEM_LINES,
  type LogRecord,
  type LogStep,
  type LogTarget,
  appendLog,
  closeLog,
  deleteLogs,
  followLogs,
  lastLines,
  readLogs,
  readRuntimeLogs,
  redact,
  toLogLine,
} from "./store.ts";

let dataDir: string;
let target: LogTarget;
const build = (text: string, stream: "stdout" | "stderr" | "system" = "stdout") => ({ stream, step: "build" as const, text });
const texts = (r: LogRecord[]) => r.map((x) => x.text);
const tick = () => new Promise((r) => setTimeout(r, 25));
/** Waits for a state, not for a time: a follower on a loaded machine may take far longer than a tick to deliver. */
async function until(ok: () => boolean, ms = 30_000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "nd-logs-"));
  target = { dataDir, deploymentId: newId(idPrefixes.deployment) };
});
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

describe("lastLines reads the end of the file (B11)", () => {
  it("gives the same lines as reading everything, in a log far larger than its read window", async () => {
    const big = "x".repeat(4000);
    for (let i = 0; i < 400; i++) await appendLog(target, { stream: "stdout", step: i < 3 ? "build" : "runtime", text: `line ${i} ${big}` });
    await appendLog(target, { stream: "stdout", step: "build", text: "the last build line" });
    expect(texts(await lastLines(target, 3))).toEqual(texts((await readLogs(target)).slice(-3)));
    const builds = await lastLines(target, 20, "build");
    expect(builds).toHaveLength(4); // asked for 20, only 4 exist: all of them, found by reading further back
    expect(builds.at(0)?.text).toMatch(/^line 0 /);
    expect(builds.at(-1)?.text).toBe("the last build line");
    expect(await lastLines({ dataDir, deploymentId: newId(idPrefixes.deployment) }, 5)).toEqual([]);
  });
});

describe("append and read", () => {
  it("round-trips lines in order and converts to the API line shape", async () => {
    await appendLog(target, build("one"));
    await appendLog(target, { stream: "stderr", step: "health_check", text: "two" });
    const lines = await readLogs(target);
    expect(texts(lines)).toEqual(["one", "two"]);
    expect(lines[1]).toMatchObject({ stream: "stderr", step: "health_check" });
    expect(toLogLine(lines[1]!)).toEqual({ timestamp: lines[1]!.timestamp, stream: "stderr", line: "two", step: "health_check" });
    // The running app's output belongs to no step; a line stored under an old step name gets the new one.
    expect(toLogLine({ ...lines[1]!, step: "runtime" }).step).toBeNull();
    expect(toLogLine({ ...lines[1]!, step: "start container" as LogStep }).step).toBe("start_container");
  });

  it("reads nothing for a deployment with no log", async () => {
    expect(await readLogs(target)).toEqual([]);
  });

  it("filters by tail, since and step", async () => {
    const t0 = Date.parse("2026-01-01T00:00:00Z");
    for (let i = 0; i < 5; i++) await appendLog(target, { ...build(`b${i}`), timestamp: new Date(t0 + i * 1000) });
    await appendLog(target, { stream: "system", step: "switch_traffic", text: "sw", timestamp: new Date(t0 + 5000) });
    expect(texts(await readLogs(target, { tail: 2 }))).toEqual(["b4", "sw"]);
    expect(texts(await readLogs(target, { since: new Date(t0 + 3000) }))).toEqual(["b3", "b4", "sw"]);
    expect(texts(await readLogs(target, { step: "build", tail: 2 }))).toEqual(["b3", "b4"]);
    expect(texts(await lastLines(target, 1, "build"))).toEqual(["b4"]);
    expect(texts(await lastLines(target, 3))).toEqual(["b3", "b4", "sw"]);
  });

  it("keeps order across many rapid appends that are not awaited one by one", async () => {
    const n = 500;
    const pending = Array.from({ length: n }, (_, i) => appendLog(target, build(`l${i}`)));
    expect(texts(await readLogs(target))).toEqual(Array.from({ length: n }, (_, i) => `l${i}`));
    await Promise.all(pending);
  });
});

describe("id safety", () => {
  it("refuses an id that is not a deployment id", async () => {
    for (const deploymentId of ["../evil", "dep_../../x", "app_" + "0".repeat(26), "", "dep_short"]) {
      const bad = { dataDir, deploymentId };
      await expect(appendLog(bad, build("x"))).rejects.toMatchObject({ error: { code: "validation_failed" } });
      await expect(readLogs(bad)).rejects.toThrow();
      await expect(deleteLogs(bad)).rejects.toThrow();
    }
    expect(await readdir(dataDir)).toEqual([]);
  });
});

describe("size cap", () => {
  it("stops ordinary lines, writes one truncation line, and still accepts a few final system lines", async () => {
    const cap = 1024;
    const opts = { maxBytes: cap };
    for (let i = 0; i < 100; i++) await appendLog(target, build(`line ${i} ${"x".repeat(40)}`), opts);
    await appendLog(target, build("dropped"), opts);
    for (let i = 0; i < FINAL_SYSTEM_LINES + 5; i++) await appendLog(target, build(`final ${i}`, "system"), opts);
    const lines = await readLogs(target);
    const truncated = lines.filter((l) => l.text.startsWith("log truncated at"));
    expect(truncated).toHaveLength(1);
    expect(truncated[0]).toMatchObject({ stream: "system", text: expect.stringContaining("MB") });
    expect(lines.some((l) => l.text === "dropped")).toBe(false);
    expect(lines.filter((l) => l.text.startsWith("final "))).toHaveLength(FINAL_SYSTEM_LINES);
    expect(lines.filter((l) => l.text.startsWith("line ")).length).toBeLessThan(100);
    expect(texts(lines).indexOf(truncated[0]!.text)).toBeGreaterThan(0);
  });
});

describe("follow", () => {
  it("delivers old lines then new ones, and ends on close", async () => {
    await appendLog(target, build("old"));
    const got: string[] = [];
    const done = followLogs(target, (r) => void got.push(r.text));
    await until(() => got.length >= 1);
    expect(got).toEqual(["old"]);
    await appendLog(target, build("new1"));
    await appendLog(target, build("new2"));
    await until(() => got.length >= 3);
    expect(got).toEqual(["old", "new1", "new2"]);
    await appendLog(target, build("last"));
    await closeLog(target);
    await done;
    expect(got).toEqual(["old", "new1", "new2", "last"]);
  });

  it("ends on abort without rejecting", async () => {
    const ac = new AbortController();
    const got: string[] = [];
    const done = followLogs(target, (r) => void got.push(r.text), { signal: ac.signal });
    await appendLog(target, build("a"));
    await until(() => got.length >= 1);
    ac.abort();
    await done;
    expect(got).toEqual(["a"]);
    await followLogs(target, () => undefined, { signal: ac.signal }); // already aborted
  });

  it("honours since", async () => {
    const t0 = Date.parse("2026-01-01T00:00:00Z");
    await appendLog(target, { ...build("early"), timestamp: new Date(t0) });
    await appendLog(target, { ...build("late"), timestamp: new Date(t0 + 5000) });
    await closeLog(target);
    const got: string[] = [];
    await followLogs(target, (r) => void got.push(r.text), { since: new Date(t0 + 1000) });
    expect(got).toEqual(["late"]);
  });

  it("a follower started after close gets the lines and ends", async () => {
    await appendLog(target, build("x"));
    await appendLog(target, build("y"));
    await closeLog(target);
    const got: string[] = [];
    await followLogs(target, (r) => void got.push(r.text));
    expect(got).toEqual(["x", "y"]);
  });

  it("a follower started before any line exists waits for the first", async () => {
    const got: string[] = [];
    const done = followLogs(target, (r) => void got.push(r.text));
    await tick();
    await appendLog(target, build("first"));
    await closeLog(target);
    await done;
    expect(got).toEqual(["first"]);
  });

  it("deleting a log ends its followers", async () => {
    await appendLog(target, build("a"));
    const done = followLogs(target, () => undefined);
    await tick();
    await deleteLogs(target);
    await done;
    expect(await readLogs(target)).toEqual([]);
  });
});

describe("redact", () => {
  it("masks every occurrence of each secret, also when it is stored", async () => {
    expect(redact("a hunter2x b hunter2x", ["hunter2x"])).toBe("a *** b ***");
    await appendLog(target, build("token=hunter2x"), { secrets: ["hunter2x"] });
    expect((await readLogs(target))[0]!.text).toBe("token=***");
  });
  it("ignores empty and very short secrets", () => {
    expect(redact("abc a b", ["", "a", "ab", "abc"])).toBe("abc a b");
    expect(redact("nothing", [])).toBe("nothing");
  });
  it("masks a multi-line secret line by line, since logs arrive one line at a time", () => {
    const pem = "-----BEGIN KEY-----\r\nMIIEpAIBAAKCAQEA1x\nQwErTy9876zz\n-----END KEY-----";
    expect(redact("MIIEpAIBAAKCAQEA1x", [pem])).toBe("***");
    expect(redact("line QwErTy9876zz end", [pem])).toBe("line *** end");
    expect(redact(`all: ${pem}`, [pem])).toBe("all: ***");
  });
  it("masks a secret that contains another one whole", () => {
    expect(redact("key=abcdefgh", ["abcd", "abcdefgh"])).toBe("key=***");
    expect(redact("key=abcdefgh", ["abcdefgh", "abcd"])).toBe("key=***");
  });
  it("treats secrets as plain text, not patterns", () => {
    expect(redact("p.*+? and pa", ["p.*+?"])).toBe("*** and pa");
  });
});

describe("runtime logs against a real container", () => {
  const run = randomBytes(5).toString("hex");
  const net = `nd-test-${run}`;
  const owner = { appId: `app_${run}`, deploymentId: `dep_${run}` };
  let id: string | undefined;

  beforeAll(async () => {
    await ensureImagePulled("busybox:1.36");
    await ensureNetwork(net);
  }, 120_000);
  afterAll(async () => {
    if (id) await removeContainer(id, { force: true }).catch(() => undefined);
    await removeNetwork(net).catch(() => undefined);
  });

  it("reads recent lines in the stored shape", async () => {
    id = await runContainer({
      image: "busybox:1.36",
      name: `nd-test-${randomBytes(5).toString("hex")}`,
      owner,
      network: net,
      command: ["sh", "-c", "echo one; echo two; echo oops >&2"],
    });
    let lines: LogRecord[] = [];
    for (let i = 0; i < 40 && lines.length < 3; i++) {
      lines = await readRuntimeLogs(id);
      if (lines.length < 3) await new Promise((r) => setTimeout(r, 250));
    }
    expect(lines.map((l) => [l.stream, l.text]).sort()).toEqual([
      ["stderr", "oops"],
      ["stdout", "one"],
      ["stdout", "two"],
    ]);
    expect(lines[0]).toMatchObject({ step: "runtime" });
    expect(() => new Date(lines[0]!.timestamp).toISOString()).not.toThrow();
    expect(texts(await readRuntimeLogs(id, { tail: 1 }))).toHaveLength(1);
  });
});
