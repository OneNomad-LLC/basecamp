import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { sendMail, type SmtpConfig } from "../src/notify/smtp.ts";
import { bodyOf, startSmtp } from "./receivers.ts";
import { cert, TLS_NAME } from "./tls-fixture.ts";

// The in-repo SMTP client against a local SMTP server (task 7.3): plain, AUTH PLAIN and LOGIN, STARTTLS and TLS from the first byte, a refused recipient,
// text that needs encoding, and a server that does not answer.
const closers: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });
const server = async (...a: Parameters<typeof startSmtp>) => { const s = await startSmtp(...a); closers.push(s.close); return s; };
const cfg = (port: number, over: Partial<SmtpConfig> = {}): SmtpConfig => ({ host: "127.0.0.1", port, tls: "none", from: "basecamp@example.test", ...over });
const mail = { to: ["a@example.test", "b@example.test"], subject: "[Basecamp] Deploy failed: Web", text: "The deploy failed.\n.a line that starts with a dot\n" };
const trust = { tlsOptions: { ca: cert, servername: TLS_NAME } };

describe("the SMTP client", () => {
  it("sends one message to every recipient, with the body intact", async () => {
    const s = await server();
    await sendMail(cfg(s.port), mail);
    expect(s.mails).toHaveLength(1);
    expect(s.mails[0]).toMatchObject({ from: "basecamp@example.test", to: ["a@example.test", "b@example.test"], auth: null, secure: false });
    expect(s.mails[0]!.data).toContain("Subject: [Basecamp] Deploy failed: Web");
    expect(s.mails[0]!.data).toContain("To: a@example.test, b@example.test");
    expect(bodyOf(s.mails[0]!)).toBe(mail.text);
  });

  it("signs in with AUTH PLAIN, or with LOGIN when that is all the server offers", async () => {
    const plain = await server({ requireAuth: true });
    await sendMail(cfg(plain.port, { username: "mailer", password: "pw-1" }), mail);
    expect(plain.mails[0]!.auth).toBe("mailer:pw-1");
    const login = await server({ requireAuth: true, authMethods: ["LOGIN"] });
    await sendMail(cfg(login.port, { username: "mailer", password: "pw-2" }), mail);
    expect(login.mails[0]!.auth).toBe("mailer:pw-2");
  });

  it("upgrades with STARTTLS before it signs in, and says so when the server does not offer it", async () => {
    const s = await server({ starttls: true, requireAuth: true });
    await sendMail(cfg(s.port, { tls: "starttls", username: "mailer", password: "pw-3" }), mail, trust);
    expect(s.mails[0]).toMatchObject({ secure: true, auth: "mailer:pw-3" });
    const plain = await server();
    await expect(sendMail(cfg(plain.port, { tls: "starttls" }), mail, trust)).rejects.toThrow("does not offer STARTTLS");
  });

  it("is encrypted from the first byte in tls mode, and refuses a certificate it does not trust", async () => {
    const s = await server({ implicitTls: true });
    await sendMail(cfg(s.port, { tls: "tls" }), mail, trust);
    expect(s.mails[0]!.secure).toBe(true);
    await expect(sendMail(cfg(s.port, { tls: "tls" }), mail)).rejects.toThrow();
    expect(s.mails).toHaveLength(1);
  });

  it("reports the server's refusal of a recipient without the password", async () => {
    const s = await server({ rejectRcpt: "b@example.test" });
    const e = await sendMail(cfg(s.port, { username: "mailer", password: "pw-secret" }), mail).catch((x: Error) => x);
    expect(e).toBeInstanceOf(Error);
    expect((e as Error).message).toContain("550 no such user");
    expect((e as Error).message).not.toContain("pw-secret");
    expect(s.mails).toHaveLength(0);
  });

  it("encodes a subject with non-ASCII text and keeps a header from being injected", async () => {
    const s = await server();
    await sendMail(cfg(s.port), { to: ["a@example.test"], subject: "Déploiement échoué\r\nBcc: x@example.test", text: "ça" });
    const data = s.mails[0]!.data;
    expect(data).toMatch(/Subject: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=/);
    expect(data).not.toContain("\r\nBcc:");
    expect(bodyOf(s.mails[0]!)).toBe("ça");
  });

  it("gives up on a server that never answers", async () => {
    const sockets: net.Socket[] = [];
    const silent = net.createServer((s) => { sockets.push(s); });
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
    closers.push(() => new Promise<void>((r) => { silent.close(() => r()); sockets.forEach((s) => s.destroy()); }));
    const port = (silent.address() as net.AddressInfo).port;
    await expect(sendMail(cfg(port), mail, { timeoutMs: 300 })).rejects.toThrow("did not answer");
    // The limit covers the connection too: this server accepts and never finishes the TLS handshake, as a dropped port never finishes connecting.
    await expect(sendMail(cfg(port, { tls: "tls" }), mail, { timeoutMs: 300 })).rejects.toThrow("could not be reached");
  });

  it("marks an urgent message high priority, and no other", async () => {
    const s = await server();
    await sendMail(cfg(s.port), { ...mail, urgent: true });
    await sendMail(cfg(s.port), mail);
    for (const header of ["X-Priority: 1 (Highest)", "Importance: high", "Priority: urgent"]) {
      expect(s.mails[0]!.data).toContain(`\r\n${header}\r\n`);
      expect(s.mails[1]!.data).not.toContain(header);
    }
    expect(bodyOf(s.mails[0]!)).toBe(mail.text);
  });
});
