import { afterEach, describe, expect, it } from "vitest";
import { isBlockedAddress, neverAllowed, postJson, resolveTarget } from "../src/notify/target.ts";
import { startReceiver } from "./receivers.ts";

// Where a webhook may go (task 7.3): the address classifier, how a URL's host is resolved and checked, and that the send connects to the address that was checked.

describe("isBlockedAddress", () => {
  it.each([
    "0.0.0.0", "10.0.0.1", "10.255.255.255", "127.0.0.1", "127.8.9.10", "169.254.169.254", "172.16.0.1", "172.17.0.2", "172.31.255.255", "192.168.1.1",
    "100.64.0.1", "100.127.255.255", "224.0.0.1", "255.255.255.255",
    "::", "::1", "fc00::1", "fd12:3456::1", "fe80::1", "fe80::abcd:1%eth0", "fec0::1", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.1.2.3", "::ffff:a9fe:a9fe", "::ffff:c0a8:101", "::127.0.0.1", "64:ff9b::7f00:1", "0:0:0:0:0:ffff:192.168.0.1",
    "not an address", "",
  ])("blocks %s", (ip) => expect(isBlockedAddress(ip)).toBe(true));

  it.each([
    "8.8.8.8", "93.184.216.34", "172.15.255.255", "172.32.0.1", "100.63.255.255", "100.128.0.1", "169.253.0.1", "192.167.1.1", "223.255.255.255",
    "2606:4700:4700::1111", "2001:db8::1", "::ffff:8.8.8.8", "::ffff:808:808", "64:ff9b::808:808", "fbff::1", "fe7f::1",
  ])("allows %s", (ip) => expect(isBlockedAddress(ip)).toBe(false));

  it("sees through the other ways to write 127.0.0.1, which the URL parser turns into dotted form first", async () => {
    for (const url of ["http://2130706433/", "http://0x7f.0.0.1/", "http://0177.0.0.1/", "http://127.1/", "http://[::1]/", "http://[::ffff:7f00:1]/", "http://[::ffff:127.0.0.1]/", "http://0/"]) {
      expect(await resolveTarget(url, false), url).toEqual({ ok: false, refused: "private" });
    }
  });
});

describe("resolveTarget", () => {
  const answers = (...addresses: string[]) => async () => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));

  it("refuses a name when ANY address it resolves to is blocked, and connects to a public one otherwise", async () => {
    expect(await resolveTarget("https://hooks.example.test/x", false, answers("93.184.216.34", "10.0.0.5"))).toEqual({ ok: false, refused: "private" });
    expect(await resolveTarget("https://hooks.example.test/x", false, answers("93.184.216.34"))).toEqual({ ok: true, address: "93.184.216.34", family: 4 });
    expect(await resolveTarget("https://hooks.example.test/x", false, answers("2606:4700:4700::1111"))).toEqual({ ok: true, address: "2606:4700:4700::1111", family: 6 });
  });

  it("allows private addresses when the owner said so, and says a name that does not resolve is not resolved", async () => {
    expect(await resolveTarget("http://192.168.1.20:8080/hook", true)).toEqual({ ok: true, address: "192.168.1.20", family: 4 });
    expect(await resolveTarget("https://hooks.example.test/x", true, answers("10.0.0.5"))).toMatchObject({ ok: true });
    // ...but never the cloud metadata address (link-local) or the admin network.
    for (const ip of ["169.254.169.254", "fe80::1", "10.255.77.2", "::ffff:10.255.77.2", "::ffff:a9fe:a9fe", "0.0.0.0", "::"]) expect(neverAllowed(ip), ip).toBe(true);
    for (const ip of ["127.0.0.1", "::1", "10.255.78.2", "192.168.1.20", "10.0.0.5", "2606:4700:4700::1111"]) expect(neverAllowed(ip), ip).toBe(false);
    expect(await resolveTarget("http://169.254.169.254/x", true)).toEqual({ ok: false, refused: "private" });
    expect(await resolveTarget("http://10.255.77.2/x", true)).toEqual({ ok: false, refused: "private" });
    const none = async () => { throw new Error("ENOTFOUND"); };
    expect(await resolveTarget("https://nope.example.test/x", false, none)).toEqual({ ok: false, refused: "unresolved" });
  });
});

describe("postJson", () => {
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

  it("connects to the address that was checked, whatever the name would resolve to now, and keeps the URL's host in the Host header", async () => {
    const r = await startReceiver([204]);
    closers.push(r.close);
    const port = new URL(r.url).port;
    // The name does not exist in DNS: only the pinned address can have been used.
    const status = await postJson(`http://hook.example.test:${port}/a/b?x=1`, '{"a":1}', { address: "127.0.0.1", family: 4 }, 5000);
    expect(status).toBe(204);
    expect(r.requests[0]).toMatchObject({ method: "POST", path: "/a/b?x=1", body: '{"a":1}' });
    expect(r.requests[0]!.headers.host).toBe(`hook.example.test:${port}`);
  });

  it("does not follow a redirect", async () => {
    const r = await startReceiver([302]);
    closers.push(r.close);
    expect(await postJson(r.url, "{}", { address: "127.0.0.1", family: 4 }, 5000)).toBe(302);
    expect(r.requests).toHaveLength(1);
  });
});

describe("neverAllowed on an install with another admin network", () => {
  it("blocks the /29 around Caddy's admin address, not the default range", () => {
    const before = process.env.CAMP_CADDY_ADMIN_URL;
    process.env.CAMP_CADDY_ADMIN_URL = "http://172.29.5.10:2019";
    try {
      for (const ip of ["172.29.5.8", "172.29.5.10", "172.29.5.15"]) expect(neverAllowed(ip), ip).toBe(true);
      for (const ip of ["172.29.5.7", "172.29.5.16", "10.255.77.2"]) expect(neverAllowed(ip), ip).toBe(false);
    } finally {
      if (before === undefined) delete process.env.CAMP_CADDY_ADMIN_URL; else process.env.CAMP_CADDY_ADMIN_URL = before;
    }
  });
});
