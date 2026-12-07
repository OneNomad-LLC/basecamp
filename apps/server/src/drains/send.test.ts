import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import tls from "node:tls";
import { sendBatch } from "./send.ts";

// A syslog connection that closes before the TLS handshake finished read nothing: it is not a delivery. The socket is ours here, so the order of events is.
vi.mock("node:tls", () => {
  const connect = vi.fn();
  return { default: { connect }, connect };
});

const line = { timestamp: "2026-12-04T10:00:00.000Z", source: "runtime", project: "p", app: "a", environment: "production", deploymentId: "dpl_1", message: "hello" } as never;
const dest = { kind: "syslog", host: "127.0.0.1", port: 6514 } as never;
const opts = { allowPrivate: true, timeoutMs: 500 };

function socketThat(script: (s: EventEmitter & { end: (d: unknown, cb: () => void) => void; destroy: () => void; setTimeout: () => void; resume: () => void }) => void) {
  const s = Object.assign(new EventEmitter(), { end: (_d: unknown, cb: () => void) => { setImmediate(cb); }, destroy: () => undefined, setTimeout: () => undefined, resume: () => undefined });
  vi.mocked(tls.connect).mockImplementationOnce((() => { setImmediate(() => script(s)); return s; }) as never);
}

describe("syslog delivery", () => {
  it("is not delivered when the connection closes before the handshake finished: it fails, to be tried again", async () => {
    socketThat((s) => s.emit("close"));
    expect(await sendBatch(dest, [line], null, opts)).toMatchObject({ ok: false, retry: true });
  });

  it("is delivered when the server closes after the handshake and the frames were written", async () => {
    socketThat((s) => { s.emit("secureConnect"); setImmediate(() => s.emit("close")); });
    expect(await sendBatch(dest, [line], null, opts)).toEqual({ ok: true });
  });

  it("fails on an error before the handshake, as before", async () => {
    socketThat((s) => { s.emit("error", Object.assign(new Error("x"), { code: "ECONNRESET" })); s.emit("close"); });
    expect(await sendBatch(dest, [line], null, opts)).toMatchObject({ ok: false, retry: true, error: expect.stringContaining("ECONNRESET") });
  });
});
