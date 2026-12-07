import { eq } from "drizzle-orm";
import { drainDestinationInputSchema, unverifiedNoteFor, type DrainLine } from "@onenomad/schema/entities/drain";
import { decrypt } from "../crypto.ts";
import type { Db } from "../db/client.ts";
import { logDrain } from "../db/schema.ts";
import { logError, warnLimited, type Logger } from "../logger.ts";
import { allowsPrivateTargets } from "../notify/deliver.ts";
import type { Lookup } from "../notify/target.ts";
import type { LogRecord } from "../logs/store.ts";
import { redact } from "../logs/store.ts";
import type { RequestLine } from "../metrics/parse.ts";
import { Batcher } from "./batcher.ts";
import { createContextResolver, type LineContext } from "./context.ts";
import type { Destination } from "./format.ts";
import { sendBatch, type SendOptions } from "./send.ts";

// Delivery of log lines to the account's drains, in the server process (task 10.8). The rules, in the order they matter:
//  1. `ingest*` and `push` are synchronous and cheap, and never wait for a drain: a dead or slow receiver costs a buffer slot, nothing more.
//  2. Each drain has its own buffer of at most `bufferCap` lines. When it is full the oldest line is dropped and counted (shown on the drain's page).
//  3. Every `flushMs` (or when `batchMax` lines are waiting) a drain's buffer is sent as one batch. A failed batch goes back to the front of the buffer and is
//     tried again after 2, 4, 8 ... up to 60 seconds. A batch the receiver refused for its content (a 4xx that is not about keys or load) is dropped and counted.
//  4. The drain's status (last success, last error, lines sent and dropped) is kept in memory and written to its row every few seconds.
// shortcut: lines wait in memory, so a restart loses what was waiting (at most a buffer's worth, a few seconds of lines at a healthy receiver); upgrade to a
// disk queue if a drain must survive a restart.

export const DRAIN_DEFAULTS = { flushMs: 3000, batchMax: 500, bufferCap: 5000, tickMs: 500, persistMs: 10_000, backoffStartMs: 2000, backoffMaxMs: 60_000, messageMax: 4096 } as const;

export interface DrainManagerOptions {
  db: Db;
  key: Buffer;
  clock: () => Date;
  log?: Logger;
  flushMs?: number;
  batchMax?: number;
  bufferCap?: number;
  tickMs?: number;
  persistMs?: number;
  backoffStartMs?: number;
  /** Tests only. */
  lookup?: Lookup;
  ca?: string;
  timeoutMs?: number;
  /** No timer: the caller runs `tick()` (tests). */
  manual?: boolean;
}

interface Status { lastSuccessAt: Date | null; lastAttemptAt: Date | null; lastError: string | null; sentLines: number; droppedLines: number }

interface Live {
  id: string;
  organisationId: string;
  enabled: boolean;
  dest: Destination;
  secret: string | null;
  projectIds: Set<string> | null;
  sources: Set<string>;
  environments: Set<string>;
  buffer: Batcher<DrainLine>;
  status: Status;
  sending: boolean;
  lastFlush: number;
  retryAt: number;
  failures: number;
  dirty: boolean;
}

/** What a stored runtime or build line is, for a drain: the deployment's own steps are "build" (its log), the running app's output is "runtime". */
const sourceOf = (r: Pick<LogRecord, "step">): "runtime" | "build" => (r.step === "runtime" ? "runtime" : "build");

export class DrainManager {
  private live = new Map<string, Live>();
  private resolve: ReturnType<typeof createContextResolver>;
  private timer: NodeJS.Timeout | undefined;
  private lastPersist = 0;
  private readonly o: Required<Pick<DrainManagerOptions, "flushMs" | "batchMax" | "bufferCap" | "tickMs" | "persistMs" | "backoffStartMs">> & DrainManagerOptions;
  /** Whether any enabled drain wants this source: lets a server with no drains pay for nothing. */
  private wanted = new Set<string>();

  constructor(o: DrainManagerOptions) {
    this.o = { flushMs: DRAIN_DEFAULTS.flushMs, batchMax: DRAIN_DEFAULTS.batchMax, bufferCap: DRAIN_DEFAULTS.bufferCap, tickMs: DRAIN_DEFAULTS.tickMs, persistMs: DRAIN_DEFAULTS.persistMs, backoffStartMs: DRAIN_DEFAULTS.backoffStartMs, ...o };
    this.resolve = createContextResolver(o.db, o.key, o.log);
  }

  /** True when some enabled drain wants runtime lines: the runtime follower runs only then. */
  wantsRuntime = (): boolean => this.wanted.has("runtime");

  /** Starts the timer and reads the drains. */
  async start(): Promise<void> {
    await this.reload();
    if (!this.o.manual) { this.timer = setInterval(() => void this.tick(), this.o.tickMs); this.timer.unref(); }
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.persist(true);
  }

  /** Reads the drains from the database again. A drain that is still there keeps its buffer and its status; a deleted one goes with whatever it was holding. */
  async reload(): Promise<void> {
    const rows = await this.o.db.select().from(logDrain);
    const next = new Map<string, Live>();
    for (const r of rows) {
      let dest: Destination;
      let secret: string | null;
      try {
        dest = drainDestinationInputSchema.parse(JSON.parse(decrypt(r.config, this.o.key)));
        secret = r.signingSecret ? decrypt(r.signingSecret, this.o.key) : null;
      } catch (e) {
        if (this.o.log) logError(this.o.log, e, "A log drain's settings could not be read, so it is skipped; the install key may have been replaced.", { drainId: r.id });
        continue;
      }
      const settings = {
        enabled: r.enabled, dest, secret,
        projectIds: r.projectIds.length === 0 ? null : new Set(r.projectIds), sources: new Set(r.sources), environments: new Set(r.environments),
        retryAt: 0, failures: 0, // a reload is a deliberate change: no waiting out an old backoff
      };
      const before = this.live.get(r.id);
      // A drain that is still there stays the same object: a send on its way clears `sending` on the object it started with, so a copy would be skipped as "sending" until a restart.
      next.set(r.id, before ? Object.assign(before, settings) : {
        id: r.id, organisationId: r.organisationId, ...settings, buffer: new Batcher(this.o.bufferCap),
        status: { lastSuccessAt: r.lastSuccessAt, lastAttemptAt: r.lastAttemptAt, lastError: r.lastError, sentLines: r.sentLines, droppedLines: r.droppedLines },
        sending: false, lastFlush: 0, dirty: false,
      });
    }
    this.live = next;
    this.wanted = new Set([...next.values()].filter((d) => d.enabled).flatMap((d) => [...d.sources]));
  }

  /** The status the API shows: memory is newer than the row. */
  statusOf(id: string): Status | null { return this.live.get(id)?.status ?? null; }

  // ---- intake: synchronous, never throws

  /** A line the log store wrote (build) or the runtime follower read. */
  ingestLog(deploymentId: string, r: Pick<LogRecord, "timestamp" | "stream" | "step" | "text">): void {
    try {
      const source = sourceOf(r);
      if (!this.wanted.has(source)) return;
      this.withContext(deploymentId, (c) => this.push(c, source, { timestamp: r.timestamp, stream: r.stream, message: r.text }));
    } catch (e) { warnLimited(this.o.log, "drain-intake", e, "A log line could not be handed to the log drains; it is dropped."); } // intake must never reach the caller
  }

  /** A finished request the access log shows. `deploymentId` is the deployment that served it. */
  ingestRequest(deploymentId: string | undefined, l: RequestLine): void {
    try {
      if (!deploymentId || !this.wanted.has("request")) return;
      this.withContext(deploymentId, (c) => this.push(c, "request", { timestamp: new Date(l.at).toISOString(), host: l.host, method: l.method, path: l.path, status: l.status, durationMs: Math.round(l.durationMs * 100) / 100, bytes: l.bytes }));
    } catch (e) { warnLimited(this.o.log, "drain-intake", e, "A request line could not be handed to the log drains; it is dropped."); }
  }

  private withContext(deploymentId: string, then: (c: LineContext) => void): void {
    const c = this.resolve(deploymentId);
    // A known deployment is handled at once; a new one after one query, in the order the lines came.
    if (c instanceof Promise) void c.then((x) => { if (x) then(x); }).catch((e: unknown) => warnLimited(this.o.log, "drain-intake", e, "A log line could not be handed to the log drains; it is dropped."));
    else if (c) then(c);
  }

  private push(c: LineContext, source: DrainLine["source"], rest: Partial<DrainLine>): void {
    const message = rest.message === undefined ? undefined : redact(rest.message, c.secrets).slice(0, DRAIN_DEFAULTS.messageMax);
    const line: DrainLine = { timestamp: rest.timestamp!, source, project: c.project, app: c.app, environment: c.environment, deploymentId: c.deploymentId as DrainLine["deploymentId"], ...rest, ...(message === undefined ? {} : { message }) };
    for (const d of this.live.values()) {
      if (!d.enabled || d.organisationId !== c.organisationId || !d.sources.has(source) || !d.environments.has(c.environment)) continue;
      if (d.projectIds && !d.projectIds.has(c.projectId)) continue;
      d.buffer.push(line);
    }
  }

  // ---- delivery

  private async options(d: Live): Promise<SendOptions> {
    return { allowPrivate: await allowsPrivateTargets(this.o.db, d.organisationId), ...(this.o.lookup ? { lookup: this.o.lookup } : {}), ...(this.o.ca ? { ca: this.o.ca } : {}), ...(this.o.timeoutMs ? { timeoutMs: this.o.timeoutMs } : {}) };
  }

  /** One pass of the timer: sends what is due, writes statuses that changed. Tests call it themselves. */
  async tick(): Promise<void> {
    const now = this.o.clock().getTime();
    const sends: Promise<void>[] = [];
    for (const d of this.live.values()) {
      this.countDropped(d);
      if (!d.enabled || d.sending || d.buffer.size === 0 || now < d.retryAt) continue;
      if (d.buffer.size < this.o.batchMax && now - d.lastFlush < this.o.flushMs) continue;
      sends.push(this.flush(d, now));
    }
    await Promise.all(sends);
    if (now - this.lastPersist >= this.o.persistMs) await this.persist(false, now);
  }

  private countDropped(d: Live): void {
    const n = d.buffer.takeDropped();
    if (n > 0) { d.status.droppedLines += n; d.dirty = true; }
  }

  private async flush(d: Live, now: number): Promise<void> {
    d.sending = true;
    d.lastFlush = now;
    const batch = d.buffer.take(this.o.batchMax);
    let result: Awaited<ReturnType<typeof sendBatch>>;
    try { result = await sendBatch(d.dest, batch, d.secret, await this.options(d)); } catch { result = { ok: false, error: "Could not reach the receiver.", retry: true }; }
    const at = this.o.clock();
    d.status.lastAttemptAt = at;
    if (result.ok) {
      d.status.lastSuccessAt = at; d.status.lastError = null; d.status.sentLines += batch.length; d.failures = 0; d.retryAt = 0;
    } else {
      d.status.lastError = result.error;
      if (result.retry) {
        d.failures++;
        d.retryAt = at.getTime() + Math.min(DRAIN_DEFAULTS.backoffMaxMs, this.o.backoffStartMs * 2 ** (d.failures - 1));
        d.buffer.putBack(batch);
      } else {
        d.status.droppedLines += batch.length; d.failures = 0; d.retryAt = 0;
      }
    }
    this.countDropped(d);
    d.dirty = true;
    d.sending = false;
  }

  /** Sends one sample line now, apart from the buffer. */
  async test(id: string): Promise<{ ok: boolean; error: string | null; note: string | null }> {
    const d = this.live.get(id);
    if (!d) return { ok: false, error: "The drain is not loaded yet. Try again in a moment.", note: null };
    const sample: DrainLine = {
      timestamp: this.o.clock().toISOString(), source: "runtime", project: "basecamp-test", app: "sample", environment: "production",
      deploymentId: "dep_00000000000000000000000000", stream: "stdout", message: "A test line from Nomad Basecamp. If you can read it, this drain works.",
    };
    const r = await sendBatch(d.dest, [sample], d.secret, await this.options(d));
    const note = unverifiedNoteFor(d.dest.kind);
    return r.ok ? { ok: true, error: null, note } : { ok: false, error: r.error, note };
  }

  private async persist(all: boolean, now = this.o.clock().getTime()): Promise<void> {
    this.lastPersist = now;
    for (const d of this.live.values()) {
      this.countDropped(d);
      if (!d.dirty && !all) continue;
      d.dirty = false;
      const s = d.status;
      try {
        await this.o.db.update(logDrain).set({ lastSuccessAt: s.lastSuccessAt, lastAttemptAt: s.lastAttemptAt, lastError: s.lastError, sentLines: s.sentLines, droppedLines: s.droppedLines }).where(eq(logDrain.id, d.id));
      } catch (e) {
        d.dirty = true;
        if (this.o.log) logError(this.o.log, e, "A log drain's delivery status could not be saved; it is tried again.", { drainId: d.id });
      }
    }
  }
}

