import { drainDestinationInputSchema, drainSources, type Drain } from "@onenomad/schema/entities/drain";
import { environmentKinds } from "@onenomad/schema/entities/environment";
import { z } from "zod";
import { tool, written, read, dry, plural, dropUndefined, type ToolDef } from "./kit.ts";

// Log drains: where an account's runtime, build and request logs are sent on. The owner and the admins manage them. A key that goes in (a preset's API key or
// token, a header's value) is never returned; an HTTPS drain's signing secret comes back once, in the structured result of add_log_drain and never in the text.
const drain = z.string().min(1).describe("The drain's name or id (`drn_...`), from list_log_drains.");
const scope = {
  projects: z.array(z.string().min(1)).optional().describe("The projects it carries, by slug or id. Empty: every project (only the owner may). Left out: unchanged on update; every project on add."),
  sources: z.array(z.enum(drainSources)).min(1).optional().describe("`runtime` (what the app prints), `build` (the deployment's build and start log), `request` (one line per request). Default: all three."),
  environments: z.array(z.enum(environmentKinds)).min(1).optional().describe("`production`, `preview`. Default: both."),
};
const destination = drainDestinationInputSchema.describe("Where it sends. `https`: `url` (an https address), `format` (`ndjson` or `json`), optional `headers`; signed. `datadog`: `site` and `apiKey`. `axiom`: `dataset`, `token`, optional `host`. `betterstack`: `host` (the source's ingesting host) and `token`. `syslog`: `host` and `port` (RFC 5424 over TLS, a certificate the system trusts). Keys are never shown again.");

const where = (d: Drain): string => {
  const x = d.destination;
  switch (d.kind) {
    case "https": return `${x.url} (${x.format})`;
    case "datadog": return `Datadog ${x.site}`;
    case "axiom": return `Axiom ${x.dataset}`;
    case "betterstack": return `Better Stack ${x.host}`;
    case "syslog": return `syslog ${x.host}:${x.port}`;
    default: return d.kind;
  }
};
const line = (d: Drain): string =>
  `${d.name} -> ${where(d)}; ${d.projects.length ? d.projects.map((p) => p.slug).join(", ") : "all projects"}; ${d.sources.join(", ")}; ${d.environments.join(", ")}; ${d.enabled ? (d.status.lastError ? `failing: ${d.status.lastError}` : d.status.lastSuccessAt ? `last delivered ${d.status.lastSuccessAt}` : "nothing delivered yet") : "switched off"}; ${plural(d.status.sentLines, "line")} sent, ${d.status.droppedLines} dropped`;

export const drainTools: ToolDef[] = [
  tool({
    name: "list_log_drains", title: "List the log drains", ops: ["drainsList"], input: z.object({}),
    description: "The account's log drains: where each sends (an address is masked; keys and header values are never shown), which projects, sources and environments it carries, and its delivery status: when it last delivered, its last error, how many lines it sent and how many it dropped (thrown away, oldest first, because the receiver was down or slow). Needs the `deploy` scope and the owner or a project admin; an admin sees only drains set for projects they administer. Returns `{ items }`.",
    run: async (_a, { client, signal }) => { const l = await client.drainsList({ signal }); return read(l, `${plural(l.items.length, "drain")}${l.items.map((d) => `\n${line(d)}`).join("")}`); },
  }),
  tool({
    name: "add_log_drain", title: "Add a log drain", ops: ["drainsCreate"],
    input: z.object({ name: z.string().min(1).max(60).describe("A name, unique in the account."), destination, ...scope }),
    description: "Add a log drain. Lines are batched, retried, and never slow an app: when the receiver is down the oldest are dropped and counted. A private network address is refused unless the owner allowed it (update_notification_settings). An `https` drain is signed: the structured result's `signingSecret` (every delivery carries `X-Basecamp-Signature: sha256=<HMAC-SHA256 of the body>`) is shown only there, once, and never in the text, so tell the person to store it. Run test_log_drain afterwards. At most 10 drains. Needs the `deploy` scope and the owner or a project admin (an admin names projects they administer; only the owner may carry every project). Call with `dry_run: true` first.",
    run: async (a, { client, signal }) => written(await client.drainsCreate({ body: { name: a.name, destination: a.destination, ...dropUndefined({ projects: a.projects, sources: a.sources, environments: a.environments }) }, dryRun: dry(a), signal }),
      (d) => `Added ${line(d)}.${d.signingSecret ? " Its signing secret is in the structured result, once; it is not shown again." : ""}`),
  }),
  tool({
    name: "update_log_drain", title: "Change a log drain", ops: ["drainsUpdate"], idempotent: true,
    input: z.object({ drain, name: z.string().min(1).max(60).optional(), destination: destination.optional().describe("A new destination replaces the old one whole, keys included. A drain of another kind cannot become an `https` one (add a new drain)."), ...scope, enabled: z.boolean().optional().describe("false switches it off and keeps its settings.") }),
    description: "Change a drain's name, destination, projects, sources or environments, or switch it off or on. Fields left out are kept. An https drain keeps its signing secret when its address changes. Needs the `deploy` scope and the owner or a project admin. Call with `dry_run: true` first.",
    run: async (a, { client, signal }) => written(await client.drainsUpdate({ params: { drain: a.drain }, body: dropUndefined({ name: a.name, destination: a.destination, projects: a.projects, sources: a.sources, environments: a.environments, enabled: a.enabled }), dryRun: dry(a), signal }), (d) => `Updated ${line(d)}.`),
  }),
  tool({
    name: "remove_log_drain", title: "Remove a log drain", ops: ["drainsDelete"], destructive: true, idempotent: true, input: z.object({ drain }),
    description: "Delete a drain; lines still waiting in its buffer are lost. Needs the `deploy` scope and the owner or a project admin. Call with `dry_run: true` first.",
    run: async (a, { client, signal }) => written(await client.drainsDelete({ params: { drain: a.drain }, dryRun: dry(a), signal }), () => `Deleted the drain ${a.drain}.`),
  }),
  tool({
    name: "test_log_drain", title: "Send a sample line to a log drain", ops: ["drainsTest"], input: z.object({ drain }),
    description: "Send one sample line to a drain now. Returns `{ ok, error, note }`: `error` says why it did not arrive (never the address or a key); `note` is set for a Datadog, Axiom or Better Stack drain, whose format is not verified against a live account yet: a sent line is not proof the service shows it. Needs the `deploy` scope and the owner or a project admin.",
    run: async (a, { client, signal }) => written(await client.drainsTest({ params: { drain: a.drain }, dryRun: dry(a), signal }), (r) => `${r.ok ? `The sample line to ${a.drain} was sent.` : `The sample line to ${a.drain} did not arrive: ${r.error}`}${r.note ? ` ${r.note}` : ""}`),
  }),
];
