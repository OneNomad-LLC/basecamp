import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { apiError, errorCodes } from "@onenomad/schema/errors";
import { NomadApiError, NomadContractError } from "@onenomad/sdk/errors";
import { brand } from "@onenomad/schema/brand";
import { exitCodeForApiError, exitCodes } from "../src/errors.ts";
import { cleanTempDirs, makeTempDir, runCli, sendJson, startFakeServer } from "../src/testing.ts";

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

const SECRET = `${brand.tokenPrefix}supersecretvalue1234567890`;

/** A commands folder with one command that does whatever `body` says. */
function commandsDir(body: string, extra = ""): string {
  const dir = makeTempDir("nd-cmds-");
  writeFileSync(join(dir, "probe.ts"), `export default (program, ctx) => {
    program.command("probe").description("test command").action(async () => { ${body} });
    ${extra}
  };`);
  writeFileSync(join(dir, "probe.test.ts"), "throw new Error('test files must not be loaded');");
  return dir;
}

describe("output", () => {
  it("prints a result as text, and as exactly one JSON document with --json", async () => {
    const commands = commandsDir(`ctx.out.result({ id: "a1", name: "Shop" });`);
    const text = await runCli(["probe"], { commandsDir: commands });
    expect(text.code).toBe(0);
    expect(text.stdout).toBe("id:   a1\nname: Shop\n");

    const json = await runCli(["probe", "--json"], { commandsDir: commands });
    expect(json.code).toBe(0);
    expect(json.json()).toEqual({ id: "a1", name: "Shop" });
    expect(json.stderr).toBe("");
  });

  it("keeps progress and warnings off stdout in --json mode, and --quiet hides progress", async () => {
    const commands = commandsDir(`ctx.out.info("working"); ctx.out.warn("careful"); ctx.out.result({ ok: true });`);
    const r = await runCli(["probe", "--json"], { commandsDir: commands });
    expect(r.json()).toEqual({ ok: true });
    expect(r.stderr).toContain("working");
    expect(r.stderr).toContain("careful");
    const q = await runCli(["probe", "--json", "--quiet"], { commandsDir: commands });
    expect(q.stderr).not.toContain("working");
    expect(q.stderr).toContain("careful");
  });

  it("refuses a second JSON document", async () => {
    const commands = commandsDir(`ctx.out.result({ a: 1 }); ctx.out.result({ b: 2 });`);
    const r = await runCli(["probe", "--json"], { commandsDir: commands });
    expect(r.code).toBe(exitCodes.unexpected);
    expect(r.json()).toEqual({ a: 1 }); // still exactly one document on stdout; the error goes to stderr
    expect(r.stderr).toContain("unexpected_error");
  });

  it("prints a list as an aligned table, or as a JSON array", async () => {
    const commands = commandsDir(`ctx.out.list([{ id: "p1", name: "Shop" }, { id: "project_2", name: "Blog" }], [{ key: "id", header: "ID" }, { key: "name", header: "NAME" }]);`);
    const text = await runCli(["probe"], { commandsDir: commands });
    expect(text.stdout).toBe("ID         NAME\np1         Shop\nproject_2  Blog\n");
    const json = await runCli(["probe", "--json"], { commandsDir: commands });
    expect(json.json()).toEqual([{ id: "p1", name: "Shop" }, { id: "project_2", name: "Blog" }]);
    const empty = commandsDir(`ctx.out.list([], [{ key: "id", header: "ID" }], { empty: "No projects." });`);
    expect((await runCli(["probe"], { commandsDir: empty })).stdout).toBe("No projects.\n");
    expect((await runCli(["probe", "--json"], { commandsDir: empty })).json()).toEqual([]);
  });

  it("prints a dry-run plan in both modes, and refuses --dry-run on commands that do not support it", async () => {
    const plan = `{ dryRun: true, summary: "Would create the app.", wouldDo: [{ action: "create app", target: "web" }], warnings: ["name is taken"] }`;
    const supported = commandsDir(`if (ctx.dryRun) return ctx.out.plan(${plan}); ctx.out.result({ done: true });`, `program.commands[0].action; ctx.supportsDryRun(program.commands[0]);`);
    const text = await runCli(["probe", "--dry-run"], { commandsDir: supported });
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("Dry run: nothing was changed.");
    expect(text.stdout).toContain("create app  web");
    expect(text.stdout).toContain("name is taken");
    expect((await runCli(["probe", "--dry-run", "--json"], { commandsDir: supported })).json()).toMatchObject({ dryRun: true, summary: "Would create the app." });

    const unsupported = commandsDir(`ctx.out.result({ done: true });`);
    const r = await runCli(["probe", "--dry-run", "--json"], { commandsDir: unsupported });
    expect(r.code).toBe(exitCodes.usage);
    expect(r.json<{ error: { code: string; hint: string } }>().error).toMatchObject({ code: "usage_error", hint: expect.stringContaining("without --dry-run") });
  });

  it("streams JSON lines with a final end object, and the exit code says how it ended", async () => {
    const commands = commandsDir(`const s = ctx.out.stream(); s.event("log", { text: "one" }, "one"); s.event("log", { text: "two" }, "two"); s.end(ctx.flags.project === "bad" ? "failed" : "finished");`);
    const ok = await runCli(["probe", "--json"], { commandsDir: commands });
    expect(ok.code).toBe(0);
    expect(ok.lines()).toEqual([
      { event: "log", data: { text: "one" } },
      { event: "log", data: { text: "two" } },
      { event: "end", data: { reason: "finished", ok: true } },
    ]);
    const human = await runCli(["probe"], { commandsDir: commands });
    expect(human.stdout).toBe("one\ntwo\n");
    const failed = await runCli(["probe", "--json", "--project", "bad"], { commandsDir: commands });
    expect(failed.code).toBe(exitCodes.operationFailed);
    expect(failed.lines().at(-1)).toEqual({ event: "end", data: { reason: "failed", ok: false } });
  });

  it("ends a stream with the error when the command throws mid-stream", async () => {
    const commands = commandsDir(`const s = ctx.out.stream(); s.event("log", { text: "x" }); throw new Error("boom");`);
    const r = await runCli(["probe", "--json"], { commandsDir: commands });
    expect(r.code).toBe(exitCodes.unexpected);
    const last = r.lines<{ event: string; data: { reason: string; error: { code: string } } }>().at(-1)!;
    expect(last.event).toBe("end");
    expect(last.data).toMatchObject({ reason: "failed", error: { code: "unexpected_error" } });
  });

  it("uses colour only on a terminal with NO_COLOR unset and --no-color absent", async () => {
    const commands = commandsDir(`ctx.out.plan({ dryRun: true, summary: "s", wouldDo: [], warnings: ["w"] });`, `ctx.supportsDryRun(program.commands[0]);`);
    const esc = "\u001b[";
    expect((await runCli(["probe", "--dry-run"], { commandsDir: commands, tty: true })).stdout).toContain(esc);
    expect((await runCli(["probe", "--dry-run"], { commandsDir: commands, tty: false })).stdout).not.toContain(esc);
    expect((await runCli(["probe", "--dry-run"], { commandsDir: commands, tty: true, env: { NO_COLOR: "1" } })).stdout).not.toContain(esc);
    expect((await runCli(["probe", "--dry-run", "--no-color"], { commandsDir: commands, tty: true })).stdout).not.toContain(esc);
    expect((await runCli(["probe", "--dry-run", "--json"], { commandsDir: commands, tty: true })).stdout).not.toContain(esc);
  });
});

describe("errors and exit codes", () => {
  const apiFail = (code: Parameters<typeof apiError>[0]) => ({
    projectsList: async () => { throw new NomadApiError(apiError(code), "req_123"); },
  });
  const withClient = (client: object) => ({ commandsDir: commandsDir(`await ctx.client().projectsList();`), client, env: { CAMP_SERVER: "http://x.test", CAMP_TOKEN: SECRET } });

  it("prints an API error's code, message, hint and request id, with the mapped exit code", async () => {
    const r = await runCli(["probe"], withClient(apiFail("not_found")));
    expect(r.code).toBe(exitCodes.notFound);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("(not_found)");
    expect(r.stderr).toContain("next:  Check the ID or name.");
    expect(r.stderr).toContain("request id: req_123");
  });

  it("prints an API error as one JSON document on stdout with --json", async () => {
    const r = await runCli(["probe", "--json"], withClient(apiFail("missing_scope")));
    expect(r.code).toBe(exitCodes.forbidden);
    expect(r.json()).toEqual({
      error: {
        code: "missing_scope", message: expect.any(String), hint: expect.stringContaining("scope"),
        status: 403, detail: null, requestId: "req_123",
      },
    });
    expect(r.stderr).toBe("");
  });

  it("maps every API error code to a deliberate exit code", () => {
    const allowed = new Set(Object.values(exitCodes));
    for (const code of errorCodes) {
      const exit = exitCodeForApiError(code);
      expect(allowed.has(exit), code).toBe(true);
      expect(exit, code).not.toBe(exitCodes.ok);
    }
    expect(exitCodeForApiError("rollback_target_unusable")).toBe(exitCodes.operationFailed);
    expect(exitCodeForApiError("auth_required")).toBe(exitCodes.notSignedIn);
    expect(exitCodeForApiError("validation_failed")).toBe(exitCodes.validation);
    expect(new Set(Object.values(exitCodes)).size).toBe(Object.keys(exitCodes).length);
  });

  it("says the server could not be reached, and where, for a real refused connection", async () => {
    const server = await startFakeServer(() => {});
    const url = server.url;
    await server.close(); // now nothing listens there
    const r = await runCli(["version", "--json"], { env: { CAMP_SERVER: url } });
    // `version` does not fail when the server is down.
    expect(r.code).toBe(0);
    expect(r.json()).toMatchObject({ server: { url, reachable: false } });

    const failing = commandsDir(`await ctx.client().projectsList();`);
    const e = await runCli(["probe", "--json"], { commandsDir: failing, env: { CAMP_SERVER: url, CAMP_TOKEN: SECRET } });
    expect(e.code).toBe(exitCodes.unreachable);
    const err = e.json<{ error: { code: string; message: string; hint: string; detail: { url: string } } }>().error;
    expect(err.code).toBe("server_unreachable");
    expect(err.message).toContain(url);
    expect(err.hint).toMatch(/Check the URL.*server is running/);
    expect(err.detail.url).toBe(url);
  });

  it("C9: a server that never answers ends the call with exit 10 and timed_out, not 'could not be reached' (exit 8)", async () => {
    const stalled = await startFakeServer(() => {}); // takes the request and never answers
    closers.push(stalled.close);
    const commands = commandsDir(`await ctx.client().projectsList();`);
    const started = Date.now();
    const r = await runCli(["probe", "--json"], { commandsDir: commands, env: { CAMP_SERVER: stalled.url, CAMP_TOKEN: SECRET }, limits: { requestTimeoutMs: 300 } });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(r.code).toBe(exitCodes.timedOut);
    expect(r.json<{ error: { code: string; message: string; hint: string } }>().error).toMatchObject({ code: "timed_out", message: expect.stringContaining("not known whether"), hint: expect.stringContaining("before running it again") });
  });

  it("C9: the default limits are 30 s for a call and 120 s idle for an upload", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const commands = commandsDir(`ctx.client({ anonymous: true }); ctx.client();`);
    await runCli(["probe"], { commandsDir: commands, env: { CAMP_SERVER: "http://x.test", CAMP_TOKEN: SECRET }, createClient: (o) => { seen.push(o as unknown as Record<string, unknown>); return {} as never; } });
    expect(seen.length).toBe(2);
    for (const o of seen) expect(o).toMatchObject({ timeoutMs: 30_000, uploadIdleTimeoutMs: 120_000 });
  });

  it("C24: every request names the CLI and its version in the user agent", async () => {
    let agent = "";
    const server = await startFakeServer((req, res) => { agent = String(req.headers["user-agent"]); sendJson(res, 200, { status: "ok", version: "9", checks: {} }); });
    closers.push(server.close);
    await runCli(["version"], { env: { CAMP_SERVER: server.url } });
    expect(agent).toMatch(new RegExp(`^${brand.cliCommand}-cli/\\d+\\.\\d+\\.\\d+`));
  });

  it("C24: Ctrl-C ends `version` at once with 130, instead of waiting out the server", async () => {
    const stalled = await startFakeServer(() => {});
    closers.push(stalled.close);
    const started = Date.now();
    const r = await runCli(["version"], { env: { CAMP_SERVER: stalled.url }, signal: AbortSignal.timeout(150) });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(r.code).toBe(130);
  });

  it("C8: a conflict has its own exit code (11), a timeout is 10 and a failed operation stays 7", () => {
    expect(exitCodeForApiError("conflict")).toBe(exitCodes.conflict);
    expect(exitCodes.conflict).toBe(11);
    expect(exitCodes.timedOut).toBe(10);
    expect(exitCodeForApiError("rollback_target_unusable")).toBe(exitCodes.operationFailed);
    expect(exitCodeForApiError("validation_failed")).toBe(exitCodes.validation);
  });

  it("says the CLI and server versions may differ for contract and unexpected-response errors", async () => {
    const commands = commandsDir(`await ctx.client().projectsList();`);
    const html = await startFakeServer((_req, res) => { res.writeHead(502, { "content-type": "text/html" }); res.end("<html>Bad gateway</html>"); });
    closers.push(html.close);
    const r = await runCli(["probe", "--json"], { commandsDir: commands, env: { CAMP_SERVER: html.url, CAMP_TOKEN: SECRET } });
    expect(r.code).toBe(exitCodes.unexpected);
    expect(r.json<{ error: { code: string; hint: string } }>().error).toMatchObject({ code: "version_mismatch", hint: expect.stringContaining("different versions") });

    const contract = await runCli(["probe", "--json"], withClient({ projectsList: async () => { throw new NomadContractError("projectsList", ["items: required"], "req_9"); } }));
    expect(contract.json<{ error: { hint: string; requestId: string } }>().error).toMatchObject({ hint: expect.stringContaining("different versions"), requestId: "req_9" });
  });

  it("says to log in when there is no token or no server, without calling the server", async () => {
    const commands = commandsDir(`await ctx.client().projectsList();`);
    const noToken = await runCli(["probe", "--json"], { commandsDir: commands, env: { CAMP_SERVER: "http://x.test" } });
    expect(noToken.code).toBe(exitCodes.notSignedIn);
    expect(noToken.json<{ error: { code: string; hint: string } }>().error).toMatchObject({ code: "not_signed_in", hint: expect.stringContaining(`${brand.cliCommand} login --server http://x.test`) });
    // An agent cannot make its first token with `tokens create` (the server refuses token management to tokens): the hint names what works.
    const hint = noToken.json<{ error: { hint: string } }>().error.hint;
    expect(hint).toContain(`${brand.adminCommand} token create --name <name>`);
    expect(hint).toContain("--token-stdin");
    expect(hint).not.toContain("tokens create");
    const noServer = await runCli(["probe", "--json"], { commandsDir: commands });
    expect(noServer.code).toBe(exitCodes.notSignedIn);
    expect(noServer.json<{ error: { code: string } }>().error.code).toBe("no_server");
  });

  it("gives a usage error with a suggestion for an unknown command, and for a bad flag", async () => {
    const r = await runCli(["versoin"]);
    expect(r.code).toBe(exitCodes.usage);
    expect(r.stderr).toContain("unknown command 'versoin'");
    expect(r.stderr).toContain("Did you mean version?");
    const j = await runCli(["versoin", "--json"]);
    expect(j.json<{ error: { code: string; hint: string } }>().error).toMatchObject({ code: "usage_error", hint: expect.stringContaining("Did you mean version?") });
    const flag = await runCli(["version", "--nope"]);
    expect(flag.code).toBe(exitCodes.usage);
    expect((await runCli([])).code).toBe(exitCodes.usage);
  });

  it("never prints a stack trace unless debug is set", async () => {
    const commands = commandsDir(`throw new Error("kaboom");`);
    const quiet = await runCli(["probe"], { commandsDir: commands });
    expect(quiet.code).toBe(exitCodes.unexpected);
    expect(quiet.stderr).toContain("kaboom");
    expect(quiet.stderr).not.toMatch(/\n\s+at /);
    const debug = await runCli(["probe"], { commandsDir: commands, env: { CAMP_DEBUG: "1" } });
    expect(debug.stderr).toMatch(/\n\s+at /);
  });
});

describe("the token is a secret", () => {
  it("never appears in output, errors or debug output", async () => {
    const leaky = commandsDir(`
      ctx.out.debug("sending with token ${SECRET}");
      ctx.out.info("token is ${SECRET}");
      throw new Error("failed with ${SECRET} in the message");`);
    for (const argv of [["probe"], ["probe", "--json"]]) {
      for (const via of ["env", "flag"] as const) {
        const r = await runCli(via === "flag" ? [...argv, "--token", SECRET] : argv, {
          commandsDir: leaky, env: { CAMP_DEBUG: "1", ...(via === "env" && { CAMP_TOKEN: SECRET }) },
        });
        expect(r.stdout + r.stderr).not.toContain(SECRET);
        expect(r.stdout + r.stderr).toContain("[redacted]");
      }
    }
  });

  it("is left out of the resolved config a command may print", async () => {
    const commands = commandsDir(`ctx.out.result({ config: ctx.config });`);
    const r = await runCli(["probe", "--json"], { commandsDir: commands, env: { CAMP_TOKEN: SECRET, CAMP_SERVER: "http://x.test" } });
    expect(r.stdout).not.toContain(SECRET);
    expect(r.json<{ config: Record<string, unknown> }>().config).toMatchObject({ server: "http://x.test", tokenSource: "env" });
  });

  it("is sent to the server in the Authorization header, and only to the configured server", async () => {
    const server = await startFakeServer((_req, res) => sendJson(res, 200, { items: [], nextCursor: null }));
    closers.push(server.close);
    const commands = commandsDir(`await ctx.client().projectsList(); ctx.out.result({ ok: true });`);
    const r = await runCli(["probe", "--json"], { commandsDir: commands, env: { CAMP_SERVER: server.url, CAMP_TOKEN: SECRET } });
    expect(r.code).toBe(0);
    expect(server.requests[0]?.authorization).toBe(`Bearer ${SECRET}`);
  });
});

describe("command loading", () => {
  it("loads every .ts file in the commands folder, but not tests", async () => {
    const dir = makeTempDir("nd-cmds-");
    for (const name of ["alpha", "beta"]) {
      writeFileSync(join(dir, `${name}.ts`), `export default (program, ctx) => { program.command("${name}").action(() => ctx.out.result({ from: "${name}" })); };`);
    }
    writeFileSync(join(dir, "alpha.test.ts"), "throw new Error('must not load');");
    expect((await runCli(["alpha", "--json"], { commandsDir: dir })).json()).toEqual({ from: "alpha" });
    expect((await runCli(["beta", "--json"], { commandsDir: dir })).json()).toEqual({ from: "beta" });
  });

  it("loads the real commands folder by default", async () => {
    const r = await runCli(["version", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json()).toEqual({ cli: expect.any(String), server: null });
  });

  it("reports a command file with no default export", async () => {
    const dir = makeTempDir("nd-cmds-");
    writeFileSync(join(dir, "bad.ts"), "export const x = 1;");
    const r = await runCli(["--json", "version"], { commandsDir: dir });
    expect(r.code).toBe(exitCodes.unexpected);
    expect(r.json<{ error: { message: string } }>().error.message).toContain("default export");
  });
});

describe("--help and --version", () => {
  it("lists the global flags, the environment variables and the exit codes", async () => {
    const r = await runCli(["--help"]);
    expect(r.code).toBe(0);
    for (const flag of ["--json", "--dry-run", "--server <url>", "--token <token>", "--project <id-or-slug>", "--no-color", "--quiet", "-h, --help", "--version"]) {
      expect(r.stdout, flag).toContain(flag);
    }
    for (const name of ["CAMP_SERVER", "CAMP_TOKEN", "CAMP_PROJECT", "CAMP_CONFIG_DIR", "CAMP_DEBUG", "NO_COLOR"]) expect(r.stdout, name).toContain(name);
    for (const n of Object.values(exitCodes)) expect(r.stdout).toMatch(new RegExp(`^  ${n}  `, "m"));
    expect(r.stdout).toContain("version");
  });

  it("shows the global flags on a command's help too", async () => {
    const r = await runCli(["version", "--help"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("--json");
  });

  it("prints the version", async () => {
    const r = await runCli(["--version"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("takes the product's command name from brand", async () => {
    expect((await runCli(["--help"])).stdout).toContain(`Usage: ${brand.cliCommand}`);
  });
});

describe("version command against a server", () => {
  it("prints the CLI and server versions, as text and as JSON", async () => {
    const server = await startFakeServer((_req, res) => sendJson(res, 200, { status: "ok", version: "9.9.9", checks: { database: "ok" } }));
    closers.push(server.close);
    const text = await runCli(["version", "--server", server.url]);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("server: 9.9.9 (ok)");
    const json = await runCli(["version", "--json", "--server", server.url]);
    expect(json.json()).toMatchObject({ server: { url: server.url, reachable: true, version: "9.9.9", status: "ok" } });
    expect(server.requests.every((r) => r.authorization === undefined)).toBe(true);
  });
});
