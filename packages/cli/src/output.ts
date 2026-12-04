import type { DryRunPlan } from "@onenomad/schema/routes/define";

// The only place the CLI prints. Rules every command inherits by using it:
//   human mode: plain aligned text on stdout; colour only on a terminal with NO_COLOR unset.
//   --json:     exactly ONE JSON document on stdout for the whole command, nothing else. Progress, hints and
//               warnings go to stderr. A command that streams (logs, a deploy following its build) switches to
//               JSON lines: one object per line, the last one saying how it ended.

export interface Writer {
  write(chunk: string): unknown;
  isTTY?: boolean | undefined;
}

export interface Io {
  stdout: Writer;
  stderr: Writer;
  stdin: NodeJS.ReadableStream & { isTTY?: boolean | undefined };
  env: Record<string, string | undefined>;
  now(): Date;
}

/** What the shell tells the output about the global flags. Read on every call, because flags are parsed after start-up. */
export interface OutputSettings {
  json: boolean;
  quiet: boolean;
  /** The --no-color flag. */
  noColor: boolean;
  debug: boolean;
}

/** The error as printed. In --json mode it is `{ "error": <this> }`. Missing values are null so the shape never changes. */
export interface ErrorReport {
  code: string;
  message: string;
  hint: string;
  status: number | null;
  detail: Record<string, unknown> | null;
  requestId: string | null;
}

export interface Column<T> {
  /** Key in the row, used for the human table and (as is) in JSON. */
  key: keyof T & string;
  header: string;
  /** Human mode only. JSON always carries the raw value. */
  format?: (value: T[keyof T & string], row: T) => string;
}

export interface Style {
  bold(s: string): string;
  dim(s: string): string;
  red(s: string): string;
  green(s: string): string;
  yellow(s: string): string;
}

export interface StreamWriter {
  /**
   * One event. JSON lines: `{"event": name, "data": data}`. Human mode: `human` (a line of text) if given.
   * Pass the log line itself as `human` for logs.
   */
  event(name: string, data: unknown, human?: string): void;
  /**
   * The final line, once: `{"event":"end","data":{"reason":..., "ok":...}}`. `ok` is true only for "finished".
   * If a stream ends with "failed" or "cancelled" the exit code is the operation-failed code unless you throw.
   * If the command throws instead, the shell writes the final line itself with the error in it.
   */
  end(reason: string, human?: string): void;
}

export interface Output {
  readonly json: boolean;
  readonly style: Style;
  /** One result. JSON: `data` as the document. Human: `human` if given, else the top-level fields aligned as `key: value`. */
  result(data: unknown, human?: string): void;
  /** A list. JSON: an array of the rows. Human: an aligned table, or `empty` when there are no rows. */
  list<T extends Record<string, unknown>>(rows: readonly T[], columns: readonly Column<T>[], options?: { empty?: string }): void;
  /** A dry-run plan, as the SDK returns it with `dryRun: true`. JSON: the plan itself (it carries `dryRun: true`). */
  plan(plan: DryRunPlan): void;
  /** Start streaming. Switches the command to JSON-lines mode when --json is set. */
  stream(): StreamWriter;
  /** Progress or a hint for a person. stderr, hidden by --quiet. Never in --json stdout. */
  info(message: string): void;
  /** Something unusual that did not stop the command. stderr, shown even with --quiet. */
  warn(message: string): void;
  /** stderr, only when the debug environment variable is set. Secrets are redacted. */
  debug(message: string): void;
  /** Used by the shell. Prints an error in the right place and shape for the mode. */
  error(report: ErrorReport): void;
  /** Used by the shell. How a stream ended, if one was used. */
  streamOutcome(): string | undefined;
  /** Replace every known secret in `text` with `[redacted]`. */
  redact(text: string): string;
  /** Add values a command handled (an environment variable's value) to what `redact` replaces from now on. Values under 6 characters are ignored: replacing "1" would garble every message. */
  hide(...values: readonly string[]): void;
}

const ansi = (open: number, close: number) => (s: string) => `\u001b[${open}m${s}\u001b[${close}m`;
const colorStyle: Style = { bold: ansi(1, 22), dim: ansi(2, 22), red: ansi(31, 39), green: ansi(32, 39), yellow: ansi(33, 39) };
const plainStyle: Style = { bold: (s) => s, dim: (s) => s, red: (s) => s, green: (s) => s, yellow: (s) => s };

const colorOn = (w: Writer, env: Io["env"], noColorFlag: boolean) =>
  Boolean(w.isTTY) && !noColorFlag && !env["NO_COLOR"] && env["TERM"] !== "dumb";

const cell = (v: unknown): string => {
  if (v === null || v === undefined) return "-";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return JSON.stringify(v);
};
const oneLine = (s: string) => s.replace(/\s*\r?\n\s*/g, " ");

/** Aligned columns, two spaces apart, no borders, no trailing spaces. */
export function renderTable(headers: readonly string[], rows: readonly (readonly string[])[], style: Style = plainStyle): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (cells: readonly string[], paint: (s: string) => string) =>
    paint(cells.map((c, i) => c.padEnd(widths[i] ?? 0)).join("  ").trimEnd());
  return [line(headers, style.dim), ...rows.map((r) => line(r.map(oneLine), (s) => s))].join("\n");
}

/** `key: value` lines with the values lined up. */
export function renderFields(data: Record<string, unknown>): string {
  const keys = Object.keys(data);
  const width = Math.max(0, ...keys.map((k) => k.length));
  return keys.map((k) => `${`${k}:`.padEnd(width + 1)} ${oneLine(cell(data[k]))}`).join("\n");
}

export function createOutput(io: Io, getSettings: () => OutputSettings, secrets: () => readonly string[] = () => []): Output {
  const envColor = (w: Writer) => colorOn(w, io.env, getSettings().noColor);
  const outStyle = (): Style => (!getSettings().json && envColor(io.stdout) ? colorStyle : plainStyle);
  const errStyle = (): Style => (envColor(io.stderr) ? colorStyle : plainStyle);

  let documents = 0;
  let streaming = false;
  let ended: string | undefined;

  const hidden = new Set<string>();
  const redact = (text: string): string => {
    let out = text;
    // Also the JSON-escaped form: an error detail is redacted after it was turned into JSON, where a line break reads `\n`.
    for (const s of [...secrets(), ...hidden]) if (s) for (const form of new Set([s, JSON.stringify(s).slice(1, -1)])) out = out.split(form).join("[redacted]");
    return out;
  };
  const stdout = (text: string) => void io.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
  const stderr = (text: string) => void io.stderr.write(text.endsWith("\n") ? text : `${text}\n`);

  const document = (value: unknown) => {
    if (streaming || documents > 0) {
      throw new Error("A command may print only one result in --json mode. Build one object and print it once, or use out.stream().");
    }
    documents++;
    stdout(JSON.stringify(value, null, 2));
  };
  const line = (value: unknown) => stdout(JSON.stringify(value));

  const output: Output = {
    get json() {
      return getSettings().json;
    },
    get style() {
      return outStyle();
    },
    result(data, human) {
      if (getSettings().json) return document(data);
      if (human !== undefined) return stdout(human);
      if (data && typeof data === "object" && !Array.isArray(data)) return stdout(renderFields(data as Record<string, unknown>));
      stdout(typeof data === "string" ? data : JSON.stringify(data, null, 2));
    },
    list(rows, columns, options) {
      if (getSettings().json) return document(rows);
      if (rows.length === 0) return stdout(options?.empty ?? "Nothing to show.");
      const table = rows.map((row) => columns.map((c) => (c.format ? c.format(row[c.key], row) : cell(row[c.key]))));
      stdout(renderTable(columns.map((c) => c.header), table, outStyle()));
    },
    plan(plan) {
      if (getSettings().json) return document(plan);
      const s = outStyle();
      const lines = [s.bold("Dry run: nothing was changed."), plan.summary];
      if (plan.wouldDo.length) {
        lines.push("", "Would do:");
        for (const a of plan.wouldDo) lines.push(`  ${a.action}  ${a.target}`);
      }
      if (plan.warnings.length) {
        lines.push("", s.yellow("Warnings:"));
        for (const w of plan.warnings) lines.push(`  ${w}`);
      }
      stdout(lines.join("\n"));
    },
    stream() {
      if (documents > 0) throw new Error("This command already printed a result, so it cannot also stream.");
      streaming = true;
      return {
        event(name, data, human) {
          if (ended) throw new Error("The stream has ended; send no more events.");
          if (getSettings().json) line({ event: name, data });
          else if (human !== undefined) stdout(human);
        },
        end(reason, human) {
          if (ended) return;
          ended = reason;
          if (getSettings().json) line({ event: "end", data: { reason, ok: reason === "finished" } });
          else if (human !== undefined) stdout(human);
        },
      };
    },
    info(message) {
      if (!getSettings().quiet) stderr(redact(message));
    },
    warn(message) {
      stderr(`${errStyle().yellow("warning:")} ${redact(message)}`);
    },
    debug(message) {
      if (getSettings().debug) stderr(`[debug] ${redact(message)}`);
    },
    error(report) {
      const clean: ErrorReport = {
        ...report,
        message: redact(report.message),
        hint: redact(report.hint),
        detail: report.detail ? (JSON.parse(redact(JSON.stringify(report.detail))) as Record<string, unknown>) : null,
      };
      if (getSettings().json) {
        if (streaming && !ended) {
          ended = "failed";
          return line({ event: "end", data: { reason: "failed", ok: false, error: clean } });
        }
        // One document only: if the command already printed its result or its stream ended, the error goes to stderr.
        if (documents > 0 || streaming) return stderr(JSON.stringify({ error: clean }));
        documents++;
        return stdout(JSON.stringify({ error: clean }, null, 2));
      }
      const s = errStyle();
      const lines = [`${s.red("error:")} ${clean.message} (${clean.code})`, `next:  ${clean.hint}`];
      if (clean.requestId) lines.push(`request id: ${clean.requestId}`);
      stderr(lines.join("\n"));
    },
    streamOutcome: () => ended,
    redact,
    hide(...values) {
      for (const v of values) if (v.length >= 6) hidden.add(v);
    },
  };
  return output;
}
