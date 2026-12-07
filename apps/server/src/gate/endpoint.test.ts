import cookie from "@fastify/cookie";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GATE_HEADERS, GATE_PATH } from "../proxy/caddy.ts";
import type { Gate } from "./gate.ts";
import { registerGateEndpoint } from "./endpoint.ts";
import { deriveGateSecret, isOpenProbe, openProbe, PROBE_HEADER } from "./index.ts";
import { normalisePath } from "./path.ts";
import type { GateInput, GateResult } from "./types.ts";

const key = Buffer.alloc(32, 3);
const secret = deriveGateSecret(key);
const seen: GateInput[] = [];
const decide = vi.fn(async (i: Omit<GateInput, "country">): Promise<GateResult> => { seen.push(i as GateInput); return { pass: false, status: 403, body: "no" }; });
const gate = { decide } as unknown as Gate;
let server: FastifyInstance | undefined;

async function ask(headers: Record<string, string>) {
  server = Fastify();
  await server.register(cookie);
  registerGateEndpoint(server, { key, gate });
  const base = { [GATE_HEADERS.secret]: secret, [GATE_HEADERS.clientIp]: "203.0.113.7", [GATE_HEADERS.host]: "a.test", [GATE_HEADERS.uri]: "/", [GATE_HEADERS.method]: "GET", [GATE_HEADERS.scheme]: "http" };
  return server.inject({ method: "GET", url: GATE_PATH, headers: { ...base, ...headers } });
}
afterEach(async () => { await server?.close(); server = undefined; decide.mockClear(); seen.length = 0; });

describe("the open probe", () => {
  it("passes with its token, and is gated with a wrong or an empty one", async () => {
    const p = openProbe("a.test");
    expect((await ask({ [PROBE_HEADER]: p.token })).statusCode).toBe(204);
    expect(decide).not.toHaveBeenCalled();
    await server!.close();
    expect((await ask({ [PROBE_HEADER]: `${p.token}x` })).statusCode).toBe(403);
    await server!.close();
    expect((await ask({ [PROBE_HEADER]: "" })).statusCode).toBe(403);
    await server!.close();
    expect((await ask({})).statusCode).toBe(403);
    expect(decide).toHaveBeenCalledTimes(3);
    p.close();
  });

  it("no longer passes after it is closed", async () => {
    const p = openProbe("closed.test");
    expect(isOpenProbe("closed.test", p.token)).toBe(true);
    p.close();
    expect(isOpenProbe("closed.test", p.token)).toBe(false);
    expect((await ask({ [GATE_HEADERS.host]: "closed.test", [PROBE_HEADER]: p.token })).statusCode).toBe(403);
  });

  it("is good for its own host only", async () => {
    const p = openProbe("host-a.test");
    expect(isOpenProbe("host-b.test", p.token)).toBe(false);
    expect(isOpenProbe("HOST-A.test", p.token)).toBe(true);
    expect((await ask({ [GATE_HEADERS.host]: "host-b.test", [PROBE_HEADER]: p.token })).statusCode).toBe(403);
    p.close();
  });

  it("a later probe for the same host replaces the earlier token, and the earlier one's close does not close the later", () => {
    const a = openProbe("twice.test");
    const b = openProbe("twice.test");
    expect(isOpenProbe("twice.test", a.token)).toBe(false);
    a.close();
    expect(isOpenProbe("twice.test", b.token)).toBe(true);
    b.close();
  });

  it("is only looked at after the gate secret: the token without Caddy's secret is a 404, not a pass", async () => {
    const p = openProbe("a.test");
    expect((await ask({ [GATE_HEADERS.secret]: "wrong", [PROBE_HEADER]: p.token })).statusCode).toBe(404);
    await server!.close();
    expect((await ask({ [GATE_HEADERS.secret]: "", [PROBE_HEADER]: p.token })).statusCode).toBe(404);
    p.close();
  });
});

describe("the path the rules see", () => {
  const cases: [string, string][] = [
    ["/admin", "/admin"],
    ["/%61dmin", "/admin"], // %61 is "a"
    ["/%2e%2e/admin", "/admin"], // ".." at the root stays at the root
    ["/x/%2E%2e/admin", "/admin"],
    ["//admin", "/admin"],
    ["/a//b///c", "/a/b/c"],
    ["/./admin", "/admin"],
    ["/x/../admin", "/admin"],
    ["/x/./y/../../admin", "/admin"],
    ["/admin%2fusers", "/admin/users"], // an encoded slash is a slash
    ["/admin/", "/admin/"], // a trailing slash stays
    ["/admin/.", "/admin/"],
    ["/admin/x/..", "/admin/"],
    ["/Admin", "/Admin"], // case is kept
    ["/%zz/admin", "/%zz/admin"], // malformed encoding is left as it was written
    ["/100%/admin", "/100%/admin"],
    ["/%", "/%"],
    ["/%e0%a4%a/x", "/\ufffd%a/x"], // the valid pairs decode (here to nothing readable), the broken one is kept
    ["/%ff", "/�"], // not UTF-8
    ["/caf%C3%A9", "/café"],
    ["/%252e%252e/admin", "/%2e%2e/admin"], // one round of decoding only
    ["", "/"],
    ["/", "/"],
  ];
  it.each(cases)("%s is seen as %s", (raw, seenAs) => { expect(normalisePath(raw)).toBe(seenAs); });

  it("is what the gate decides on, while the url stays as the visitor sent it", async () => {
    await ask({ [GATE_HEADERS.uri]: "//%61dmin/./x/../users?q=%61&r=/../" });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ path: "/admin/users", url: "//%61dmin/./x/../users?q=%61&r=/../" });
  });

  it("answers a malformed encoding with the gate's answer, not an error", async () => {
    const res = await ask({ [GATE_HEADERS.uri]: "/%E0%A4%A/%zz?x=%" });
    expect(res.statusCode).toBe(403);
    expect(seen[0]!.path).toBe("/\ufffd%A/%zz");
  });
});
