import { PassThrough } from "node:stream";
import { docker } from "./client.ts";
import { mapDockerError } from "./errors.ts";

export interface LogEntry {
  stream: "stdout" | "stderr";
  /** Docker's timestamp for the line. */
  time: Date;
  line: string;
}

export interface StreamLogsOptions {
  /** Keep the stream open for new output until the container exits or `signal` aborts. Default false. */
  follow?: boolean;
  /** Only lines at or after this time. */
  since?: Date;
  /** Only the last N lines. Default: all. */
  tail?: number;
  signal?: AbortSignal;
}

function lineSplitter(stream: LogEntry["stream"], onEntry: (e: LogEntry) => void) {
  let rest = "";
  const emit = (text: string) => {
    // Docker prefixes every line with an RFC 3339 timestamp when timestamps are requested.
    const sp = text.indexOf(" ");
    const time = sp > 0 ? new Date(text.slice(0, sp)) : new Date(NaN);
    if (Number.isNaN(time.getTime())) onEntry({ stream, time: new Date(), line: text });
    else onEntry({ stream, time, line: text.slice(sp + 1) });
  };
  return {
    write(chunk: Buffer) {
      rest += chunk.toString("utf8");
      const parts = rest.split("\n");
      rest = parts.pop() ?? "";
      for (const p of parts) emit(p.replace(/\r$/, ""));
    },
    flush() {
      if (rest) emit(rest);
      rest = "";
    },
  };
}

/**
 * Stream a container's logs line by line to `onEntry`. Resolves when the stream ends
 * (container exited, no follow, or aborted). Works for containers started without a TTY, which is all of ours.
 * A container that no longer exists rejects with container_not_found.
 */
export async function streamLogs(idOrName: string, onEntry: (e: LogEntry) => void, options: StreamLogsOptions = {}): Promise<void> {
  const d = docker();
  try {
    const raw = (await d.getContainer(idOrName).logs({
      follow: options.follow ?? false,
      stdout: true,
      stderr: true,
      timestamps: true,
      ...(options.since ? { since: Math.floor(options.since.getTime() / 1000) } : {}),
      ...(options.tail !== undefined ? { tail: options.tail } : {}),
      // dockerode types logs() as either a Buffer or a stream depending on `follow`; both are handled below.
    } as { follow: true })) as unknown as NodeJS.ReadableStream | Buffer;

    const out = lineSplitter("stdout", onEntry);
    const err = lineSplitter("stderr", onEntry);
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    stdout.on("data", (c: Buffer) => out.write(c));
    stderr.on("data", (c: Buffer) => err.write(c));

    const source = Buffer.isBuffer(raw) ? new PassThrough() : raw;
    d.modem.demuxStream(source, stdout, stderr);
    await new Promise<void>((resolve, reject) => {
      const done = () => {
        signal?.removeEventListener("abort", onAbort);
        out.flush();
        err.flush();
        resolve();
      };
      const onAbort = () => (source as unknown as PassThrough).destroy();
      const signal = options.signal;
      if (signal?.aborted) return onAbort(), done();
      signal?.addEventListener("abort", onAbort, { once: true });
      source.on("end", done);
      source.on("close", done);
      source.on("error", (e: Error) => (signal?.aborted ? done() : reject(e)));
      if (Buffer.isBuffer(raw)) (source as PassThrough).end(raw);
    });
  } catch (e) {
    throw mapDockerError(e, `logs of container "${idOrName}"`);
  }
}
