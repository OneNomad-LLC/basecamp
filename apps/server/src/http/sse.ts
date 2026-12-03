import type { FastifyReply, FastifyRequest } from "fastify";

export interface SseStream {
  /** Aborts when the client disconnects or the server shuts down. Stop work when it fires. */
  signal: AbortSignal;
  /** Sends `event: <event>` and `data: <JSON>`. Returns false once the stream is closed. */
  send(event: string, data: unknown): boolean;
  /** Ends the response. Safe to call more than once. */
  close(): void;
}

// Server-sent events on the raw response. A comment line goes out every `heartbeatMs` so proxies do not
// close an idle stream. The comment starts with ":" which every SSE client ignores.
export function openSse(request: FastifyRequest, reply: FastifyReply, heartbeatMs: number): SseStream {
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
