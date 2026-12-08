import { afterAll, afterEach, describe, expect, it } from "vitest";
import { apiError } from "@onenomad/schema/errors";
import { brand } from "@onenomad/schema/brand";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { cleanTempDirs, runCli, sendJson, startFakeServer } from "../src/testing.ts";

// `camp notify`, through the real SDK against a fake server that records every request.

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

const TOKEN = `${brand.tokenPrefix}logintokenforthecli00000001`;
const stamp = "2026-01-01T00:00:00.000Z";
const ntf = newId(idPrefixes.notificationTarget);
const URL_WITH_TOKEN = "https://hooks.slack.com/services/T000/B000/XXXXsecretYYYY";
const channelOf = (over: Record<string, unknown> = {}) => ({
  id: ntf, projectId: newId(idPrefixes.project), name: "ops", kind: "webhook", format: "slack", url: "https://hooks.slack.com/…YYYY", to: [],
  events: ["deploy.failed", "app.down", "cron.failed", "backup.failed", "domain.misconfigured", "update.waiting", "disk.high"], createdAt: stamp, updatedAt: stamp, ...over,
});
const plan = { dryRun: true, summary: "Would do it.", wouldDo: [{ action: "x", target: "ops" }], warnings: [] };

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
  const cli = (argv: string[], opts: { stdinText?: string } = {}) => runCli(["--project", "site", ...argv], { env: { CAMP_SERVER: s.url, CAMP_TOKEN: TOKEN }, ...opts });
  return { cli, calls };
}

const base = "/v1/projects/site/notifications";

describe("notify channels list", () => {
  it("shows name, kind, where it goes (masked) and the events; --json is the API's list; --platform asks for the server's", async () => {
    const body = { items: [channelOf(), channelOf({ id: newId(idPrefixes.notificationTarget), name: "team", kind: "email", format: null, url: null, to: ["a@example.com"], events: [] })] };
    const s = await fake(() => [200, body]);
    const r = await s.cli(["notify", "channels", "list"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "GET", path: `${base}/channels` });
    expect(r.stdout).toMatch(/NAME\s+KIND\s+GOES TO\s+EVENTS/);
    expect(r.stdout).toContain("https://hooks.slack.com/…YYYY (slack)");
    expect(r.stdout).toContain("none (silenced)");
    expect((await s.cli(["notify", "channels", "list", "--json"])).json()).toEqual(body);
    await s.cli(["notify", "channels", "list", "--platform"]);
    expect(s.calls.at(-1)).toMatchObject({ method: "GET", path: "/v1/notifications/channels" });
  });

  it("says how to add one when there are none", async () => {
    const s = await fake(() => [200, { items: [] }]);
    expect((await s.cli(["notify", "channels", "list"])).stdout).toContain("notify channels add");
  });
});

describe("notify channels add", () => {
  it("reads the webhook address from standard input, sends the format and events, and never prints the address", async () => {
    const s = await fake(() => [201, channelOf({ events: ["deploy.failed", "app.down"] })]);
    const r = await s.cli(["notify", "channels", "add", "ops", "--webhook-stdin", "--format", "slack", "--events", "deploy.failed,app.down"], { stdinText: `${URL_WITH_TOKEN}\n` });
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "POST", path: `${base}/channels`, body: { name: "ops", kind: "webhook", url: URL_WITH_TOKEN, format: "slack", events: ["deploy.failed", "app.down"] } });
    expect(r.stdout + r.stderr).not.toContain("XXXXsecret");
    expect(r.stdout).toContain("Added ops");
    expect(r.stdout).toContain("notify channels test ops");
  });

  it("adds an email list, and to the server with --platform", async () => {
    const s = await fake(() => [201, channelOf({ kind: "email", format: null, url: null, to: ["a@example.com", "b@example.com"] })]);
    const r = await s.cli(["notify", "channels", "add", "team", "--email", "a@example.com, b@example.com", "--platform"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ path: "/v1/notifications/channels", body: { name: "team", kind: "email", to: ["a@example.com", "b@example.com"] } });
  });

  it("is a dry run with --dry-run, and refuses a bad flag before sending anything", async () => {
    const s = await fake(() => [200, plan]);
    const dry = await s.cli(["notify", "channels", "add", "ops", "--webhook", "https://x.example.com/h", "--dry-run"]);
    expect(dry.code, dry.stderr).toBe(0);
    expect(s.calls[0]!.query.get("dryRun")).toBe("true");
    const n = s.calls.length;
    for (const argv of [
      ["add", "ops"], ["add", "ops", "--webhook", "https://x.example.com", "--email", "a@example.com"], ["add", "ops", "--webhook", "https://x.example.com", "--format", "teams"],
      ["add", "ops", "--webhook", "https://x.example.com", "--events", "deploy.failed,nope"], ["add", "ops", "--email", "a@example.com", "--format", "slack"],
    ]) {
      const r = await s.cli(["notify", "channels", ...argv]);
      expect(r.code, argv.join(" ")).toBe(2);
    }
    expect(s.calls).toHaveLength(n);
  });

  it("shows the API's reason when email has no SMTP settings behind it", async () => {
    const s = await fake(() => [409, apiError("conflict", { reason: "smtp_not_configured" }, { message: "Email needs SMTP settings, and the owner has not saved any.", hint: "Ask the owner." })]);
    const r = await s.cli(["notify", "channels", "add", "team", "--email", "a@example.com"]);
    expect(r.code).toBe(11);
    expect(r.stderr).toContain("Email needs SMTP settings");
  });
});

describe("notify channels update, rm and test", () => {
  it("replaces the events, and says what to change when no flag is given", async () => {
    const s = await fake(() => [200, channelOf({ events: [] })]);
    const r = await s.cli(["notify", "channels", "update", "ops", "--events", ""]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "PATCH", path: `${base}/channels/ops`, body: { events: [] } });
    expect(r.stdout).toContain("silenced");
    expect((await s.cli(["notify", "channels", "update", "ops"])).code).toBe(2);
  });

  it("removes with --yes, never asks when there is no terminal, and plans with --dry-run", async () => {
    const s = await fake((c) => [200, c.query.get("dryRun") ? plan : { id: ntf, deleted: true }]);
    const refused = await s.cli(["notify", "channels", "rm", "ops"]);
    expect(refused.code).toBe(2);
    expect(s.calls).toHaveLength(0);
    const ok = await s.cli(["notify", "channels", "rm", "ops", "--yes"]);
    expect(ok.code, ok.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "DELETE", path: `${base}/channels/ops` });
    const dry = await s.cli(["notify", "channels", "rm", "ops", "--dry-run"]);
    expect(dry.code).toBe(0);
    expect(s.calls.at(-1)!.query.get("dryRun")).toBe("true");
  });

  it("tests a channel: exit 0 when it arrives, exit 7 with the reason when it does not", async () => {
    let ok = true;
    const s = await fake(() => [200, ok ? { ok: true, error: null } : { ok: false, error: "The receiver answered 404." }]);
    expect((await s.cli(["notify", "channels", "test", "ops"])).code).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "POST", path: `${base}/channels/ops/test` });
    ok = false;
    const r = await s.cli(["notify", "channels", "test", "ops", "--platform"]);
    expect(r.code).toBe(7);
    expect(r.stderr).toContain("The receiver answered 404.");
    expect(s.calls.at(-1)!.path).toBe("/v1/notifications/channels/ops/test");
  });
});

describe("notify deliveries and smtp", () => {
  it("lists deliveries with their status and error", async () => {
    const s = await fake(() => [200, { items: [{ id: newId(idPrefixes.notificationDelivery), channelId: ntf, channelName: "ops", eventId: newId(idPrefixes.event), event: "deploy.failed", status: "failed", attempts: 3, lastError: "The receiver answered 500.", createdAt: stamp, sentAt: null }] }]);
    const r = await s.cli(["notify", "deliveries"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]!.path).toBe(`${base}/deliveries`);
    expect(r.stdout).toContain("The receiver answered 500.");
  });

  it("shows the SMTP settings, saves them with the password from standard input, and never prints it", async () => {
    const smtp = { host: "mail.example.com", port: 587, tls: "starttls", username: "me", passwordSet: true, from: "basecamp@example.com" };
    const s = await fake((c) => [200, { smtp: c.method === "GET" ? null : smtp }]);
    const none = await s.cli(["notify", "smtp"]);
    expect(none.stdout).toContain("No SMTP settings");
    const r = await s.cli(["notify", "smtp", "--host", "mail.example.com", "--port", "587", "--tls", "starttls", "--user", "me", "--password-stdin", "--from", "basecamp@example.com"], { stdinText: "pw-secret-1\n" });
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls.at(-1)).toMatchObject({ method: "PATCH", path: "/v1/notifications/smtp", body: { host: "mail.example.com", port: 587, tls: "starttls", username: "me", password: "pw-secret-1", from: "basecamp@example.com" } });
    expect(r.stdout + r.stderr).not.toContain("pw-secret-1");
    expect(r.stdout).toContain("password saved");
    expect((await s.cli(["notify", "smtp", "--host", "x.example.com"])).code).toBe(2); // no tls, from or port to build on
  });

  it("shows and changes whether webhooks may go to private addresses", async () => {
    const s = await fake((c) => [200, { allowPrivateWebhookTargets: c.method === "PATCH" ? (c.body as { allowPrivateWebhookTargets: boolean }).allowPrivateWebhookTargets : false }]);
    expect((await s.cli(["notify", "settings"])).stdout).toContain("refused");
    const r = await s.cli(["notify", "settings", "--allow-private-targets"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls.at(-1)).toMatchObject({ method: "PATCH", path: "/v1/notifications/settings", body: { allowPrivateWebhookTargets: true } });
    expect(r.stdout).toContain("may go to private");
    expect((await s.cli(["notify", "settings", "--allow-private-targets", "--refuse-private-targets"])).code).toBe(2);
  });

  it("sends a test email, and removes the settings", async () => {
    const s = await fake((c) => [200, c.method === "DELETE" ? { removed: true } : { ok: true, to: "me@example.com", error: null }]);
    const t = await s.cli(["notify", "smtp", "test", "--to", "me@example.com"]);
    expect(t.code, t.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "POST", path: "/v1/notifications/smtp/test", body: { to: "me@example.com" } });
    expect((await s.cli(["notify", "smtp", "rm"])).code).toBe(0);
    expect(s.calls.at(-1)).toMatchObject({ method: "DELETE", path: "/v1/notifications/smtp" });
  });
});
