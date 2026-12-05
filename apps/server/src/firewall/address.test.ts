import { describe, expect, it } from "vitest";
import { visitorKey } from "./address.ts";
import { createRateCounter } from "./rate.ts";

describe("who a visitor is", () => {
  it("is an IPv4 address as it is, and an IPv4-mapped one as the IPv4 address", () => {
    expect(visitorKey("203.0.113.7")).toBe("203.0.113.7");
    expect(visitorKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
  });

  it("is the /64 of an IPv6 address, however it is written", () => {
    const net = "2001:0db8:0001:0002::/64";
    expect(visitorKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe(net);
    expect(visitorKey("2001:DB8:1:2::1")).toBe(net);
    expect(visitorKey("2001:db8:1:2:0:0:0:1")).toBe(net);
    expect(visitorKey("2001:db8:1:2::")).toBe(net);
    expect(visitorKey("fe80::1%eth0")).toBe("fe80:0000:0000:0000::/64");
    expect(visitorKey("::1")).toBe("0000:0000:0000:0000::/64");
    expect(visitorKey("2001:db8:1:3::1")).not.toBe(net);
    expect(visitorKey("2001:db8::1:2:3:4")).toBe("2001:0db8:0000:0000::/64"); // the compressed zeros are in the first four groups
  });

  it("leaves what is not an address as written", () => {
    expect(visitorKey("not-an-ip")).toBe("not-an-ip");
  });
});

describe("the rate counter and IPv6", () => {
  const limit = { requests: 2, windowSeconds: 10 };
  it("counts every address of a /64 together, and another /64 on its own", () => {
    const c = createRateCounter();
    expect(c.hit("r", "2001:db8:1:2::1", limit, 0).allowed).toBe(true);
    expect(c.hit("r", "2001:db8:1:2:ffff::9", limit, 1).allowed).toBe(true);
    expect(c.hit("r", "2001:db8:1:2:1234:5678:9abc:def0", limit, 2).allowed).toBe(false);
    expect(c.hit("r", "2001:db8:1:3::1", limit, 2).allowed).toBe(true);
    expect(c.size()).toBe(2);
  });
});
