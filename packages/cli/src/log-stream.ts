import { brand } from "@onenomad/schema/brand";
import type { LogLine } from "@onenomad/schema/routes/logs";
import type { routes } from "@onenomad/schema/routes/registry";
import type { StreamEvent } from "@onenomad/schema/routes/define";
import { isNomadNetworkError, isNomadStreamClosedError } from "@onenomad/sdk/errors";
import { parseDurationMs } from "./duration.ts";
import { accessLost, isTransient, operationFailed, usageError } from "./errors.ts";
import { sleep } from "./sleep.ts";
import type { Context } from "./main.ts";
import type { StreamWriter } from "./output.ts";

// The one place log lines are printed and followed. Every line goes through `ctx.out.stream()`: in --json mode one
// `{"event":"log","data":{timestamp,stream,line}}` per line and a last `{"event":"end",...}`; in text mode
// `<time> <build|runtime|system> <line>`, or just the line with raw. Not in `commands/`: the loader would run it as a command.

const nd = brand.cliCommand;

/** Where the lines come from: a deployment's build and deploy log, or the running app. System lines are the platform's own. */
export type LogSource = "build" | "runtime";

export type LogEvent = StreamEvent<typeof routes.deploymentsLogsStream>;

// Escape sequences (CSI, OSC and the like) and the other C0/C1 control characters, but not \n and \t.
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const TERMINAL_CONTROLS = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b\[[0-?]*[ -/]*[@-~]?|\u001b[\s\S]?|[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/** App output is untrusted: without this an app could rewrite the terminal, set its title or hide earlier lines. */
export const stripTerminalControls = (text: string): string => text.replace(TERMINAL_CONTROLS, "");

/** The text for one line. `stderr` lines are tagged so a person can tell them apart; JSON carries the raw `stream`. */
export function formatLogLine(line: LogLine, source: LogSource, raw: boolean): string {
  if (raw) return stripTerminalControls(line.line);
  const tag = line.stream === "system" ? "system" : line.stream === "stderr" ? `${source}:err` : source;
  return `${line.timestamp} ${tag.padEnd(11)} ${stripTerminalControls(line.line)}`;
}

export function printLog(stream: StreamWriter, line: LogLine, source: LogSource, raw: boolean): void {
  stream.event("log", line, formatLogLine(line, source, raw));
}

/** `--since`: a duration back from now ("90s", "10m", "2h", "1d") or a timestamp. Returns the timestamp the API wants. */
export function parseSince(raw: string, now: Date): string {
  const text = raw.trim();
  const back = parseDurationMs(text, "smhd");
  if (back !== null) return new Date(now.getTime() - back).toISOString();
  // A time with no zone (2026-01-01T12:00:00) would be read as local time: say UTC instead, as a date alone already is.
  const zoned = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text) ? `${text}Z` : text;
  const t = Date.parse(zoned);
  if (/^\d{4}-\d{2}-\d{2}/.test(text) && Number.isFinite(t)) return new Date(t).toISOString();
  throw usageError(`--since must be a duration like 10m, 2h or 1d, or a timestamp like 2026-01-01T12:00:00Z, not "${raw}".`, `For example \`${nd} logs --since 10m\`.`);
}

/** `--tail`: a whole number from 1 to 1000. */
export function parseTail(raw: string): number {
  const n = Number(raw);
  if (!raw.trim() || !Number.isInteger(n) || n < 1 || n > 1000) {
    throw usageError(`--tail must be a whole number from 1 to 1000, not "${raw}".`, "Use --follow to read a deployment's whole log from the start.");
  }
  return n;
}

/** How many times in a row a dropped stream is reopened before the command gives up, and the pause (times the attempt). */
export const MAX_RECONNECTS = 5;
const RECONNECT_PAUSE_MS = 250;

const keyOf = (l: LogLine) => `${l.stream}\u0000${l.line}`;

/**
 * Drops the lines a reopened stream sends again. The server's `since` is inclusive, so a reconnect replays every line at
 * the newest timestamp; two equal lines can share a millisecond, so how many of each were shown is counted. Shared by
 * `logs --follow` and `deploy`: the one implementation of the dedupe.
 */
export function createLogDedupe(printed: readonly LogLine[] = []) {
  let newest = "";
  let shown = new Map<string, number>();
  let replayed = new Map<string, number>();
  const self = {
    /** The newest timestamp shown, to pass as `since` when reopening; undefined before any line. */
    get newest(): string | undefined { return newest || undefined; },
    /** Call as each connection opens: its replay starts from the top. */
    reopened(): void { replayed = new Map(); },
    /** True for a line that was already shown (a replay); otherwise it is counted as shown and false is returned. */
    isRepeat(l: LogLine): boolean {
      if (l.timestamp > newest) { newest = l.timestamp; shown = new Map(); replayed = new Map(); }
      if (l.timestamp !== newest) return false;
      const n = (replayed.get(keyOf(l)) ?? 0) + 1;
      replayed.set(keyOf(l), n);
      if (n <= (shown.get(keyOf(l)) ?? 0)) return true;
      shown.set(keyOf(l), n);
      return false;
    },
  };
  for (const l of printed) self.isRepeat(l);
  return self;
}

export interface FollowOptions {
  source: LogSource;
  raw: boolean;
  /** Where to start (an ISO timestamp), or undefined for what the server sends by default. */
  since: string | undefined;
  /** Lines the caller has already printed, newest last: a follow that starts after a `--tail` fetch drops their repeat. */
  printed?: readonly LogLine[];
  /** The stream writer, when the caller already made one (after printing a `--tail` first). */
  writer?: StreamWriter;
}

/**
 * Follow a log until its `end` event or Ctrl-C. A stream that drops (the connection closes or breaks without `end`)
 * is opened again with `since` set to the last timestamp seen, up to MAX_RECONNECTS times in a row; the server
 * repeats lines at `since` (it is inclusive), so those already printed are dropped. Returns how the log ended.
 * The writer is made only when there is something to print, so a refusal (409 when nothing runs) is a plain error.
 */
export async function followLog(
  ctx: Context,
  open: (since: string | undefined, signal: AbortSignal) => AsyncIterable<LogEvent>,
  options: FollowOptions,
): Promise<string> {
  let writer: StreamWriter | undefined = options.writer;
  const out = () => (writer ??= ctx.out.stream());
  const dedupe = createLogDedupe(options.printed);

  let reconnects = 0;
  let connectedOnce = false;
  for (;;) {
    dedupe.reopened();
    try {
      for await (const ev of open(dedupe.newest ?? options.since, ctx.signal)) {
        connectedOnce = true;
        if (ev.event === "end") {
          out().end(ev.data.reason, ev.data.reason === "finished" || options.raw ? undefined : `The log ended: ${ev.data.reason}.`);
          return ev.data.reason;
        }
        if (ev.event !== "log") continue; // step and status changes: this command prints lines
        const l = ev.data;
        if (dedupe.isRepeat(l)) continue;
        reconnects = 0;
        printLog(out(), l, options.source, options.raw);
      }
      connectedOnce = true;
    } catch (e) {
      if (ctx.signal.aborted) break;
      if (isNomadStreamClosedError(e) && e.reason === "access_revoked") throw accessLost("this log"); // reopening would only be refused
      // The server's own refusals and answers this CLI cannot read are not drops. Neither is a server that was never reached.
      if (!isTransient(e)) throw e;
      if (isNomadNetworkError(e) && !connectedOnce && !isNomadStreamClosedError(e)) throw e; // a stream that opened and then closed was reached
      connectedOnce = true;
    }
    if (ctx.signal.aborted) break;
    reconnects++;
    if (reconnects > MAX_RECONNECTS) {
      throw operationFailed(
        `The log stream dropped ${MAX_RECONNECTS} times in a row without ending, so following stopped.`,
        `Check the server and your connection, then run the same command again${dedupe.newest ? ` (add --since ${dedupe.newest} to continue from the last line shown)` : ""}.`,
        { lastTimestamp: dedupe.newest ?? null },
      );
    }
    ctx.out.info(`The log stream dropped. Reconnecting (${reconnects} of ${MAX_RECONNECTS}) from ${dedupe.newest ?? "the start"}.`);
    await sleep(RECONNECT_PAUSE_MS * reconnects, ctx.signal);
    if (ctx.signal.aborted) break;
  }
  // Ctrl-C: close the JSON stream, then let the shell turn the abort into its interrupt exit code.
  out().end("cancelled");
  ctx.signal.throwIfAborted();
  throw new Error("interrupted");
}
