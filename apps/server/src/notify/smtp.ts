import { randomBytes } from "node:crypto";
import net from "node:net";
import { hostname } from "node:os";
import tls, { type ConnectionOptions } from "node:tls";

// A small SMTP client (RFC 5321): connect, hello, STARTTLS when asked, AUTH PLAIN or LOGIN, one message to one or more recipients. Written here so
// the server needs no mail library. It sends plain-text mail, one message per connection, and is meant for a relay or a mail provider, not for
// delivering mail directly to the world. The certificate of a `tls` or `starttls` connection is checked like a browser would (no exceptions).

export interface SmtpConfig {
  host: string;
  port: number;
  /** `tls`: encrypted from the first byte (port 465). `starttls`: upgraded after hello (port 587). `none`: plain text. */
  tls: "none" | "starttls" | "tls";
  username?: string | null;
  password?: string | null;
  from: string;
}

export interface Mail {
  to: string[];
  subject: string;
  text: string;
  /** Marked high priority, for the mail programs that show it (Outlook, Apple Mail, Thunderbird; Gmail ignores it). */
  urgent?: boolean;
}

export interface SmtpOptions {
  /** The whole exchange may take this long. Default 20 s. */
  timeoutMs?: number;
  /** The name we say hello with. Default the machine's name. */
  clientName?: string;
  /** Merged into the TLS connection (tests give the certificate they trust and the name it is for). */
  tlsOptions?: ConnectionOptions;
}

interface Reply { code: number; lines: string[] }

/** Reads replies off a socket: a reply ends at the first line of the form `250 text` (a `250-text` line continues it). */
function reader(socket: net.Socket) {
  let buffer = "";
  let current: string[] = [];
  const ready: Reply[] = [];
  let waiter: { resolve(r: Reply): void; reject(e: Error): void } | null = null;
  let failure: Error | null = null;
  const settle = () => {
    if (waiter && ready.length) { const w = waiter; waiter = null; w.resolve(ready.shift()!); }
    else if (waiter && failure) { const w = waiter; waiter = null; w.reject(failure); }
  };
  socket.on("data", (chunk) => {
    buffer += chunk.toString("latin1");
    for (let i = buffer.indexOf("\r\n"); i !== -1; i = buffer.indexOf("\r\n")) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 2);
      current.push(line);
      if (/^\d{3}( |$)/.test(line)) { ready.push({ code: Number(line.slice(0, 3)), lines: current }); current = []; }
    }
    settle();
  });
  const fail = (e: Error) => { failure ??= e; settle(); };
  socket.on("error", fail);
  socket.on("close", () => fail(new Error("The server closed the connection.")));
  return () => new Promise<Reply>((resolve, reject) => { waiter = { resolve, reject }; settle(); });
}

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const oneLine = (s: string) => s.replace(/[\r\n]+/g, " ").trim();
const encodeHeader = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? oneLine(s) : `=?UTF-8?B?${b64(oneLine(s))}?=`);

/** The message as it goes after DATA: headers, a blank line, a base64 body; lines that start with a dot are doubled by the caller's escape. */
function render(cfg: SmtpConfig, mail: Mail, now: Date): string {
  const domain = cfg.from.split("@")[1] ?? "localhost";
  const body = (b64(mail.text).match(/.{1,76}/g) ?? []).join("\r\n");
  return [
    `From: ${oneLine(cfg.from)}`, `To: ${mail.to.map(oneLine).join(", ")}`, `Subject: ${encodeHeader(mail.subject)}`, `Date: ${now.toUTCString()}`,
    ...(mail.urgent ? ["X-Priority: 1 (Highest)", "Importance: high", "Priority: urgent"] : []),
    `Message-ID: <${randomBytes(12).toString("hex")}@${domain}>`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: base64", "", body,
  ].join("\r\n");
}

/** Sends one message. Rejects with a short reason (the server's reply, or what failed) that never contains the password. */
export async function sendMail(cfg: SmtpConfig, mail: Mail, opts: SmtpOptions = {}, now: Date = new Date()): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 20_000;
  let socket: net.Socket = cfg.tls === "tls"
    ? tls.connect({ host: cfg.host, port: cfg.port, servername: net.isIP(cfg.host) ? undefined : cfg.host, ...opts.tlsOptions })
    : net.connect({ host: cfg.host, port: cfg.port });
  // Set before the connection is made: a port the host's network drops (many hosts block 25, 465 and 587) otherwise hangs for the system's two minutes.
  let connected = false;
  const seconds = Math.round(timeoutMs / 1000);
  const timer = setTimeout(() => socket.destroy(new Error(connected
    ? `The mail server did not answer within ${seconds} seconds.`
    : `The mail server could not be reached within ${seconds} seconds. If this server's network blocks port ${cfg.port} (many hosts block 25, 465 and 587), use another port the mail provider offers, such as 2465 or 2587.`)), timeoutMs);
  try {
    const connecting = socket;
    await new Promise<void>((resolve, reject) => {
      connecting.once(cfg.tls === "tls" ? "secureConnect" : "connect", () => resolve());
      connecting.once("error", reject);
    });
    connected = true;
    let read = reader(socket);
    const say = async (line: string, ok: number[]): Promise<Reply> => {
      socket.write(`${line}\r\n`);
      const r = await read();
      if (!ok.includes(r.code)) throw new Error(`The mail server answered ${r.lines[0]!.slice(0, 160)}`);
      return r;
    };
    const greeting = await read();
    if (greeting.code !== 220) throw new Error(`The mail server answered ${greeting.lines[0]!.slice(0, 160)}`);
    const name = opts.clientName ?? (hostname() || "basecamp.local");
    let hello = await say(`EHLO ${name}`, [250]);
    if (cfg.tls === "starttls") {
      if (!hello.lines.some((l) => /^250[ -]STARTTLS$/i.test(l))) throw new Error("The mail server does not offer STARTTLS.");
      await say("STARTTLS", [220]);
      socket = await new Promise<net.Socket>((resolve, reject) => {
        const s = tls.connect({ socket, servername: net.isIP(cfg.host) ? undefined : cfg.host, ...opts.tlsOptions }, () => resolve(s));
        s.once("error", reject);
      });
      read = reader(socket);
      hello = await say(`EHLO ${name}`, [250]);
    }
    if (cfg.username && cfg.password) {
      const methods = hello.lines.find((l) => /^250[ -]AUTH /i.test(l))?.slice(9).toUpperCase().split(" ") ?? [];
      if (methods.includes("PLAIN") || methods.length === 0) await say(`AUTH PLAIN ${b64(`\0${cfg.username}\0${cfg.password}`)}`, [235]);
      else if (methods.includes("LOGIN")) { await say("AUTH LOGIN", [334]); await say(b64(cfg.username), [334]); await say(b64(cfg.password), [235]); }
      else throw new Error("The mail server offers no sign-in method this client knows (PLAIN, LOGIN).");
    }
    await say(`MAIL FROM:<${oneLine(cfg.from)}>`, [250]);
    for (const to of mail.to) await say(`RCPT TO:<${oneLine(to)}>`, [250, 251]);
    await say("DATA", [354]);
    await say(`${render(cfg, mail, now).replace(/^\./gm, "..")}\r\n.`, [250]);
    socket.write("QUIT\r\n");
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
}
