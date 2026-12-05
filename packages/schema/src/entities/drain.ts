import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { openEnum } from "../open-enum.ts";
import { idSchema, timestamp } from "./common.ts";
import { environmentKinds } from "./environment.ts";

// Log drains (task 10.8, Q-27): an account's drains send the runtime and build logs and the request log of the projects, sources and environments
// they are set for to somewhere else: an HTTPS address (signed), Datadog, Axiom, Better Stack or a syslog server over TLS. The owner and the admins
// manage them. A drain's keys are write-only: stored encrypted, never shown again (an HTTPS drain's signing secret is shown once, when it is made).

export const drainSources = ["runtime", "build", "request"] as const;
export const drainKinds = ["https", "datadog", "axiom", "betterstack", "syslog"] as const;

/** The presets whose request format was written from the service's public documentation and has not been run against a live account. Said wherever they are chosen or tested. */
export const unverifiedDrainKinds: readonly string[] = ["datadog", "axiom", "betterstack"];
export const UNVERIFIED_DRAIN_NOTE = "Not verified: the Datadog, Axiom and Better Stack formats follow each service's public documentation and have not been run against a live account. Send a test line and look for it in the service before you rely on this drain.";
/** The note for a drain of this kind, or null (HTTPS and syslog are verified). */
export const unverifiedNoteFor = (kind: string): string | null => (unverifiedDrainKinds.includes(kind) ? UNVERIFIED_DRAIN_NOTE : null);
export const drainFormats = ["ndjson", "json"] as const;
/** Datadog's sites (https://docs.datadoghq.com/getting_started/site/): the intake host is `http-intake.logs.<site>`. */
export const datadogSites = ["datadoghq.com", "us3.datadoghq.com", "us5.datadoghq.com", "datadoghq.eu", "ap1.datadoghq.com", "ddog-gov.com"] as const;
export const drainLimits = { maxDrains: 10, maxHeaders: 10, defaultSyslogPort: 6514 } as const;

/** What one delivered line is. A runtime or build line has `stream` and `message`; a request has `method`, `path`, `status`, `durationMs` and `bytes`. */
export const drainLineSchema = z.object({
  timestamp: timestamp,
  source: z.enum(drainSources),
  project: z.string().describe("The project's slug."),
  app: z.string().describe("The app's slug."),
  environment: z.enum(environmentKinds),
  deploymentId: idSchema(idPrefixes.deployment),
  stream: z.enum(["stdout", "stderr", "system"]).optional(),
  message: z.string().optional(),
  host: z.string().optional(),
  method: z.string().optional(),
  path: z.string().optional(),
  status: z.number().int().optional(),
  durationMs: z.number().optional(),
  bytes: z.number().int().optional(),
}).meta({ id: "DrainLine" });
export type DrainLine = z.infer<typeof drainLineSchema>;

const headerName = z.string().regex(/^[A-Za-z0-9-]{1,60}$/, "A header name is letters, digits and dashes.");
const headerValue = z.string().min(1).max(500).regex(/^[\x20-\x7e]+$/, "A header value is printable ASCII.");
const hostName = z.string().trim().min(1).max(253).regex(/^[A-Za-z0-9.-]+$/, "Give a host name without a scheme or a path.");

export const drainDestinationInputSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("https"),
    url: z.url().max(2000).refine((u) => u.startsWith("https://"), "Use an https address."),
    format: z.enum(drainFormats).default("ndjson").describe("`ndjson`: one JSON line per log line. `json`: one JSON array per delivery."),
    headers: z.record(headerName, headerValue).refine((h) => Object.keys(h).length <= drainLimits.maxHeaders, `At most ${drainLimits.maxHeaders} headers.`).optional().describe("Extra headers, for example an Authorization header. Write-only: only their names are shown."),
  }),
  z.object({ kind: z.literal("datadog"), site: z.enum(datadogSites), apiKey: z.string().min(8).max(200).describe("A Datadog API key. Write-only.") }),
  z.object({ kind: z.literal("axiom"), dataset: z.string().trim().min(1).max(200).regex(/^[A-Za-z0-9_.-]+$/), token: z.string().min(8).max(500).describe("An Axiom API token that may ingest into the dataset. Write-only."), host: hostName.optional().describe("The API host. Default `api.axiom.co`.") }),
  z.object({ kind: z.literal("betterstack"), host: hostName.describe("The source's ingesting host, for example `s1234.eu-nbg-2.betterstackdata.com`."), token: z.string().min(8).max(500).describe("The source token. Write-only.") }),
  z.object({ kind: z.literal("syslog"), host: hostName, port: z.number().int().min(1).max(65535).default(drainLimits.defaultSyslogPort) }),
]).meta({ id: "DrainDestinationInput" });
export type DrainDestinationInput = z.input<typeof drainDestinationInputSchema>;

const projects = z.array(z.string().min(1).max(100)).max(100).describe("The projects it carries, by slug or id. Empty or left out: every project, now and later.");
const sources = z.array(z.enum(drainSources)).min(1).max(drainSources.length).describe("What it carries: `runtime`, `build`, `request`. Default: all three.");
const environments = z.array(z.enum(environmentKinds)).min(1).max(environmentKinds.length).describe("`production`, `preview`. Default: both.");

export const createDrainInputSchema = z.object({
  name: z.string().trim().min(1).max(60),
  destination: drainDestinationInputSchema,
  projects: projects.optional(),
  sources: sources.optional(),
  environments: environments.optional(),
}).meta({ id: "CreateDrainInput" });

export const updateDrainInputSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  destination: drainDestinationInputSchema.optional().describe("Replaces the whole destination, keys included (they are never shown, so they cannot be kept in part)."),
  projects: projects.optional().describe("Replaces the list. An empty list means every project."),
  sources: sources.optional(),
  environments: environments.optional(),
  enabled: z.boolean().optional().describe("Switch it off to stop delivery and keep the settings."),
}).meta({ id: "UpdateDrainInput" });

export const drainStatusSchema = z.object({
  lastSuccessAt: timestamp.nullable().describe("When, in UTC with milliseconds, a delivery last got an answer that says it was received."),
  lastAttemptAt: timestamp.nullable(),
  lastError: z.string().nullable().describe("Why the last delivery failed, without the address or any key; null after a success."),
  sentLines: z.number().int().describe("Lines delivered since the drain was made."),
  droppedLines: z.number().int().describe("Lines thrown away, oldest first, because the receiver was too slow or down and the buffer was full."),
}).meta({ id: "DrainStatus" });

export const drainSchema = z.object({
  id: idSchema(idPrefixes.logDrain),
  name: z.string(),
  enabled: z.boolean(),
  kind: openEnum(drainKinds),
  destination: z.object({
    url: z.string().nullable().describe("An HTTPS drain's address with the path and query hidden (it may carry a token)."),
    format: openEnum(drainFormats).nullable(),
    headerNames: z.array(z.string()).describe("The names of an HTTPS drain's extra headers; the values are never shown."),
    site: openEnum(datadogSites).nullable(),
    dataset: z.string().nullable(),
    host: z.string().nullable(),
    port: z.number().int().nullable(),
  }),
  projects: z.array(z.object({ id: idSchema(idPrefixes.project), slug: z.string(), name: z.string() })).describe("Empty: every project."),
  sources: z.array(openEnum(drainSources)),
  environments: z.array(openEnum(environmentKinds)),
  status: drainStatusSchema,
  createdAt: timestamp,
  updatedAt: timestamp,
}).meta({ id: "Drain" });
export type Drain = z.infer<typeof drainSchema>;

export const drainListSchema = z.object({ items: z.array(drainSchema) }).meta({ id: "DrainList" });

export const drainCreatedSchema = drainSchema.extend({
  signingSecret: z.string().nullable().describe("An HTTPS drain's signing secret: every delivery carries `X-Basecamp-Signature: sha256=<hex HMAC-SHA256 of the body>`. Shown only here; null for the other kinds."),
}).meta({ id: "DrainCreated" });
export type DrainCreated = z.infer<typeof drainCreatedSchema>;

export const drainTestSchema = z.object({
  ok: z.boolean(),
  error: z.string().nullable().describe("Why the sample line did not arrive (never the address or a key); null when it did."),
  note: z.string().nullable().optional().describe("Set for a Datadog, Axiom or Better Stack drain: that preset's format has not been verified against a live account, so a test line that was accepted is not yet proof the service shows it. Null otherwise."),
}).meta({ id: "DrainTest" });
