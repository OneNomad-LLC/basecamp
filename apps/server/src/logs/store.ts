import { appendFile, mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { idPrefixes, isId } from "@onenomad/schema/ids";
import type { LogLine } from "@onenomad/schema/routes/logs";
import { MAX_LINE_CHARS } from "../docker/lines.ts";
import { type LogEntry as DockerLogEntry, streamLogs } from "../docker/logs.ts";

export type LogStep = "build" | "start_container" | "health_check" | "switch_traffic" | "runtime";

/** One stored line. `timestamp` is ISO 8601 UTC. `text` is the line without its newline. */
export interface LogRecord {
  timestamp: string;
  stream: "stdout" | "stderr" | "system";
  step: LogStep;
  text: string;
}

/** Where a deployment's log lives: `<dataDir>/logs/<deploymentId>.jsonl`, plus `<deploymentId>.closed` once finished. */
export interface LogTarget {
  dataDir: string;
  deploymentId: string;
}

/** What the caller supplies; the store stamps `timestamp` when it is left out. */
export interface AppendEntry {
  stream: LogRecord["stream"];
  step: LogStep;
  text: string;
  timestamp?: Date;
}

export interface AppendOptions {
  /** Known secret values to mask in `text` before it is stored. */
  secrets?: readonly string[];
  /** Bytes after which ordinary lines are dropped. Default 10 MB per deployment. */
  maxBytes?: number;
}

export const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
/** System lines still accepted after the cap, so a failure reason is never lost. */
export const FINAL_SYSTEM_LINES = 20;
export { MAX_LINE_CHARS };
/** Secrets shorter than this are not masked: masking "a" would shred every line. */
export const MIN_SECRET_LENGTH = 4;
export const MASK = "***";

/**
 * Mask every occurrence of each secret. Longest first, so a secret that contains another is masked whole.
 * A multi-line secret (a PEM key) is also masked line by line, because logs arrive one line at a time.
 */
export function redact(text: string, secrets: readonly string[]): string {
  const pieces = secrets.flatMap((s) => (s.includes("\n") ? [s, ...s.split(/\r?\n/)] : [s]));
  const usable = [...new Set(pieces)].filter((s) => s.length >= MIN_SECRET_LENGTH).sort((a, b) => b.length - a.length);
  return usable.reduce((t, s) => t.replaceAll(s, MASK), text);
}

/** The API's log line shape. The running app's output belongs to no step (null); a line stored before the step names lost their spaces gets the new name. */
export function toLogLine(r: LogRecord): LogLine {
  return { timestamp: r.timestamp, stream: r.stream, line: r.text, step: r.step === "runtime" ? null : r.step.replaceAll(" ", "_") };
}

// shortcut: one server process owns all log files, so per-file state and append ordering live in memory
// (one small entry per deployment per process lifetime); upgrade to a lock file or single writer if the server ever runs as several processes.
interface FileState {
  bytes: number;
  truncated: boolean;
  finalLeft: number;
  /** Serialises writes so lines land in call order. */
  chain: Promise<void>;
  /** Bumped after every write and on close; followers wait on it. */
  version: number;
  closed: boolean;
  waiters: Set<() => void>;
}
const states = new Map<string, FileState>();

/**
 * Who else hears of every line appended (the log drains, task 10.8). Called in call order, after the secrets are masked and before the size cap is judged:
 * a drain has its own cap. It must be synchronous and cheap, and an error in it is swallowed, so a drain can never lose or slow a line of the log.
 */
export type LogSink = (deploymentId: string, record: LogRecord) => void;
let sink: LogSink | null = null;
export const setLogSink = (next: LogSink | null): void => { sink = next; };

function paths(target: LogTarget): { dir: string; file: string; marker: string; removed: string } {
  if (!isId(target.deploymentId, idPrefixes.deployment)) {
    throw new ApiException(
      apiError("validation_failed", { reason: "bad_id", field: "deploymentId" }, { message: "That is not a deployment id.", hint: "Use an id that starts with dep_." }),
    );
  }
  const dir = join(target.dataDir, "logs");
  return { dir, file: join(dir, `${target.deploymentId}.jsonl`), marker: join(dir, `${target.deploymentId}.closed`), removed: join(dir, `${target.deploymentId}.removed`) };
}

const exists = (p: string) =>
  stat(p).then(
    () => true,
    () => false,
  );

function stateFor(target: LogTarget): { s: FileState; file: string; marker: string } {
  const { dir, file, marker } = paths(target);
  let s = states.get(file);
  if (!s) {
    const state: FileState = { bytes: 0, truncated: false, finalLeft: FINAL_SYSTEM_LINES, chain: Promise.resolve(), version: 0, closed: false, waiters: new Set() };
    // Created synchronously and loaded as the first link of the chain, so concurrent first calls keep their order.
    state.chain = (async () => {
      await mkdir(dir, { recursive: true });
      state.bytes = await stat(file).then(
        (x) => x.size,
        () => 0,
      );
      // A file left by an earlier process that is already over the default cap counts as truncated.
      state.truncated = state.bytes >= DEFAULT_MAX_BYTES;
      state.closed = await exists(marker);
    })();
    states.set(file, (s = state));
  }
  return { s, file, marker };
}

function wake(s: FileState): void {
  s.version++;
  for (const w of s.waiters) w();
  s.waiters.clear();
}

/**
 * Add a line to a deployment's log. Safe to call many times a second; lines land in call order.
 * The returned promise settles when the line is on disk (a dropped line settles at once).
 * When the file reaches the cap, ordinary lines are dropped, one "log truncated" system line is written,
 * and only FINAL_SYSTEM_LINES more system lines are accepted.
 */
export async function appendLog(target: LogTarget, entry: AppendEntry, options: AppendOptions = {}): Promise<void> {
  const { s, file } = stateFor(target);
  const cap = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const at = entry.timestamp ?? new Date();
  const recordOf = (e: AppendEntry): LogRecord => {
    const text = options.secrets?.length ? redact(e.text, options.secrets) : e.text;
    return { timestamp: (e.timestamp ?? at).toISOString(), stream: e.stream, step: e.step, text: text.slice(0, MAX_LINE_CHARS) };
  };
  const make = (e: AppendEntry): string => `${JSON.stringify(recordOf(e))}\n`;
  // The decision runs inside the chain, so lines are judged against the cap and written in call order.
  const write = s.chain.then(async () => {
    const lines: string[] = [];
    const record = recordOf(entry);
    const first = `${JSON.stringify(record)}\n`;
    if (sink) { try { sink(target.deploymentId, record); } catch { /* a drain never reaches the log */ } }
    if (!s.truncated && s.bytes + Buffer.byteLength(first) <= cap) {
      lines.push(first);
    } else {
      if (!s.truncated) {
        s.truncated = true;
        lines.push(make({ stream: "system", step: entry.step, text: `log truncated at ${+(cap / 1048576).toFixed(2)} MB; later output is not kept` }));
      }
      if (entry.stream === "system" && s.finalLeft > 0) {
        s.finalLeft--;
        lines.push(first);
      }
    }
    if (lines.length === 0) return;
    const data = lines.join("");
    s.bytes += Buffer.byteLength(data);
    await appendFile(file, data);
  });
  s.chain = write.then(
    () => wake(s),
    () => undefined,
  );
  await write;
}

function parse(text: string): LogRecord[] {
  const out: LogRecord[] = [];
  for (const l of text.split("\n")) {
    if (!l) continue;
    try {
      out.push(JSON.parse(l) as LogRecord);
    } catch {
      // a damaged line is skipped
    }
  }
  return out;
}

export interface ReadOptions {
  /** Keep only the last N lines (after the other filters). Default: all. */
  tail?: number;
  /** Only lines at or after this time (inclusive, so a client resuming from its last timestamp loses nothing). */
  since?: Date;
  step?: LogStep;
}

function select(records: LogRecord[], o: ReadOptions): LogRecord[] {
  const t = o.since?.getTime();
  const r = records.filter((x) => (t === undefined || Date.parse(x.timestamp) >= t) && (!o.step || x.step === o.step));
  return o.tail !== undefined ? r.slice(Math.max(0, r.length - o.tail)) : r;
}

/** Recent lines, newest last. A deployment with no log yields []. */
export async function readLogs(target: LogTarget, options: ReadOptions = {}): Promise<LogRecord[]> {
  const { file } = paths(target);
  await states.get(file)?.chain; // lines appended but not yet awaited are included
  const text = await readFile(file, "utf8").catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? "" : Promise.reject(e)));
  return select(parse(text), options);
}

const TAIL_WINDOW_BYTES = 256 * 1024;

/**
 * The last `n` lines, for failure diagnosis. Reads the end of the file, and more of it only when that did not hold
 * `n` lines of the wanted step: a log may be 10 MB and this runs on every failure.
 */
export async function lastLines(target: LogTarget, n: number, step?: LogStep): Promise<LogRecord[]> {
  const { file } = paths(target);
  await states.get(file)?.chain;
  const handle = await open(file, "r").catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? null : Promise.reject(e)));
  if (!handle) return [];
  try {
    const { size } = await handle.stat();
    for (let window = TAIL_WINDOW_BYTES; ; window *= 4) {
      const start = Math.max(0, size - window);
      const buffer = Buffer.alloc(size - start);
      await handle.read(buffer, 0, buffer.length, start);
      let text = buffer.toString("utf8");
      if (start > 0) text = text.slice(text.indexOf("\n") + 1); // the first line is cut off
      const found = select(parse(text), { tail: n, ...(step ? { step } : {}) });
      if (found.length >= n || start === 0) return found;
    }
  } finally {
    await handle.close();
  }
}

/** Mark the deployment's log finished: followers end after delivering what is there. */
export async function closeLog(target: LogTarget): Promise<void> {
  const { s, marker } = stateFor(target);
  await s.chain;
  await writeFile(marker, "");
  s.closed = true;
  wake(s);
}

/**
 * Deliver lines at or after `since`, then new lines as they are appended, until `signal` aborts
 * or the log is closed (a log closed earlier delivers its lines and ends). Resolves, never rejects on abort.
 * `onEntry` may be async; the next line waits for it.
 */
export async function followLogs(
  target: LogTarget,
  onEntry: (r: LogRecord) => void | Promise<void>,
  options: { since?: Date; signal?: AbortSignal } = {},
): Promise<void> {
  const { s, file } = stateFor(target);
  await s.chain; // loaded: the closed marker is known
  const { signal } = options;
  const filter: ReadOptions = options.since ? { since: options.since } : {};
  let offset = 0;
  let rest = "";
  for (;;) {
    if (signal?.aborted) return;
    // `closed` is read before the file, so every line written before the close is delivered before we return.
    const version = s.version;
    const closed = s.closed;
    const fh = await open(file, "r").catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? undefined : Promise.reject(e)));
    if (fh) {
      let complete = "";
      try {
        const size = (await fh.stat()).size;
        if (size > offset) {
          const buf = Buffer.alloc(size - offset);
          await fh.read(buf, 0, buf.length, offset);
          offset = size;
          rest += buf.toString("utf8");
          const cut = rest.lastIndexOf("\n") + 1;
          complete = rest.slice(0, cut);
          rest = rest.slice(cut);
        }
      } finally {
        await fh.close();
      }
      for (const r of select(parse(complete), filter)) {
        if (signal?.aborted) return;
        await onEntry(r);
      }
    }
    if (closed) return;
    if (s.version !== version) continue;
    await new Promise<void>((resolve) => {
      const done = () => {
        signal?.removeEventListener("abort", done);
        resolve();
      };
      s.waiters.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
  }
}

/** Remove a deployment's log (when the deployment is deleted). Followers end. */
export async function deleteLogs(target: LogTarget): Promise<void> {
  await removeLogFiles(target, false);
}

/**
 * Remove a log of a deployment that still exists (retention) and leave a note that it was removed on purpose, so the
 * log endpoints can say so instead of answering with an empty log.
 */
export async function expireLog(target: LogTarget): Promise<void> {
  await removeLogFiles(target, true);
}

/** True when `expireLog` removed this deployment's log. */
export async function logExpired(target: LogTarget): Promise<boolean> {
  return exists(paths(target).removed);
}

async function removeLogFiles(target: LogTarget, leaveNote: boolean): Promise<void> {
  const { file, marker, removed } = paths(target);
  const s = states.get(file);
  await s?.chain;
  states.delete(file);
  await Promise.all([rm(file, { force: true }), rm(marker, { force: true }), leaveNote ? writeFile(removed, "") : rm(removed, { force: true })]);
  if (s) {
    s.closed = true;
    wake(s);
  }
}

const fromDocker = (e: DockerLogEntry): LogRecord => ({ timestamp: e.time.toISOString(), stream: e.stream, step: "runtime", text: e.line });

/**
 * Recent lines from a running (or exited) container, read from Docker on demand, newest last.
 * Nothing is copied to disk; Docker's log rotation bounds the size.
 */
export async function readRuntimeLogs(containerIdOrName: string, options: { tail?: number; since?: Date } = {}): Promise<LogRecord[]> {
  const out: LogRecord[] = [];
  await streamLogs(containerIdOrName, (e) => out.push(fromDocker(e)), {
    ...(options.tail !== undefined ? { tail: options.tail } : {}),
    ...(options.since ? { since: options.since } : {}),
  });
  // stdout and stderr arrive as two streams, so restore time order (the sort is stable for equal times).
  return out.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

/** Optional recent lines (`tail`), then live output until the container exits or `signal` aborts. */
export function followRuntimeLogs(
  containerIdOrName: string,
  onEntry: (r: LogRecord) => void,
  options: { tail?: number; since?: Date; signal?: AbortSignal } = {},
): Promise<void> {
  return streamLogs(containerIdOrName, (e) => onEntry(fromDocker(e)), {
    follow: true,
    ...(options.tail !== undefined ? { tail: options.tail } : {}),
    ...(options.since ? { since: options.since } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
}
