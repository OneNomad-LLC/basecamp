import { createServer as createHttps } from "node:https";
import type { IncomingHttpHeaders } from "node:http";
import net, { type AddressInfo } from "node:net";
import tls from "node:tls";
import { cert, key, TLS_NAME } from "./tls-fixture.ts";

// Local receivers for the log drain tests: an HTTPS server and a TLS syslog server, both with the test certificate (a name that resolves to 127.0.0.1 through
// the `lookup` the tests give the sender). `answers` is the status each request gets, the last one repeating; `hang` accepts a request and never answers.

export const DRAIN_HOST = TLS_NAME;
export const lookupLocal = async () => [{ address: "127.0.0.1", family: 4 }];

export interface Hit { path: string; headers: IncomingHttpHeaders; body: string }

export async function startHttpsReceiver(answers: number[] = [200], opts: { hang?: boolean; bind?: string } = {}) {
  const hits: Hit[] = [];
  const server = createHttps({ cert, key }, (req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      hits.push({ path: req.url ?? "", headers: req.headers, body });
      if (opts.hang) return;
      res.statusCode = answers[Math.min(hits.length - 1, answers.length - 1)]!;
      res.end("ok");
    });
  });
  await new Promise<void>((r) => server.listen(0, opts.bind ?? "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `https://${DRAIN_HOST}:${port}/ingest/secrettokenvalue`, host: DRAIN_HOST, port, hits,
    /** Every NDJSON line received so far, parsed. */
    lines: () => hits.flatMap((h) => h.body.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>)),
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

/** A syslog server over TLS: reads octet-counted messages (`<length> <message>`) and keeps the messages. */
export async function startSyslogTls(bind = "127.0.0.1") {
  const messages: string[] = [];
  const server = tls.createServer({ cert, key }, (socket) => {
    let buf = Buffer.alloc(0);
    socket.on("data", (c) => {
      buf = Buffer.concat([buf, c]);
      for (;;) {
        const sp = buf.indexOf(0x20);
        if (sp < 0) break;
        const len = Number(buf.subarray(0, sp).toString());
        if (buf.length < sp + 1 + len) break;
        messages.push(buf.subarray(sp + 1, sp + 1 + len).toString("utf8"));
        buf = buf.subarray(sp + 1 + len);
      }
    });
    socket.on("end", () => socket.end());
    socket.on("error", () => undefined);
  });
  await new Promise<void>((r) => server.listen(0, bind, r));
  const port = (server.address() as AddressInfo).port;
  return { host: DRAIN_HOST, port, messages, close: () => new Promise<void>((r) => { server.close(() => r()); server.unref(); }) };
}

/** A port nothing listens on. */
export async function deadPort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}
