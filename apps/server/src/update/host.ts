import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ServerUpdate } from "@onenomad/schema/entities/update";

// The server cannot replace its own container: an updater on the host does it. The two meet in `<data dir>/update/`, which both see.
// Every file is `key=value` lines, a value running to the end of its line:
//   updater   written by the installer (`format=1`): this host can update from the dashboard
//   request   written here: `id`, `version`, `requested_at`. The updater takes it away (as `request.taken`, while its run lasts)
//   status    written by the updater: `id`, `version`, `state` (running, succeeded, failed), `started_at`, then `finished_at`, `exit_code`, `code`, `message`
//   log       the installer's output of the last run
//   finish    written here: the version the server asked a finishing run for (see finish.ts)

export const NOT_PICKED_UP_AFTER_MS = 10 * 60_000;
const LOG_LINES = 100;
const LOG_BYTES = 64 * 1024;
const LINE_CHARS = 2000;

export type UpdateRun = ServerUpdate["update"];

const folder = (dataDir: string): string => join(dataDir, "update");
const read = (file: string): string | null => { try { return readFileSync(file, "utf8"); } catch { return null; } };

export function parseLines(text: string): Record<string, string> {
  return Object.fromEntries(text.split(/\r?\n/).flatMap((line) => {
    const at = line.indexOf("=");
    return at > 0 ? [[line.slice(0, at), line.slice(at + 1)]] : [];
  }));
}

const file = (dataDir: string, name: string): Record<string, string> | null => {
  const text = read(join(folder(dataDir), name));
  return text === null ? null : parseLines(text);
};
/** The updater writes times without milliseconds; the API's have them. Null for anything that is not a time. */
const time = (value: string | undefined): string | null => {
  const d = value ? new Date(value) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toISOString() : null;
};

/** The end of the log: at most the last 64 KB, cut to 100 lines. */
function logTail(dataDir: string): string[] {
  let fd: number | undefined;
  try {
    fd = openSync(join(folder(dataDir), "log"), "r");
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, LOG_BYTES));
    readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    const lines = buffer.toString("utf8").split(/\r?\n/);
    if (size > buffer.length) lines.shift(); // the first line is cut somewhere in its middle
    if (lines.at(-1) === "") lines.pop();
    return lines.slice(-LOG_LINES).map((l) => l.slice(0, LINE_CHARS));
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Whether this host has an updater, and how the update last asked for is going. */
export function readHost(dataDir: string, now: Date): { canUpdate: boolean; run: UpdateRun } {
  const canUpdate = file(dataDir, "updater")?.["format"] === "1";
  // The updater renames the request to `request.taken` for as long as its run lasts, a moment before it writes the status.
  const request = file(dataDir, "request") ?? file(dataDir, "request.taken");
  const status = file(dataDir, "status");
  const none: UpdateRun = { state: "none", version: null, requestedAt: null, startedAt: null, finishedAt: null, exitCode: null, code: null, message: null, notPickedUp: false, log: [] };
  if (request?.["id"] && status?.["id"] !== request["id"]) {
    const requestedAt = time(request["requested_at"]);
    const notPickedUp = requestedAt !== null && now.getTime() - new Date(requestedAt).getTime() > NOT_PICKED_UP_AFTER_MS;
    return { canUpdate, run: { ...none, state: "requested", version: request["version"] ?? null, requestedAt, notPickedUp, message: notPickedUp ? "The updater on the server has not picked this up in 10 minutes. Check that the updater is running on the server." : null } };
  }
  if (!status) return { canUpdate, run: none };
  const exit = Number(status["exit_code"]);
  return {
    canUpdate,
    run: {
      state: status["state"] || "running", version: status["version"] ?? null, requestedAt: request ? time(request["requested_at"]) : null,
      startedAt: time(status["started_at"]), finishedAt: time(status["finished_at"]), exitCode: status["exit_code"] && Number.isInteger(exit) ? exit : null,
      code: status["code"] || null, message: status["message"] || null, notPickedUp: false, log: logTail(dataDir),
    },
  };
}

/** The version the server last asked the updater to finish the host for (`finish`): once per version, so a run that does not fix the level is never repeated. */
export const finishAsked = (dataDir: string): string | null => read(join(folder(dataDir), "finish"))?.trim() || null;

/** Asks the updater for `version`: the three lines, written beside the file and renamed over it so the updater never reads half of them. */
export function writeRequest(dataDir: string, version: string, now: Date): string {
  const id = randomUUID();
  mkdirSync(folder(dataDir), { recursive: true });
  const temp = join(folder(dataDir), `request.${id}.tmp`);
  writeFileSync(temp, `id=${id}\nversion=${version}\nrequested_at=${now.toISOString()}\n`);
  renameSync(temp, join(folder(dataDir), "request"));
  return id;
}

/** The updater's rerun of the running version, remembered first so that a crash between the two writes cannot make it a loop. */
export function writeFinishRequest(dataDir: string, version: string, now: Date): string {
  mkdirSync(folder(dataDir), { recursive: true });
  writeFileSync(join(folder(dataDir), "finish"), `${version}
`);
  return writeRequest(dataDir, version, now);
}
