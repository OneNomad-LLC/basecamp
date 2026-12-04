import { createServer as createHttp, type IncomingHttpHeaders } from "node:http";
import net, { type AddressInfo } from "node:net";
import tls from "node:tls";
import { cert, key } from "./tls-fixture.ts";

// Local receivers for the notification tests: an HTTP server that records what a webhook sends and answers with the statuses it is given, and a small SMTP
// server that records the mail it accepts.

export interface Received { method: string; path: string; headers: IncomingHttpHeaders; body: string }

/** Answers each request with the next status of `answers` (the last one repeats). `json()` is the body of request `i`. */
export async function startReceiver(answers: number[] = [200]) {
  const requests: Received[] = [];
  const server = createHttp((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      requests.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers, body });
      res.statusCode = answers[Math.min(requests.length - 1, answers.length - 1)]!;
      res.end("ok");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/hooks/T000/B000/secrettokenvalue`, requests,
    json: (i = 0) => JSON.parse(requests[i]!.body) as Record<string, any>, // eslint-disable-line @typescript-eslint/no-explicit-any
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

export interface Mail { from: string; to: string[]; data: string; auth: string | null; secure: boolean }
export interface SmtpOptions { starttls?: boolean; implicitTls?: boolean; authMethods?: string[]; rejectRcpt?: string; requireAuth?: boolean }

/** A tiny SMTP server. `auth` is what the client signed in with (`user:password`). */
export async function startSmtp(opts: SmtpOptions = {}) {
  const mails: Mail[] = [];
  const methods = opts.authMethods ?? ["PLAIN", "LOGIN"];
  const onSocket = (first: net.Socket, secured: boolean) => {
    let socket = first;
    let secure = secured;
    let buffer = "";
    let data: string | null = null;
    let from = "";
    let to: string[] = [];
    let auth: string | null = null;
    let login: "user" | "pass" | null = null;
    let loginUser = "";
    const send = (line: string) => socket.write(`${line}\r\n`);
    const decode = (b: string) => Buffer.from(b, "base64").toString("utf8");
    const line = (l: string) => {
      if (data !== null) {
        if (l === ".") {
          mails.push({ from, to, data, auth, secure });
          data = null; to = [];
          return send("250 queued");
        }
        data += `${l.startsWith("..") ? l.slice(1) : l}\r\n`;
        return;
      }
      if (login === "user") { loginUser = decode(l); login = "pass"; return send("334 UGFzc3dvcmQ6"); }
      if (login === "pass") { auth = `${loginUser}:${decode(l)}`; login = null; return send("235 ok"); }
      const [cmd = "", ...rest] = l.split(" ");
      switch (cmd.toUpperCase()) {
        case "EHLO": {
          const lines = ["250-test.local", ...(opts.starttls && !secure ? ["250-STARTTLS"] : []), ...(methods.length ? [`250-AUTH ${methods.join(" ")}`] : []), "250 8BITMIME"];
          return lines.forEach(send);
        }
        case "STARTTLS": {
          send("220 go ahead");
          socket.removeListener("data", feed);
          const upgraded = new tls.TLSSocket(socket, { isServer: true, cert, key });
          socket = upgraded; secure = true; buffer = "";
          upgraded.on("data", feed);
          upgraded.on("error", () => undefined);
          return;
        }
        case "AUTH": {
          if (rest[0]?.toUpperCase() === "PLAIN") { const [, u, p] = decode(rest[1] ?? "").split("\0"); auth = `${u}:${p}`; return send("235 ok"); }
          if (rest[0]?.toUpperCase() === "LOGIN") { login = "user"; return send("334 VXNlcm5hbWU6"); }
          return send("504 unknown method");
        }
        case "MAIL": if (opts.requireAuth && !auth) return send("530 sign in first"); from = /<(.*)>/.exec(l)?.[1] ?? ""; return send("250 ok");
        case "RCPT": { const addr = /<(.*)>/.exec(l)?.[1] ?? ""; if (addr === opts.rejectRcpt) return send("550 no such user"); to.push(addr); return send("250 ok"); }
        case "DATA": data = ""; return send("354 go on");
        case "QUIT": send("221 bye"); return socket.end();
        default: return send("500 what");
      }
    };
    const feed = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      for (let i = buffer.indexOf("\r\n"); i !== -1; i = buffer.indexOf("\r\n")) { const l = buffer.slice(0, i); buffer = buffer.slice(i + 2); line(l); }
    };
    first.on("data", feed);
    first.on("error", () => undefined);
    send("220 test.local ESMTP");
  };
  const server = opts.implicitTls ? tls.createServer({ cert, key }, (s) => onSocket(s, true)) : net.createServer((s) => onSocket(s, false));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { port: (server.address() as AddressInfo).port, mails, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/** The text of a mail's body, decoded from base64. */
export const bodyOf = (m: Mail): string => Buffer.from(m.data.split("\r\n\r\n").slice(1).join("").replace(/\s+/g, ""), "base64").toString("utf8");
