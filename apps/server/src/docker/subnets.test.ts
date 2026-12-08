import { describe, expect, it } from "vitest";
import { allocateSubnet, checkPool, parseCidr } from "./subnets.ts";

describe("allocateSubnet", () => {
  const pool = "10.201.0.0/16";

  it("gives the same /24 for the same project every time", () => {
    const a = allocateSubnet(pool, [], "prj_abc");
    expect(a).toMatch(/^10\.201\.\d+\.0\/24$/);
    expect(allocateSubnet(pool, [], "prj_abc")).toBe(a);
  });

  it("skips a subnet any network already uses, even a wider or a partly overlapping one, and takes the next slot", () => {
    const first = allocateSubnet(pool, [], "prj_abc")!;
    const n = Number(first.split(".")[2]);
    expect(allocateSubnet(pool, [first], "prj_abc")).toBe(`10.201.${(n + 1) % 256}.0/24`);
    expect(allocateSubnet(pool, [`10.201.${n}.128/25`], "prj_abc")).not.toBe(first);
    expect(allocateSubnet(pool, ["10.201.0.0/16"], "prj_abc")).toBeUndefined();
    expect(allocateSubnet(pool, ["10.0.0.0/8"], "prj_abc")).toBeUndefined();
  });

  it("wraps around the pool and hands out every slot exactly once before it runs out", () => {
    const taken: string[] = [];
    for (let i = 0; i < 256; i++) taken.push(allocateSubnet(pool, taken, `prj_${i}`)!);
    expect(new Set(taken).size).toBe(256);
    expect(allocateSubnet(pool, taken, "prj_one_more")).toBeUndefined();
  });

  it("ignores networks outside the pool and IPv6 ones", () => {
    const a = allocateSubnet(pool, [], "prj_x");
    expect(allocateSubnet(pool, ["172.17.0.0/16", "fd00::/64", "192.168.0.0/20"], "prj_x")).toBe(a);
  });

  it("uses a smaller pool in /24 steps", () => {
    const got = new Set(Array.from({ length: 40 }, (_, i) => allocateSubnet("192.0.2.0/23", [], `p${i}`)));
    expect([...got].sort()).toEqual(["192.0.2.0/24", "192.0.3.0/24"]);
  });
});

describe("pool settings", () => {
  it("accepts a range that holds at least one /24 and refuses the rest", () => {
    expect(checkPool(" 10.201.0.0/16 ")).toBe("10.201.0.0/16");
    expect(() => checkPool("10.201.0.0/25")).toThrow(/too small/);
    expect(() => checkPool("10.201.0/16")).toThrow(/IPv4/);
    expect(() => checkPool("300.1.1.1/16")).toThrow(/IPv4/);
    expect(parseCidr("10.201.5.7/16")).toMatchObject({ prefix: 16 });
  });
});
