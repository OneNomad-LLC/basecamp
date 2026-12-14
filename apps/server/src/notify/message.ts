// What a notification says, and how each channel format carries it. Pure: no database, no network (the tests call these directly).
// Every message names the project, the app, what happened, when, and links to the dashboard page about it. Nothing secret is in an event's
// detail (the writers see to that), so nothing here needs to hide anything.

export type EventType = "deploy.failed" | "app.down" | "app.recovered" | "cron.failed" | "backup.failed" | "domain.misconfigured" | "domain.recovered" | "update.waiting" | "disk.high" | "test";

/** An `app_event` row with the names a message needs. */
export interface EventView {
  id: string;
  type: EventType | (string & Record<never, never>);
  at: Date;
  project: { slug: string; name: string } | null;
  app: { slug: string; name: string } | null;
  detail: Record<string, unknown>;
  /** The server's public address, no trailing slash. */
  baseUrl: string;
}

export interface Message {
  /** One line: what happened, with the app. */
  title: string;
  /** A sentence or two: the details. */
  text: string;
  /** Where in the dashboard to look. */
  url: string;
  /** `bad`, `good` or `info`: a red, green or grey accent. */
  tone: "bad" | "good" | "info";
  fields: { label: string; value: string }[];
  /** Production is not serving: an email is marked high priority. */
  urgent?: boolean;
}

const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");

export function duration(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return `${m} minute${m === 1 ? "" : "s"}`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} hour${h === 1 ? "" : "s"}${m % 60 ? ` ${m % 60} min` : ""}` : `${Math.floor(h / 24)} day${h >= 48 ? "s" : ""} ${h % 24} h`;
}

/** The dashboard page an event is about. */
export function linkFor(e: EventView): string {
  const app = e.project && e.app ? `${e.baseUrl}/projects/${e.project.slug}/apps/${e.app.slug}` : null;
  switch (e.type) {
    case "deploy.failed": return app ? `${app}/deployments/${str(e.detail.deploymentId)}` : e.baseUrl;
    case "cron.failed": return app ? `${app}/cron` : e.baseUrl;
    case "app.down": case "app.recovered": return app ?? e.baseUrl;
    case "domain.misconfigured": case "domain.recovered": return app ? `${app}/domains` : e.baseUrl;
    case "backup.failed": case "update.waiting": case "disk.high": return `${e.baseUrl}/settings`;
    default: return e.project ? `${e.baseUrl}/projects/${e.project.slug}/settings` : `${e.baseUrl}/settings`;
  }
}

export function describe(e: EventView): Message {
  const where = e.project ? (e.app ? `${e.project.name} / ${e.app.name}` : e.project.name) : "The server";
  const appName = e.app?.name ?? e.project?.name ?? "the server";
  const d = e.detail;
  const base = { url: linkFor(e), fields: [{ label: "Project", value: e.project?.name ?? "(server)" }, ...(e.app ? [{ label: "App", value: e.app.name }] : []), { label: "When", value: e.at.toISOString() }] };
  switch (e.type) {
    case "deploy.failed": {
      const env = str(d.environment) || "production";
      return { ...base, tone: "bad", title: `Deploy failed: ${appName}`, text: `${where}: a ${env} deploy failed${d.step ? ` at the ${str(d.step).replace(/_/g, " ")} step` : ""}. ${str(d.summary)}`.trim(),
        fields: [...base.fields, ...(d.kind ? [{ label: "Why", value: str(d.kind) }] : [])] };
    }
    case "app.down":
      return { ...base, tone: "bad", urgent: true, title: `App down: ${appName}`, text: `${where} has not answered its health check for ${str(d.failures) || "several"} checks in a row. The live version is not serving.${d.restarted ? " Its container was running, so Basecamp restarted it. A recovery message follows if that brings it back." : ""}` };
    case "app.recovered":
      return { ...base, tone: "good", title: `App recovered: ${appName}`, text: `${where} answers its health check again${d.downMs ? ` after ${duration(Number(d.downMs))} down` : ""}.` };
    case "domain.misconfigured":
      return { ...base, tone: "bad", title: `Invalid configuration: ${str(d.hostname)}`, text: `${where}: the domain ${str(d.hostname)} no longer points at this server, but it keeps serving the app until its route changes. ${str(d.message)}`.trim(),
        fields: [...base.fields, { label: "Domain", value: str(d.hostname) }, ...(Array.isArray(d.found) && d.found.length ? [{ label: "DNS answered", value: d.found.map(str).join(", ") }] : []), ...(d.record ? [{ label: "Record to fix", value: str(d.record) }] : [])] };
    case "domain.recovered":
      return { ...base, tone: "good", title: `Domain recovered: ${str(d.hostname)}`, text: `${where}: the domain ${str(d.hostname)} points at this server again${d.downMs ? ` after ${duration(Number(d.downMs))}` : ""}.`, fields: [...base.fields, { label: "Domain", value: str(d.hostname) }] };
    case "cron.failed":
      return { ...base, tone: "bad", title: `Cron failed: ${str(d.path) || appName}`, text: `${where}: the cron job ${str(d.path)} (${str(d.schedule)}) ${d.outcome === "timed_out" ? "timed out" : "failed"}${d.statusCode ? ` with status ${str(d.statusCode)}` : ""}.${d.error ? ` ${str(d.error)}` : ""}`.trim() };
    case "backup.failed":
      return { ...base, tone: "bad", title: `Backup failed: ${str(d.target) || "backup"}`, text: `${where}: the ${str(d.stage) === "upload" ? "off-server copy of the" : ""} backup of ${str(d.target)} failed.${d.error ? ` ${str(d.error)}` : ""}${d.localCopyKept ? " The copy on the server was kept." : ""}`.replace(/\s+/g, " ").trim() };
    case "update.waiting":
      return { ...base, tone: "info", title: `Update waiting: version ${str(d.version)}`, text: `${where}: version ${str(d.version)} is available, but it has breaking changes${Array.isArray(d.breaking) && d.breaking.length ? ` (in ${d.breaking.map(str).join(", ")})` : ""}, so it was not installed automatically. Read the release notes, then start the update in Settings.` };
    case "disk.high":
      return { ...base, tone: "bad", title: `Disk ${str(d.usedPercent)}% full`, text: `${where}: the disk is ${str(d.usedPercent)}% full (${(Number(d.freeBytes) / 1024 ** 3).toFixed(1)} GB free of ${(Number(d.totalBytes) / 1024 ** 3).toFixed(0)} GB). New builds are refused when less than 10 GB, or a tenth of the disk, is free. Remove apps or old deployments you no longer need, or add disk space.` };
    default:
      return { ...base, tone: "info", title: "Test message", text: `${where}: this is a test message from Nomad Basecamp. If you can read it, this channel works.` };
  }
}

const colour = { bad: 0xe5484d, good: 0x30a46c, info: 0x8b8d98 } as const;

/** Slack incoming webhook: blocks, with `text` as the fallback for notifications. */
export const slackBody = (m: Message) => ({
  text: `${m.title}: ${m.text}`,
  blocks: [
    { type: "header", text: { type: "plain_text", text: m.title.slice(0, 150) } },
    { type: "section", text: { type: "mrkdwn", text: m.text.slice(0, 2900) } },
    { type: "context", elements: [{ type: "mrkdwn", text: m.fields.map((f) => `*${f.label}:* ${f.value}`).join("   ") }] },
    { type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "Open in Basecamp" }, url: m.url }] },
  ],
});

/** Discord webhook: one embed (the title links to the dashboard page). */
export const discordBody = (m: Message, at: Date) => ({
  username: "Nomad Basecamp",
  embeds: [{ title: m.title.slice(0, 256), url: m.url, description: m.text.slice(0, 4000), color: colour[m.tone], fields: m.fields.map((f) => ({ name: f.label, value: f.value.slice(0, 1000) || "-", inline: true })), timestamp: at.toISOString() }],
});

/** The plain JSON format: the event object itself. */
export const jsonBody = (e: EventView, m: Message) => ({
  event: e.type, id: e.id, at: e.at.toISOString(), title: m.title, summary: m.text, url: m.url,
  project: e.project, app: e.app, detail: e.detail,
});

export const emailMessage = (m: Message): { subject: string; text: string; urgent: boolean } => ({
  urgent: m.urgent === true,
  subject: `[Basecamp] ${m.title}`,
  text: `${m.text}\n\n${m.fields.map((f) => `${f.label}: ${f.value}`).join("\n")}\n\nOpen in Basecamp: ${m.url}\n`,
});

/** `https://hooks.slack.com/…a1b2`: the origin and the last four characters, because the path carries a token. */
export function maskUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const rest = `${u.pathname}${u.search}`;
    return rest.length > 1 ? `${u.origin}/…${rest.slice(-4)}` : u.origin;
  } catch {
    return "…";
  }
}
