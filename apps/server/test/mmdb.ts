// A tiny MaxMind DB writer for tests (task 10.1): an IPv4 tree of 24-bit records whose leaves are `{ country: { iso_code } }`, the shape of DB-IP Lite's
// country file. Enough to test the lookup without shipping the real 8 MB file.

const str = (s: string): Buffer => { const b = Buffer.from(s, "utf8"); return Buffer.concat([Buffer.from([(2 << 5) | b.length]), b]); }; // type 2, sizes under 29
const map = (entries: [string, Buffer][]): Buffer => Buffer.concat([Buffer.from([(7 << 5) | entries.length]), ...entries.flatMap(([k, v]) => [str(k), v])]);
const uint = (type: number, n: number): Buffer => { // types 5 (16 bit) and 6 (32 bit): the value in as few bytes as it needs
  const bytes = n === 0 ? [] : n < 256 ? [n] : n < 65536 ? [n >> 8, n & 255] : n < 2 ** 24 ? [n >> 16, (n >> 8) & 255, n & 255] : [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255];
  return Buffer.from([(type << 5) | bytes.length, ...bytes]);
};

/** `ranges`: IPv4 CIDRs (prefix length 1 to 32) with the country each belongs to. */
export function countryDb(ranges: Record<string, string>): Buffer {
  type Node = { l?: Node | number; r?: Node | number }; // a number is a leaf: an index into `countries`
  const countries = [...new Set(Object.values(ranges))];
  const root: Node = {};
  for (const [cidr, iso] of Object.entries(ranges)) {
    const [addr, bits] = cidr.split("/") as [string, string];
    const n = addr.split(".").reduce((a, o) => a * 256 + Number(o), 0);
    let node = root;
    for (let i = 0; i < Number(bits); i++) {
      const bit = Math.floor(n / 2 ** (31 - i)) % 2 ? "r" : "l";
      if (i === Number(bits) - 1) node[bit] = countries.indexOf(iso);
      else node = (node[bit] ??= {}) as Node;
    }
  }
  const nodes: Node[] = [];
  const number = (n: Node) => { nodes.push(n); for (const c of [n.l, n.r]) if (typeof c === "object") number(c); };
  number(root);
  const count = nodes.length;
  const offsets = countries.map((_, i) => countries.slice(0, i).reduce((a, c) => a + dataOf(c).length, 0));
  function dataOf(iso: string) { return map([["country", map([["iso_code", str(iso)]])]]); }
  const record = (c: Node | number | undefined): Buffer => {
    const v = c === undefined ? count : typeof c === "number" ? count + 16 + offsets[c]! : nodes.indexOf(c);
    return Buffer.from([(v >> 16) & 255, (v >> 8) & 255, v & 255]);
  };
  const tree = Buffer.concat(nodes.flatMap((n) => [record(n.l), record(n.r)]));
  const data = Buffer.concat(countries.map(dataOf));
  const metadata = map([
    ["binary_format_major_version", uint(5, 2)], ["binary_format_minor_version", uint(5, 0)], ["build_epoch", uint(6, 1_700_000_000)],
    ["database_type", str("Test-Country")], ["description", map([])], ["ip_version", uint(5, 4)],
    ["languages", Buffer.from([0, 4])], // an empty array: the extended type 11
    ["node_count", uint(6, count)], ["record_size", uint(5, 24)],
  ]);
  return Buffer.concat([tree, Buffer.alloc(16), data, Buffer.from("\xAB\xCD\xEFMaxMind.com", "latin1"), metadata]);
}
