import { describe, expect, it } from "vitest";
import { firstSentence } from "../src/notify/events.ts";
import { describe as describeEvent, discordBody, emailMessage, jsonBody, linkFor, maskUrl, slackBody, type EventView } from "../src/notify/message.ts";

// What each event says and how each format carries it (task 7.3). Pure functions: no database, no network.
const at = new Date("2026-12-04T10:15:00.000Z");
const view = (type: string, detail: Record<string, unknown>, over: Partial<EventView> = {}): EventView => ({
  id: "evt_1", type, at, project: { slug: "shop", name: "Shop" }, app: { slug: "web", name: "Web" }, detail, baseUrl: "https://basecamp.example.test", ...over,
});

const cases: [string, EventView, { title: string; says: string[]; link: string; tone: "bad" | "good" | "info" }][] = [
  ["deploy.failed", view("deploy.failed", { deploymentId: "dep_9", environment: "production", kind: "wrong_port", step: "health_check", summary: "The app did not answer on port 3000." }),
    { title: "Deploy failed: Web", says: ["Shop / Web", "production deploy failed", "health check step", "did not answer on port 3000"], link: "https://basecamp.example.test/projects/shop/apps/web/deployments/dep_9", tone: "bad" }],
  ["app.down", view("app.down", { failures: 3, path: "/" }),
    { title: "App down: Web", says: ["Shop / Web", "3 checks in a row"], link: "https://basecamp.example.test/projects/shop/apps/web", tone: "bad" }],
  ["app.recovered", view("app.recovered", { downMs: 7 * 60_000 }),
    { title: "App recovered: Web", says: ["answers its health check again", "after 7 minutes down"], link: "https://basecamp.example.test/projects/shop/apps/web", tone: "good" }],
  ["domain.misconfigured", view("domain.misconfigured", { hostname: "shop.example.com", found: ["A 198.51.100.7"], record: "A shop.example.com 203.0.113.10", message: "shop.example.com points to 198.51.100.7, not to this server (203.0.113.10)." }),
    { title: "Invalid configuration: shop.example.com", says: ["Shop / Web", "no longer points at this server", "keeps serving", "203.0.113.10"], link: "https://basecamp.example.test/projects/shop/apps/web/domains", tone: "bad" }],
  ["domain.recovered", view("domain.recovered", { hostname: "shop.example.com", downMs: 3 * 3600_000 }),
    { title: "Domain recovered: shop.example.com", says: ["points at this server again", "after 3 hours"], link: "https://basecamp.example.test/projects/shop/apps/web/domains", tone: "good" }],
  ["cron.failed", view("cron.failed", { path: "/api/cron", schedule: "*/5 * * * *", outcome: "timed_out", statusCode: null, error: "No answer in 60 seconds." }),
    { title: "Cron failed: /api/cron", says: ["timed out", "*/5 * * * *", "No answer in 60 seconds."], link: "https://basecamp.example.test/projects/shop/apps/web/cron", tone: "bad" }],
  ["backup.failed", view("backup.failed", { target: "shop/main", stage: "upload", error: "AccessDenied", localCopyKept: true }, { app: null }),
    { title: "Backup failed: shop/main", says: ["off-server copy", "AccessDenied", "kept"], link: "https://basecamp.example.test/settings", tone: "bad" }],
  ["a platform backup", view("backup.failed", { target: "platform", stage: "dump", error: "pg_dump failed" }, { app: null, project: null }),
    { title: "Backup failed: platform", says: ["The server", "pg_dump failed"], link: "https://basecamp.example.test/settings", tone: "bad" }],
  ["update.waiting", view("update.waiting", { version: "0.3.1", running: "0.2.0", breaking: ["0.3.0"] }, { app: null, project: null }),
    { title: "Update waiting: version 0.3.1", says: ["The server", "breaking changes (in 0.3.0)", "not installed automatically"], link: "https://basecamp.example.test/settings", tone: "info" }],
  ["disk.high", view("disk.high", { usedPercent: 86, freeBytes: 21 * 1024 ** 3, totalBytes: 154 * 1024 ** 3 }, { app: null, project: null }),
    { title: "Disk 86% full", says: ["The server", "21.0 GB free of 154 GB"], link: "https://basecamp.example.test/settings", tone: "bad" }],
  ["test", view("test", {}, { app: null }),
    { title: "Test message", says: ["test message from Nomad Basecamp"], link: "https://basecamp.example.test/projects/shop/settings", tone: "info" }],
];

describe.each(cases)("%s", (_name, e, want) => {
  const m = describeEvent(e);

  it("says the project, the app, what happened and when, and links to the dashboard", () => {
    expect(m.title).toBe(want.title);
    expect(m.tone).toBe(want.tone);
    expect(m.url).toBe(want.link);
    for (const s of want.says) expect(m.text).toContain(s);
    expect(m.fields.find((f) => f.label === "When")!.value).toBe(at.toISOString());
    expect(m.fields.find((f) => f.label === "Project")!.value).toBe(e.project?.name ?? "(server)");
  });

  it("is a Slack message with a header, the text, the context and a button to the page", () => {
    const b = slackBody(m);
    expect(b.text).toContain(m.title);
    expect(b.blocks.map((x) => x.type)).toEqual(["header", "section", "context", "actions"]);
    expect(b.blocks[0]).toMatchObject({ text: { text: m.title } });
    expect(b.blocks[3]).toMatchObject({ elements: [{ url: want.link }] });
  });

  it("is a Discord embed whose title links to the page and whose colour follows the tone", () => {
    const b = discordBody(m, at);
    expect(b.embeds).toHaveLength(1);
    expect(b.embeds[0]).toMatchObject({ title: m.title, url: want.link, timestamp: at.toISOString() });
    expect(b.embeds[0]!.color).toBe({ bad: 0xe5484d, good: 0x30a46c, info: 0x8b8d98 }[want.tone]);
    expect(b.embeds[0]!.fields.map((f) => f.name)).toContain("When");
  });

  it("is the event object in plain JSON", () => {
    expect(jsonBody(e, m)).toEqual({ event: e.type, id: "evt_1", at: at.toISOString(), title: m.title, summary: m.text, url: want.link, project: e.project, app: e.app, detail: e.detail });
  });

  it("is an email with a subject and the link in the text, high priority only when an app is down", () => {
    const mail = emailMessage(m);
    expect(mail.urgent).toBe(e.type === "app.down");
    expect(mail.subject).toBe(`[Basecamp] ${m.title}`);
    expect(mail.text).toContain(want.link);
    expect(mail.text).toContain(m.text);
  });
});

describe("an app that was restarted", () => {
  it("says so in the outage message, and only then", () => {
    expect(describeEvent(view("app.down", { failures: 3, path: "/", restarted: true })).text).toContain("Basecamp restarted it");
    expect(describeEvent(view("app.down", { failures: 3, path: "/", restarted: false })).text).not.toContain("restarted");
  });
});

describe("helpers", () => {
  it("links an event with no app to the dashboard's front page", () => {
    expect(linkFor(view("app.down", {}, { app: null, project: null }))).toBe("https://basecamp.example.test");
  });

  it("masks a webhook address down to its host and the last four characters", () => {
    expect(maskUrl("https://hooks.slack.com/services/T000/B000/XXXXsecretYYYY")).toBe("https://hooks.slack.com/…YYYY");
    expect(maskUrl("https://example.test/")).toBe("https://example.test");
    expect(maskUrl("https://example.test/hook?token=abcd1234")).toBe("https://example.test/…1234");
    expect(maskUrl("not a url")).toBe("…");
  });

  it("cuts a diagnosis to its first sentence", () => {
    expect(firstSentence("The app did not answer.  It listens on 8080. Set PORT.")).toBe("The app did not answer.");
    expect(firstSentence("No full stop here")).toBe("No full stop here");
    expect(firstSentence(`${"a".repeat(400)}.`)).toHaveLength(300);
  });
});
