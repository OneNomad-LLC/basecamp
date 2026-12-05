import { isIP } from "node:net";

/**
 * Who a visitor is, for counting and for the challenge pass: an IPv4 address is itself; an IPv6 address is its /64 (the network a single subscriber or host is given: a client can
 * pick any address inside it, so counting whole addresses would give it 2^64 windows). An IPv4-mapped IPv6 address is the IPv4 address. Anything that is not an address is as written.
 */
export function visitorKey(ip: string): string {
  const a = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1] ?? ip;
  if (isIP(a) !== 6) return a;
  let text = a.split("%")[0]!.toLowerCase();
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text); // an IPv4 tail (::1.2.3.4) is the last two groups
  if (v4) text = text.slice(0, v4.index) + `${((+v4[1]! << 8) | +v4[2]!).toString(16)}:${((+v4[3]! << 8) | +v4[4]!).toString(16)}`;
  const [left = "", right] = text.split("::");
  const l = left ? left.split(":") : [];
  const r = right ? right.split(":") : [];
  const groups = right === undefined ? l : [...l, ...Array<string>(Math.max(0, 8 - l.length - r.length)).fill("0"), ...r];
  return `${groups.slice(0, 4).map((g) => g.padStart(4, "0")).join(":")}::/64`;
}
