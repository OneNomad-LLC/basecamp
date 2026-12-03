import type { FastifyReply, FastifyRequest } from "fastify";
import type { z } from "zod";

/** `Events` is the route contract's `stream.events`: a wrong event name or payload does not typecheck. */
export interface SseStream<Events extends Record<string, z.ZodType> = Record<string, z.ZodType>> {
  /** Aborts when the client disconnects or the server shuts down. Stop work when it fires. */
  signal: AbortSignal;
  /** Sends `event: <event>` and `data: <JSON>`. Returns false once the stream is closed. */
  send<K extends keyof Events & string>(event: K, data: z.input<Events[K]>): boolean;
  /** Ends the response. Safe to call more than once. */
  close(): void;
}

// Server-sent events on the raw response. A comment line goes out every `heartbeatMs` so proxies do not
// close an idle stream. The comment starts with ":" which every SSE client ignores.
export function openSse<Events extends Record<string, z.ZodType> = Record<string, z.ZodType>>(request: FastifyRequest, reply: FastifyReply, heartbeatMs: number): SseStream<Events> {
  const abort = new AbortController();
  reply.hijack();
  const raw = reply.raw;
  raw.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no", // nginx-style proxies: do not buffer
    "x-request-id": request.id,
  });
  raw.write(": connected\n\n");
  raw.flushHeaders();
  const timer = setInterval(() => { if (!raw.writableEnded) raw.write(": ping\n\n"); }, heartbeatMs);
  const stop = () => { clearInterval(timer); abort.abort(); };
  raw.on("close", stop);
  return {
    signal: abort.signal,
    send(event, data) {
      if (abort.signal.aborted || raw.writableEnded) return false;
      raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      return true;
    },
    close() {
      stop();
      if (!raw.writableEnded) raw.end();
    },
  };
}
