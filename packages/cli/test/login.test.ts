import { existsSync, statSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { apiError } from "@onenomad/schema/errors";
import { brand } from "@onenomad/schema/brand";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { canOpenBrowser, sameOrigin } from "../src/commands/login.ts";
import { createConfigStore } from "../src/config.ts";
import { parseServerInput, sendsTokenInClear } from "../src/server-url.ts";
import { cleanTempDirs, makeTempDir, runCli, sendJson, startFakeServer, type Result } from "../src/testing.ts";

// The opener is mocked so no test ever opens a real browser.
const opened = vi.hoisted(() => [] as string[]);
vi.mock("open", () => ({ default: async (url: string) => { opened.push(url); return { once: () => {} }; } }));

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterAll(async () => { await Promise.all(closers.splice(0).map((c) => c())); }); // concurrent tests share the list, so close at the end

const BROWSER_TOKEN = `${brand.tokenPrefix}issuedafterapproval0000001`;
const AGENT_TOKEN = `${brand.tokenPrefix}agenttokenfromadmincommand02`;
const SECRETS = [BROWSER_TOKEN, AGENT_TOKEN];

const user = {
  id: newId(idPrefixes.user), organisationId: newId(idPrefixes.organisation), email: "owner@example.com",
  isOwner: true, twoFactorEnabled: false, createdAt: "2026-01-01T00:00:00.000Z",
};
const tokenRow = {
  id: newId(idPrefixes.token), organisationId: user.organisationId, userId: user.id, name: "cli", scopes: ["deploy", "logs:read"],
  projectIds: null, createdFrom: "api", createdAt: "2026-01-01T00:00:00.000Z", lastUsedAt: null, expiresAt: null, revokedAt: null,
};

type Step = "pending" | "approved" | "denied" | "expired" | { limited: number };

/** A fake of the parts of the server the CLI login touches. `polls` records when each poll arrived. */
async function fakeServer(script: Step[] = [], options: { verificationOrigin?: string; expiresInSeconds?: number; intervalSeconds?: number; validTokens?: string[] } = {}) {
  const polls: number[] = [];
  const meAuth: Array<string | undefined> = [];
  const state = { starts: 0, clientName: "" };
  const valid = options.validTokens ?? [BROWSER_TOKEN, AGENT_TOKEN];
  const s = await startFakeServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += String(c);
    if (req.url === "/v1/health") return sendJson(res, 200, { status: "ok", version: "1.2.3", checks: {} });
    if (req.url === "/v1/auth/cli-login") {
      state.starts++;
      state.clientName = (JSON.parse(body) as { clientName: string }).clientName;
      return sendJson(res, 201, {
        deviceCode: "device-code-secret", userCode: "ABCD-EFGH", verificationUrl: `${options.verificationOrigin ?? s.url}/cli-login?code=ABCD-EFGH`,
        expiresInSeconds: options.expiresInSeconds ?? 600, intervalSeconds: options.intervalSeconds ?? 1,
      });
    }
    if (req.url === "/v1/auth/cli-login/poll") {
      polls.push(Date.now());
      const step = script[Math.min(polls.length - 1, script.length - 1)] ?? "pending";
      if (typeof step === "object") return sendJson(res, 429, apiError("rate_limited", { retryAfterSeconds: step.limited }));
      if (step === "approved") return sendJson(res, 200, { status: "approved", token: { ...tokenRow, secret: BROWSER_TOKEN } });
      return sendJson(res, 200, { status: step });
    }
    if (req.url === "/v1/auth/me") {
      meAuth.push(req.headers.authorization);
      if (!valid.some((t) => req.headers.authorization === `Bearer ${t}`)) return sendJson(res, 401, apiError("token_invalid"));
      return sendJson(res, 200, { user, organisation: { id: user.organisationId, name: "Acme" }, token: { id: tokenRow.id, scopes: tokenRow.scopes } });
    }
    sendJson(res, 404, apiError("not_found"));
  });
  closers.push(s.close);
  return { ...s, polls, meAuth, state };
}

const noSecrets = (r: Result) => {
  for (const secret of [...SECRETS, "device-code-secret"]) {
    expect(r.stdout).not.toContain(secret);
    expect(r.stderr).not.toContain(secret);
  }
};
const savedFile = (dir: string) => createConfigStore(dir).read();
const configDir = () => join(makeTempDir(), brand.cliCommand); // a folder that does not exist yet, so the store creates it
const gaps = (t: number[]) => t.slice(1).map((v, i) => v - t[i]!);

describe("browser login", () => {
  it.concurrent("shows the link, waits at the server's interval, saves the token and says who is signed in (--json)", async () => {
    const s = await fakeServer(["pending", "pending", "approved"]);
    const dir = configDir();
    const r = await runCli(["login", s.url, "--json"], { env: { CAMP_CONFIG_DIR: dir, DISPLAY: ":0" }, tty: true });
    expect(r.code).toBe(0);
    const events = r.lines<{ event: string; data: Record<string, unknown> }>();
    expect(events.map((e) => e.event)).toEqual(["verification", "signed_in", "end"]);
    expect(events[0]!.data).toEqual({ verificationUrl: `${s.url}/cli-login?code=ABCD-EFGH`, userCode: "ABCD-EFGH", expiresInSeconds: 600, intervalSeconds: 1 });
    expect(events[1]!.data).toEqual({ server: s.url, user: { id: user.id, email: user.email, isOwner: true }, scopes: ["deploy", "logs:read"] });
    expect(events[2]!.data).toEqual({ reason: "finished", ok: true });
    // Never faster than the server's interval of one second (a little slack for timer rounding).
    expect(s.polls).toHaveLength(3);
    for (const gap of gaps(s.polls)) expect(gap).toBeGreaterThanOrEqual(950);
    expect(savedFile(dir)).toEqual({ version: 1, current: s.url, servers: { [s.url]: { token: BROWSER_TOKEN } } });
    expect(s.meAuth).toEqual([`Bearer ${BROWSER_TOKEN}`]);
    expect(s.state.clientName).toMatch(/\(camp CLI\)$/);
    expect(opened).toContain(`${s.url}/cli-login?code=ABCD-EFGH`);
    noSecrets(r);
  });

  it.concurrent("does not open a link that is on another origin than the server, but still prints it", async () => {
    const s = await fakeServer(["approved"], { verificationOrigin: "https://evil.example" });
    const r = await runCli(["login", s.url], { env: { CAMP_CONFIG_DIR: configDir(), DISPLAY: ":0" }, tty: true });
    expect(r.stdout + r.stderr).toContain("https://evil.example/cli-login?code=ABCD-EFGH");
    expect(r.stderr).toContain("Not opening the link");
    expect(opened).not.toContain("https://evil.example/cli-login?code=ABCD-EFGH");
  });

  it("sameOrigin compares scheme, host and port", () => {
    expect(sameOrigin("https://camp.example.com/cli-login?code=A", "https://camp.example.com")).toBe(true);
    expect(sameOrigin("https://camp.example.com.evil.test/x", "https://camp.example.com")).toBe(false);
    expect(sameOrigin("http://camp.example.com/x", "https://camp.example.com")).toBe(false);
    expect(sameOrigin("not a url", "https://camp.example.com")).toBe(false);
  });

  it.concurrent("--no-browser prints the link and the code and never calls the opener", async () => {
    const s = await fakeServer(["pending", "approved"]);
    const r = await runCli(["login", s.url, "--no-browser"], { env: { DISPLAY: ":0" }, tty: true });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`${s.url}/cli-login?code=ABCD-EFGH`);
    expect(r.stdout).toContain("ABCD-EFGH");
    expect(r.stdout).toContain(`Signed in to ${s.url} as owner@example.com`);
    expect(opened).not.toContain(`${s.url}/cli-login?code=ABCD-EFGH`);
    noSecrets(r);
  });

  it.concurrent("does not try to open a browser when output is not a terminal, and still prints the link", async () => {
    const s = await fakeServer(["approved"]);
    const r = await runCli(["login", s.url], { env: { DISPLAY: ":0" }, tty: false });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`${s.url}/cli-login?code=ABCD-EFGH`);
    expect(opened).not.toContain(`${s.url}/cli-login?code=ABCD-EFGH`);
  });

  it.concurrent("denied exits 4 and saves nothing", async () => {
    const s = await fakeServer(["denied"]);
    const dir = configDir();
    const r = await runCli(["login", s.url, "--no-browser"], { env: { CAMP_CONFIG_DIR: dir } });
    expect(r.code).toBe(4);
    expect(r.stderr).toContain("denied");
    expect(r.stderr).toContain("next:");
    expect(existsSync(join(dir, "config.json"))).toBe(false);
  });

  it.concurrent("expired exits 3 with the way to start again, and saves nothing", async () => {
    const s = await fakeServer(["expired"]);
    const dir = configDir();
    const r = await runCli(["login", s.url, "--no-browser"], { env: { CAMP_CONFIG_DIR: dir } });
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("expired");
    expect(r.stderr).toContain(`camp login ${s.url}`);
    expect(existsSync(join(dir, "config.json"))).toBe(false);
  });

  it.concurrent("waits as long as a rate-limit answer says, then carries on", async () => {
    const s = await fakeServer([{ limited: 2 }, "approved"]);
    const r = await runCli(["login", s.url, "--no-browser"]);
    expect(r.code).toBe(0);
    expect(s.polls).toHaveLength(2);
    expect(gaps(s.polls)[0]).toBeGreaterThanOrEqual(1950);
  });

  it.concurrent("gives up when the server's expiry time passes (an agent never waits forever)", async () => {
    const s = await fakeServer(["pending"], { expiresInSeconds: 1 });
    const dir = configDir();
    const r = await runCli(["login", s.url, "--no-browser", "--json"], { env: { CAMP_CONFIG_DIR: dir } });
    expect(r.code).toBe(3);
    const last = r.lines<{ event: string; data: { error?: { code: string; hint: string } } }>().pop()!;
    expect(last.event).toBe("end");
    expect(last.data.error?.code).toBe("session_expired");
    expect(existsSync(join(dir, "config.json"))).toBe(false);
  });

  it.concurrent("Ctrl-C exits 130 and saves nothing", async () => {
    const s = await fakeServer(["pending"], { intervalSeconds: 5 });
    const dir = configDir();
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 600);
    const r = await runCli(["login", s.url, "--no-browser"], { env: { CAMP_CONFIG_DIR: dir }, signal: abort.signal });
    expect(r.code).toBe(130);
    expect(s.polls).toHaveLength(0);
    expect(existsSync(join(dir, "config.json"))).toBe(false);
  });

  it("--dry-run starts nothing and saves nothing", async () => {
    const s = await fakeServer(["approved"]);
    const dir = configDir();
    const r = await runCli(["login", s.url, "--dry-run", "--json"], { env: { CAMP_CONFIG_DIR: dir } });
    expect(r.code).toBe(0);
    expect(r.json<{ dryRun: boolean }>().dryRun).toBe(true);
    expect(s.state.starts).toBe(0);
    expect(existsSync(join(dir, "config.json"))).toBe(false);
  });
});

describe("token login (agents and CI)", () => {
  const cases: Array<{ name: string; args: string[]; env: Record<string, string>; stdinText?: string }> = [
    { name: "--token", args: ["--token", AGENT_TOKEN], env: {} },
    { name: "CAMP_TOKEN", args: [], env: { CAMP_TOKEN: AGENT_TOKEN } },
    { name: "--token-stdin", args: ["--token-stdin"], env: {}, stdinText: `${AGENT_TOKEN}\n` },
  ];
  for (const c of cases) {
    it(`signs in with ${c.name}, with no browser and no polling, and never prints the token`, async () => {
      const s = await fakeServer();
      const dir = configDir();
      const text = await runCli(["login", s.url, ...c.args], { env: { CAMP_CONFIG_DIR: dir, ...c.env }, ...(c.stdinText && { stdinText: c.stdinText }) });
      expect(text.code).toBe(0);
      expect(text.stdout).toContain(`Signed in to ${s.url} as owner@example.com (scopes: deploy, logs:read)`);
      noSecrets(text);

      const json = await runCli(["login", s.url, "--json", ...c.args], { env: { CAMP_CONFIG_DIR: dir, ...c.env }, ...(c.stdinText && { stdinText: c.stdinText }) });
      expect(json.json()).toEqual({ server: s.url, user: { id: user.id, email: user.email, isOwner: true }, scopes: ["deploy", "logs:read"] });
      noSecrets(json);

      expect(savedFile(dir).servers[s.url]).toEqual({ token: AGENT_TOKEN });
      expect(s.state.starts).toBe(0);
      expect(s.polls).toHaveLength(0);
      expect(opened.filter((u) => u.startsWith(s.url))).toEqual([]);
    });
  }

  it("a token the server rejects saves nothing and exits 3 with what to do", async () => {
    const s = await fakeServer();
    const dir = configDir();
    const r = await runCli(["login", s.url, "--json"], { env: { CAMP_CONFIG_DIR: dir, CAMP_TOKEN: `${brand.tokenPrefix}wrongwrongwrongwrong` } });
    expect(r.code).toBe(3);
    expect(r.json<{ error: { code: string; hint: string } }>().error.code).toBe("token_invalid");
    expect(r.stdout).toContain("camp-admin token create");
    expect(r.stdout).not.toContain("wrongwrongwrongwrong");
    expect(existsSync(join(dir, "config.json"))).toBe(false);
  });

  it("takes the token one way at a time, and not empty", async () => {
    const s = await fakeServer();
    const both = await runCli(["login", s.url, "--token", AGENT_TOKEN, "--token-stdin"], { stdinText: AGENT_TOKEN });
    expect(both.code).toBe(2);
    noSecrets(both);
    const empty = await runCli(["login", s.url, "--token-stdin"], { stdinText: "  \n" });
    expect(empty.code).toBe(2);
  });
});

describe("choosing and checking the server", () => {
  it("uses the CAMP_SERVER variable, and the saved server, when no address is given", async () => {
    const s = await fakeServer(["approved"]);
    const viaEnv = await runCli(["login", "--no-browser"], { env: { CAMP_SERVER: s.url } });
    expect(viaEnv.code).toBe(0);
    const dir = configDir();
    createConfigStore(dir).saveServer(s.url, "old-token-value");
    const viaSaved = await runCli(["login", "--no-browser"], { env: { CAMP_CONFIG_DIR: dir } });
    expect(viaSaved.code).toBe(0);
    expect(savedFile(dir).servers[s.url]).toEqual({ token: BROWSER_TOKEN });
  });

  it("with no address anywhere it is a usage error that shows the form to use", async () => {
    const r = await runCli(["login"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("camp login <server-url>");
  });

  it("adds http for a bare IP address and says so", async () => {
    const s = await fakeServer(["approved"]);
    const r = await runCli(["login", s.url.replace("http://", ""), "--no-browser"]);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("using http");
  });

  it("C20: warns once, on stderr, when the token would go over plain http to another machine, and not for this machine or https", async () => {
    expect(sendsTokenInClear("http://203.0.113.7")).toBe(true);
    expect(sendsTokenInClear("http://deploy.example.com:8080")).toBe(true);
    expect(sendsTokenInClear("https://203.0.113.7")).toBe(false);
    for (const local of ["http://127.0.0.1:3000", "http://localhost", "http://app.localhost", "http://[::1]:3000", "http://127.1.2.3"]) expect(sendsTokenInClear(local), local).toBe(false);
    const r = await runCli(["login", "http://192.0.2.1:9", "--token-stdin"], { stdinText: "camp_sometoken0123456789", signal: AbortSignal.timeout(400) });
    expect(r.stderr.match(/sent in clear text/g)).toHaveLength(1);
    expect(r.stdout).not.toContain("sometoken0123456789");
    const s = await fakeServer(["approved"]);
    expect((await runCli(["login", s.url, "--no-browser"])).stderr).not.toContain("clear text");
  });

  it("says plainly when nothing answers", async () => {
    const r = await runCli(["login", "http://127.0.0.1:1", "--json"]);
    expect(r.code).toBe(8);
    const e = r.json<{ error: { code: string; hint: string } }>().error;
    expect(e.code).toBe("server_unreachable");
    expect(e.hint).toContain("running");
  });

  it("says plainly when something answers that is not this product", async () => {
    const other = await startFakeServer((_req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<html>hello</html>"); });
    closers.push(other.close);
    const r = await runCli(["login", other.url]);
    expect(r.code).toBe(8);
    expect(r.stderr).toContain("does not look like");
  });
});

describe("addresses and browsers", () => {
  it("adds https to a host name and http to an IP address or localhost, and leaves a given scheme alone", () => {
    expect(parseServerInput("deploy.example.com").url).toBe("https://deploy.example.com");
    expect(parseServerInput("deploy.example.com").assumed?.scheme).toBe("https");
    expect(parseServerInput("203.0.113.7").url).toBe("http://203.0.113.7");
    expect(parseServerInput("203.0.113.7:8080").url).toBe("http://203.0.113.7:8080");
    expect(parseServerInput("[::1]:3000").url).toBe("http://[::1]:3000");
    expect(parseServerInput("localhost:3000").url).toBe("http://localhost:3000");
    expect(parseServerInput("http://203.0.113.7/").url).toBe("http://203.0.113.7");
    expect(parseServerInput("http://deploy.example.com").assumed).toBeUndefined();
    expect(() => parseServerInput("ftp://x")).toThrow();
  });

  it("opens a browser only where a person could see it", () => {
    expect(canOpenBrowser({}, "darwin", true)).toBe(true);
    expect(canOpenBrowser({}, "win32", true)).toBe(true);
    expect(canOpenBrowser({ DISPLAY: ":0" }, "linux", true)).toBe(true);
    expect(canOpenBrowser({}, "linux", true)).toBe(false); // no display
    expect(canOpenBrowser({ DISPLAY: ":0" }, "linux", false)).toBe(false); // output is not a terminal
    expect(canOpenBrowser({ DISPLAY: ":0", CI: "true" }, "linux", true)).toBe(false);
    expect(canOpenBrowser({ DISPLAY: ":0", SSH_CONNECTION: "1 2 3 4" }, "linux", true)).toBe(false);
  });
});

describe("config file protection", () => {
  it.skipIf(process.platform === "win32")("keeps the folder at 0700 and the file at 0600 (Windows has no such mode bits: the file sits in the per-user profile folder)", async () => {
    const s = await fakeServer();
    const dir = configDir();
    const r = await runCli(["login", s.url, "--token", AGENT_TOKEN], { env: { CAMP_CONFIG_DIR: dir } });
    expect(r.code).toBe(0);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "config.json")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dir, "config.json"), "utf8")).toContain(AGENT_TOKEN);
  });
});

describe("whoami", () => {
  it("says it is not signed in, exit 3, with no server and with a server but no token", async () => {
    const none = await runCli(["whoami"]);
    expect(none.code).toBe(3);
    expect(none.stderr).toContain("camp login");
    const noToken = await runCli(["whoami", "--json"], { env: { CAMP_SERVER: "http://127.0.0.1:1" } });
    expect(noToken.code).toBe(3);
    expect(noToken.json<{ error: { code: string } }>().error.code).toBe("not_signed_in");
  });

  it("shows server, user and how it is signed in, for a saved login, the environment and the flag", async () => {
    const s = await fakeServer();
    const dir = makeTempDir();
    createConfigStore(dir).saveServer(s.url, AGENT_TOKEN);

    const saved = await runCli(["whoami"], { env: { CAMP_CONFIG_DIR: dir } });
    expect(saved.code).toBe(0);
    expect(saved.stdout).toContain(`server:         ${s.url}`);
    expect(saved.stdout).toContain("owner@example.com (owner)");
    expect(saved.stdout).toContain("saved login");
    expect(saved.stdout).toContain("deploy, logs:read");
    noSecrets(saved);

    const savedJson = await runCli(["whoami", "--json"], { env: { CAMP_CONFIG_DIR: dir } });
    expect(savedJson.json()).toEqual({
      server: s.url, user: { id: user.id, email: user.email, isOwner: true }, authenticatedBy: "saved-login", scopes: ["deploy", "logs:read"],
    });
    noSecrets(savedJson);

    const env = await runCli(["whoami", "--json"], { env: { CAMP_SERVER: s.url, CAMP_TOKEN: BROWSER_TOKEN } });
    expect(env.json<{ authenticatedBy: string }>().authenticatedBy).toBe("environment");
    noSecrets(env);

    const flag = await runCli(["whoami", "--json", "--server", s.url, "--token", BROWSER_TOKEN]);
    expect(flag.json<{ authenticatedBy: string }>().authenticatedBy).toBe("flag");
    noSecrets(flag);
  });

  it("exit 3 when the server no longer accepts the saved token", async () => {
    const s = await fakeServer([], { validTokens: [] });
    const dir = makeTempDir();
    createConfigStore(dir).saveServer(s.url, AGENT_TOKEN);
    const r = await runCli(["whoami"], { env: { CAMP_CONFIG_DIR: dir } });
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("next:");
    noSecrets(r);
  });
});

describe("logout", () => {
  it("removes the saved token, says it was not revoked and where to do that, and keeps other servers", async () => {
    const dir = makeTempDir();
    const store = createConfigStore(dir);
    store.saveServer("http://127.0.0.1:4001", AGENT_TOKEN, { makeCurrent: false });
    store.saveServer("http://127.0.0.1:4002", BROWSER_TOKEN);
    const r = await runCli(["logout"], { env: { CAMP_CONFIG_DIR: dir } });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("NOT revoked");
    expect(r.stdout).toContain("http://127.0.0.1:4002");
    const left = store.read();
    expect(Object.keys(left.servers)).toEqual(["http://127.0.0.1:4001"]);
    expect(left.current).toBeNull();
    noSecrets(r);

    const named = await runCli(["logout", "127.0.0.1:4001", "--json"], { env: { CAMP_CONFIG_DIR: dir } });
    expect(named.json()).toEqual({ server: "http://127.0.0.1:4001", removed: true, revoked: false, revocation: "not_revoked" });
    expect(store.read().servers).toEqual({});
  });

  it("is safe when not signed in", async () => {
    const none = await runCli(["logout", "--json"]);
    expect(none.code).toBe(0);
    expect(none.json()).toEqual({ server: null, removed: false, revoked: false, revocation: "not_attempted" });
    const other = await runCli(["logout", "http://127.0.0.1:4009"]);
    expect(other.code).toBe(0);
    expect(other.stdout).toContain("Not signed in");
  });

  it("warns when an environment variable will still sign commands in, and --dry-run changes nothing", async () => {
    const dir = makeTempDir();
    const store = createConfigStore(dir);
    store.saveServer("http://127.0.0.1:4001", AGENT_TOKEN);
    const dry = await runCli(["logout", "--dry-run"], { env: { CAMP_CONFIG_DIR: dir } });
    expect(dry.code).toBe(0);
    expect(Object.keys(store.read().servers)).toHaveLength(1);
    const r = await runCli(["logout"], { env: { CAMP_CONFIG_DIR: dir, CAMP_TOKEN: BROWSER_TOKEN } });
    expect(r.stderr).toContain("CAMP_TOKEN still gives commands a token");
    expect(r.stderr).not.toContain(BROWSER_TOKEN);
    expect(store.read().servers).toEqual({});
  });
});
