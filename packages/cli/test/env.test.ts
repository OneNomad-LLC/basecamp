import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { apiError } from "@onenomad/schema/errors";
import { brand } from "@onenomad/schema/brand";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { parseDotenv } from "../src/dotenv.ts";
import { cleanTempDirs, makeTempDir, runCli, sendJson, startFakeServer } from "../src/testing.ts";

// `camp env`, through the real SDK against a fake server that records every request.

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

const nd = brand.cliCommand;
const TOKEN = `${brand.tokenPrefix}logintokenforthecli00000001`;
const stamp = "2026-01-01T00:00:00.000Z";
const SECRET_VALUE = "hunter2-very-secret-value";
const PLAIN_VALUE = "plain-value-123";
const note = "This takes effect on the next deploy. The running version is not touched.";
const appId = newId(idPrefixes.app);

const varOf = (key: string, over: Record<string, unknown> = {}) => ({
  id: newId(idPrefixes.envVar), appId, kind: "production", key, branch: null, value: PLAIN_VALUE, secret: false, createdAt: stamp, updatedAt: stamp,
  updatedBy: { type: "user", userId: newId(idPrefixes.user), label: "ada@example.com" }, ...over,
});
const plan = { dryRun: true, summary: "Would set 1 variable.", wouldDo: [{ action: "set", target: "KEY" }], warnings: [] };

interface Call { method: string; path: string; query: URLSearchParams; body: unknown }

async function fake(handler: (c: Call) => [number, unknown]) {
  const calls: Call[] = [];
  const s = await startFakeServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += String(c);
    const u = new URL(req.url ?? "/", "http://x");
    const call: Call = { method: req.method ?? "", path: u.pathname, query: u.searchParams, body: raw ? JSON.parse(raw) : undefined };
    calls.push(call);
    const [status, body] = handler(call);
    sendJson(res, status, body);
  });
  closers.push(s.close);
  const cli = (argv: string[], options: { stdin?: string; tty?: boolean; cwd?: string } = {}) =>
    runCli(["--project", "site", ...argv], {
      env: { CAMP_SERVER: s.url, CAMP_TOKEN: TOKEN },
      ...(options.stdin !== undefined && { stdinText: options.stdin }),
      ...(options.tty !== undefined && { tty: options.tty }),
      ...(options.cwd && { cwd: options.cwd }),
    });
  return { cli, calls, url: s.url };
}

const base = "/v1/projects/site/apps/web/env";
const echoSet = (c: Call): [number, unknown] => {
  if (c.query.get("dryRun")) return [200, plan];
  const bodies = (c.body as { variables?: unknown[] }).variables ?? [c.body];
  return [200, { items: (bodies as Array<{ key: string; value: string; secret?: boolean }>).map((b) => varOf(b.key, { value: b.secret ? null : b.value, secret: Boolean(b.secret) })), appliesOnNextDeploy: true, note }];
};

describe("env list", () => {
  it("shows plain values, hides secrets, and says who and when", async () => {
    const s = await fake(() => [200, { items: [varOf("A_KEY"), varOf("B_KEY", { value: null, secret: true })] }]);
    const r = await s.cli(["env", "list", "--app", "web"]);
    expect(r.code).toBe(0);
    expect(r.stdout.split("\n")[0]).toMatch(/^KEY\s+VALUE\s+UPDATED\s+BY$/);
    expect(r.stdout).toMatch(/A_KEY\s+plain-value-123\s+2026-01-01T00:00:00.000Z\s+ada@example.com/);
    expect(r.stdout).toMatch(/B_KEY\s+\(secret, hidden\)/);
    expect(s.calls[0]!.path).toBe(`${base}/production`);
  });

  it("--preview asks for the preview kind; --json is the API's document; a secret the token may read shows its value", async () => {
    const items = [varOf("B_KEY", { value: SECRET_VALUE, secret: true, kind: "preview" })];
    const s = await fake(() => [200, { items }]);
    const r = await s.cli(["env", "list", "--app", "web", "--preview", "--json"]);
    expect(s.calls[0]!.path).toBe(`${base}/preview`);
    expect(r.json()).toEqual({ items });
    expect((await s.cli(["env", "list", "--app", "web"])).stdout).toContain(SECRET_VALUE);
  });

  it("says what to do when there are none, and maps a viewer's refusal to exit 4", async () => {
    const s = await fake(() => [200, { items: [] }]);
    expect((await s.cli(["env", "list", "--app", "web"])).stdout).toContain(`${nd} env set`);
    const f = await fake(() => [403, apiError("missing_scope", { scope: "deploy" })]);
    expect((await f.cli(["env", "list", "--app", "web"])).code).toBe(4);
  });
});

describe("env set", () => {
  it("reads the value from stdin (one trailing newline dropped), sends it as a secret, prints the note and never the value", async () => {
    const s = await fake(echoSet);
    const r = await s.cli(["env", "set", "API_KEY", "--secret", "--app", "web"], { stdin: `${SECRET_VALUE}\n` });
    expect(r.code).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "POST", path: `${base}/production`, body: { key: "API_KEY", value: SECRET_VALUE, secret: true } });
    expect(r.stdout).toContain("Set API_KEY (secret, production)");
    expect(r.stdout).toContain("next deploy");
    expect(r.stdout + r.stderr).not.toContain(SECRET_VALUE);
    const j = await s.cli(["env", "set", "API_KEY", "--secret", "--app", "web", "--json"], { stdin: SECRET_VALUE });
    expect(j.stdout + j.stderr).not.toContain(SECRET_VALUE);
    expect(j.json<{ appliesOnNextDeploy: boolean }>().appliesOnNextDeploy).toBe(true);
  });

  it("reads --from-file, leaves secret out when not asked, and --preview picks the preview kind", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "v.txt"), `${PLAIN_VALUE}\r\n`);
    const s = await fake(echoSet);
    const r = await s.cli(["env", "set", "LOG_LEVEL", "--from-file", join(dir, "v.txt"), "--preview", "--app", "web"]);
    expect(r.code).toBe(0);
    expect(s.calls[0]).toMatchObject({ path: `${base}/preview`, body: { key: "LOG_LEVEL", value: PLAIN_VALUE } });
    expect(s.calls[0]!.body).not.toHaveProperty("secret");
    const missing = await s.cli(["env", "set", "X", "--from-file", join(dir, "nope.txt"), "--app", "web"]);
    expect(missing.code).toBe(2);
  });

  it("refuses a value on argv, in KEY=value or as a second argument, says why and how, and calls nothing", async () => {
    const s = await fake(echoSet);
    for (const argv of [["env", "set", `API_KEY=${SECRET_VALUE}`], ["env", "set", "API_KEY", SECRET_VALUE]]) {
      const r = await s.cli([...argv, "--app", "web"], { stdin: "ignored" });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("shell history");
      expect(r.stderr).toContain(`printf %s "$VALUE" | ${nd} env set KEY --secret`);
      expect(r.stderr + r.stdout).not.toContain(SECRET_VALUE);
      const j = await s.cli([...argv, "--app", "web", "--json"]);
      expect(j.stdout + j.stderr).not.toContain(SECRET_VALUE);
    }
    expect(s.calls).toHaveLength(0);
  });

  it("refuses empty input and invalid names or values before sending, without echoing the value", async () => {
    const s = await fake(echoSet);
    expect((await s.cli(["env", "set", "KEY", "--app", "web"], { stdin: "" })).code).toBe(2);
    const bad = await s.cli(["env", "set", "1BAD", "--app", "web"], { stdin: SECRET_VALUE });
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("1BAD");
    const port = await s.cli(["env", "set", "PORT", "--app", "web"], { stdin: "80" });
    expect(port.code).toBe(2);
    expect(bad.stderr + port.stderr).not.toContain(SECRET_VALUE);
    expect(s.calls).toHaveLength(0);
  });

  it("--dry-run shows the plan and changes nothing", async () => {
    const s = await fake(echoSet);
    const r = await s.cli(["env", "set", "KEY", "--app", "web", "--dry-run"], { stdin: SECRET_VALUE });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Dry run");
    expect(s.calls[0]!.query.get("dryRun")).toBe("true");
    expect(r.stdout + r.stderr).not.toContain(SECRET_VALUE);
  });

  it("hides the value even when the server's error repeats it", async () => {
    const s = await fake(() => [422, { error: { code: "validation_failed", message: `bad value ${SECRET_VALUE}`, hint: "fix it", detail: { value: SECRET_VALUE } } }]);
    const r = await s.cli(["env", "set", "KEY", "--app", "web"], { stdin: SECRET_VALUE });
    expect(r.code).not.toBe(0);
    expect(r.stdout + r.stderr).not.toContain(SECRET_VALUE);
    const j = await s.cli(["env", "set", "KEY", "--app", "web", "--json"], { stdin: SECRET_VALUE });
    expect(j.stdout + j.stderr).not.toContain(SECRET_VALUE);
  });

  it("with no app named and no link, and no terminal, does not guess", async () => {
    const s = await fake(() => [200, { items: [{ id: appId, organisationId: newId(idPrefixes.organisation), projectId: newId(idPrefixes.project), serverId: newId(idPrefixes.server), name: "Web", slug: "web", source: { type: "upload" }, buildSettings: { builder: "auto", rootDirectory: ".", installCommand: null, buildCommand: null, startCommand: null, buildMemoryLimitMb: null, buildTimeoutMinutes: null }, port: 3000, healthCheckPath: "/", cpuLimit: 1, memoryLimitMb: 512, url: null, rollbackVersionsKept: 10, createdAt: stamp }], nextCursor: null }]);
    const r = await s.cli(["env", "set", "KEY"], { stdin: "v" });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("web");
    expect(s.calls.every((c) => c.method === "GET")).toBe(true);
  });
});

describe("env import", () => {
  const write = (text: string) => {
    const path = join(makeTempDir(), ".env");
    writeFileSync(path, text);
    return path;
  };

  it("sends the file as one envSetMany call and reports how many; --secret marks all", async () => {
    const file = write(`# comment\nexport A_KEY=one-value\nB_KEY="two value"\n\nC_KEY='${PLAIN_VALUE}' # trailing\n`);
    const s = await fake(echoSet);
    const r = await s.cli(["env", "import", file, "--app", "web", "--secret"]);
    expect(r.code).toBe(0);
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]).toMatchObject({ method: "PATCH", path: `${base}/production` });
    expect(s.calls[0]!.body).toEqual({
      variables: [{ key: "A_KEY", value: "one-value", secret: true }, { key: "B_KEY", value: "two value", secret: true }, { key: "C_KEY", value: PLAIN_VALUE, secret: true }],
    });
    expect(r.stdout).toContain("Set 3 production variables (all secret)");
    expect(r.stdout + r.stderr).not.toContain("two value");
    const j = await s.cli(["env", "import", file, "--app", "web", "--json", "--preview"]);
    expect(j.json<{ set: number }>().set).toBe(3);
    expect(j.stdout).not.toContain(PLAIN_VALUE);
    expect(s.calls.at(-1)!.body).toEqual({ variables: expect.arrayContaining([{ key: "A_KEY", value: "one-value" }]) });
  });

  it("reports a bad line by number only, and an empty file, without sending", async () => {
    const s = await fake(echoSet);
    const r = await s.cli(["env", "import", write(`GOOD=1\nthis is ${SECRET_VALUE} not a pair\n`), "--app", "web"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("line 2");
    expect(r.stderr).not.toContain(SECRET_VALUE);
    expect((await s.cli(["env", "import", write("# nothing\n"), "--app", "web"])).code).toBe(2);
    expect((await s.cli(["env", "import", join(makeTempDir(), "missing"), "--app", "web"])).code).toBe(2);
    expect(s.calls).toHaveLength(0);
  });

  it("--dry-run shows the plan", async () => {
    const s = await fake(echoSet);
    const r = await s.cli(["env", "import", write("A=1\n"), "--app", "web", "--dry-run"]);
    expect(r.stdout).toContain("Dry run");
    expect(s.calls[0]!.query.get("dryRun")).toBe("true");
  });
});

describe("env rm", () => {
  const gone = { id: newId(idPrefixes.envVar), key: "OLD", branch: null, kind: "production", deleted: true, appliesOnNextDeploy: true, note };
  const handler = (c: Call): [number, unknown] => [200, c.query.get("dryRun") ? plan : gone];

  it("needs --yes without a terminal and calls nothing without it", async () => {
    const s = await fake(handler);
    const r = await s.cli(["env", "rm", "OLD", "--app", "web"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--yes");
    expect(s.calls).toHaveLength(0);
  });

  it("deletes with --yes, in the kind asked for, and prints the note", async () => {
    const s = await fake(handler);
    const r = await s.cli(["env", "rm", "OLD", "--yes", "--preview", "--app", "web"]);
    expect(r.code).toBe(0);
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]).toMatchObject({ method: "DELETE", path: `${base}/preview/OLD` });
    expect(r.stdout).toContain("Removed OLD");
    expect(r.stdout).toContain("next deploy");
  });

  it("--dry-run shows the plan, never asks, and does not delete; not found is exit 5", async () => {
    const s = await fake(handler);
    const r = await s.cli(["env", "rm", "OLD", "--dry-run", "--app", "web"]);
    expect(r.code).toBe(0);
    expect(s.calls[0]!.query.get("dryRun")).toBe("true");
    const nf = await (await fake(() => [404, apiError("not_found")])).cli(["env", "rm", "OLD", "--yes", "--app", "web"]);
    expect(nf.code).toBe(5);
  });

  it("at a terminal asks for the name, and a wrong answer deletes nothing", async () => {
    const s = await fake(handler);
    const stdin = Object.assign(new PassThrough(), { isTTY: true });
    stdin.end("nope\n");
    const r = await runCli(["--project", "site", "env", "rm", "OLD", "--app", "web"], { env: { CAMP_SERVER: s.url, CAMP_TOKEN: TOKEN }, tty: true, stdin });
    expect(r.code).toBe(2);
    expect(s.calls).toHaveLength(0);
  });
});

describe("env --shared", () => {
  const shared = (key: string, over: Record<string, unknown> = {}) => ({
    id: newId(idPrefixes.sharedEnvVar), key, value: PLAIN_VALUE, secret: false, environments: ["production"], projects: [{ id: newId(idPrefixes.project), slug: "site", name: "Site" }],
    createdAt: stamp, updatedAt: stamp, updatedBy: { type: "user", userId: newId(idPrefixes.user), label: "ada@example.com" }, ...over,
  });
  const handler = (c: Call): [number, unknown] => {
    if (c.method === "GET") return [200, { items: [shared("A"), shared("B", { value: null, secret: true, environments: ["production", "preview"] })] }];
    if (c.method === "DELETE") return [200, { id: newId(idPrefixes.sharedEnvVar), key: "A", deleted: true, appliesOnNextDeploy: true, note }];
    const bodies = (c.body as { variables?: Array<{ key: string }> }).variables ?? [c.body as { key: string }];
    return [200, { items: bodies.map((b) => shared(b.key, { value: null })), appliesOnNextDeploy: true, note }];
  };

  it("lists, sets with its environments and projects, imports, and removes, never printing a value", async () => {
    const s = await fake(handler);
    const l = await s.cli(["env", "list", "--shared"]);
    expect(s.calls[0]).toMatchObject({ method: "GET", path: "/v1/env/shared" });
    expect(l.stdout).toContain("(secret, hidden)");
    expect(l.stdout).toContain("production,preview");
    const r = await s.cli(["env", "set", "API_KEY", "--shared", "--secret", "--projects", "site, blog", "--environments", "production,preview"], { stdin: `${SECRET_VALUE}\n` });
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[1]).toMatchObject({ method: "POST", path: "/v1/env/shared", body: { key: "API_KEY", value: SECRET_VALUE, secret: true, projects: ["site", "blog"], environments: ["production", "preview"] } });
    expect(r.stdout + r.stderr).not.toContain(SECRET_VALUE);
    const dir = makeTempDir();
    writeFileSync(join(dir, ".env"), "ONE=1\nTWO=2\n");
    const i = await s.cli(["env", "import", ".env", "--shared", "--projects", "site"], { cwd: dir });
    expect(i.code, i.stderr).toBe(0);
    expect(s.calls[2]).toMatchObject({ method: "PATCH", path: "/v1/env/shared", body: { variables: [{ key: "ONE", value: "1", environments: ["production"], projects: ["site"] }, { key: "TWO" }] } });
    const d = await s.cli(["env", "rm", "A", "--shared", "--yes"]);
    expect(s.calls[3]).toMatchObject({ method: "DELETE", path: "/v1/env/shared/A" });
    expect(d.stdout).toContain("Removed the shared variable A");
  });
});

describe("variables for one branch", () => {
  it("set --preview --branch sends the branch with the variable", async () => {
    const s = await fake(echoSet);
    const r = await s.cli(["env", "set", "API_URL", "--preview", "--branch", "feature/x", "--app", "web"], { stdin: PLAIN_VALUE });
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "POST", path: `${base}/preview`, body: { key: "API_URL", value: PLAIN_VALUE, branch: "feature/x" } });
    expect(r.stdout).toContain("branch feature/x");
  });

  it("import --branch sends the branch on every variable", async () => {
    const path = join(makeTempDir(), ".env");
    writeFileSync(path, "A=1\nB=2\n");
    const s = await fake(echoSet);
    expect((await s.cli(["env", "import", path, "--preview", "--branch", "feature/x", "--app", "web"])).code).toBe(0);
    expect((s.calls[0]!.body as { variables: unknown[] }).variables).toEqual([{ key: "A", value: "1", branch: "feature/x" }, { key: "B", value: "2", branch: "feature/x" }]);
  });

  it("without --branch nothing about a branch is sent", async () => {
    const s = await fake(echoSet);
    await s.cli(["env", "set", "K", "--preview", "--app", "web"], { stdin: "v" });
    expect(s.calls[0]!.body).not.toHaveProperty("branch");
  });

  it("--branch needs --preview and is not for shared variables: a usage error, nothing sent", async () => {
    const s = await fake(echoSet);
    for (const argv of [["env", "set", "K", "--branch", "b"], ["env", "set", "K", "--branch", "b", "--shared", "--preview"], ["env", "rm", "K", "--branch", "b", "--yes"]]) {
      const r = await s.cli([...argv, "--app", "web"], { stdin: "v" });
      expect(r.code, argv.join(" ")).toBe(2);
    }
    const bad = await s.cli(["env", "set", "K", "--preview", "--branch", "bad branch", "--app", "web"], { stdin: "v" });
    expect(bad.code).toBe(2);
    expect(s.calls).toHaveLength(0);
  });

  it("list shows a BRANCH column when some variable is for a branch, and none otherwise", async () => {
    const s = await fake(() => [200, { items: [varOf("A", { kind: "preview" }), varOf("A", { kind: "preview", branch: "feature/x", value: "other" })] }]);
    const r = await s.cli(["env", "list", "--app", "web", "--preview"]);
    expect(r.stdout.split("\n")[0]).toMatch(/^KEY\s+BRANCH\s+VALUE/);
    expect(r.stdout).toMatch(/A\s+feature\/x\s+other/);
    const plain = await (await fake(() => [200, { items: [varOf("A")] }])).cli(["env", "list", "--app", "web"]);
    expect(plain.stdout.split("\n")[0]).not.toContain("BRANCH");
  });

  it("rm --branch deletes that branch's variable", async () => {
    const s = await fake(() => [200, { id: newId(idPrefixes.envVar), key: "OLD", branch: "feature/x", kind: "preview", deleted: true, appliesOnNextDeploy: true, note }]);
    const r = await s.cli(["env", "rm", "OLD", "--yes", "--preview", "--branch", "feature/x", "--app", "web"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "DELETE", path: `${base}/preview/OLD` });
    expect(s.calls[0]!.query.get("branch")).toBe("feature/x");
    expect(r.stdout).toContain("feature/x");
  });
});

describe("parseDotenv", () => {
  it("reads comments, export, quotes, escapes, inline comments and multi-line values", () => {
    const r = parseDotenv(
      ['# c', 'export A=1', 'B = two ', 'C="x # y\\n\\"q\\""', "D='a\\nb # not'", 'E=v # note', 'F=', 'G="line1', 'line2"', 'H=a#b', 'A=3'].join("\r\n"),
    );
    expect(r.problems).toEqual([]);
    expect(Object.fromEntries(r.variables.map((v) => [v.key, v.value]))).toEqual({
      A: "3", B: "two", C: 'x # y\n"q"', D: "a\\nb # not", E: "v", F: "", G: "line1\nline2", H: "a#b",
    });
    expect(r.repeated).toEqual(["A"]);
  });

  it("reports bad and unclosed lines by number, never by content", () => {
    const r = parseDotenv('OK=1\nnot a pair\nBAD="never closed\n');
    expect(r.problems.map((p) => p.line)).toEqual([2, 4]);
    expect(JSON.stringify(r.problems)).not.toContain("not a pair");
    expect(r.variables).toEqual([{ key: "OK", value: "1" }]);
  });
});
