import { describe, expect, it } from "vitest";
import { EXPORT_TTL, parseZoneFile, ttlOf, zoneFileOf } from "../src/dns/zonefile.ts";
import { vercelExport } from "./zone-fixtures.ts";

// The BIND zone-file parser (task 12.4): the format, not the validity of a value. And the export, which writes records in the format the parser reads back.

describe("ttlOf", () => {
  it("reads seconds and BIND's unit suffixes", () => {
    expect([ttlOf("300"), ttlOf("1h"), ttlOf("1h30m"), ttlOf("2D"), ttlOf("1w"), ttlOf("abc"), ttlOf("IN")]).toEqual([300, 3600, 5400, 172800, 604800, null, null]);
  });

  it("answers at once for a long run of digits that ends in a wrong letter, and the line is reported", () => {
    const started = Date.now();
    expect(ttlOf(`${"1".repeat(60)}x`)).toBeNull();
    expect(parseZoneFile(`$TTL ${"1".repeat(60)}x\n`, "example.com").bad).toEqual([{ line: 1, message: "$TTL needs a number of seconds." }]);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("parseZoneFile", () => {
  it("reads a Vercel export: names relative to the zone, hostnames without a dot, the apex SOA and NS skipped, an unsupported type reported with its line", () => {
    const z = parseZoneFile(vercelExport, "grvwines.com");
    expect(z.bad).toEqual([]);
    expect(z.records.map((r) => `${r.line} ${r.name} ${r.type} ${r.value}${r.priority === null ? "" : ` /${r.priority}`} ttl=${r.ttl}`)).toEqual([
      "12 @ A 76.76.21.21 ttl=60",
      "13 www CNAME cname.vercel-dns.com ttl=60",
      "14 shop CNAME shops.example-host.com ttl=300",
      "15 @ MX aspmx.l.google.com /10 ttl=3600",
      "16 @ MX alt1.aspmx.l.google.com /20 ttl=3600",
      "17 @ TXT v=spf1 include:_spf.google.com ~all ttl=60",
      "18 google._domainkey TXT v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAxyz ttl=60",
      "20 _dmarc TXT v=DMARC1; p=none; rua=mailto:dmarc@grvwines.com ttl=60",
      '21 @ CAA 0 issue "letsencrypt.org" ttl=60',
      "22 _sip._tcp SRV 60 5060 sipserver.grvwines.com /10 ttl=60",
      "23 mail AAAA 2001:db8::25 ttl=60",
      "24 old A 203.0.113.9 ttl=60",
    ]);
    expect(z.skipped.map((s) => [s.line, s.why])).toEqual([
      [4, expect.stringContaining("SOA")],
      [10, expect.stringContaining("nameservers")],
      [11, expect.stringContaining("nameservers")],
      [25, expect.stringContaining("HTTPS")],
    ]);
  });

  it("repeats the previous owner for a blank one, and takes the $ORIGIN and $TTL as they change", () => {
    const z = parseZoneFile("$TTL 1h\n@ A 192.0.2.1\n  A 192.0.2.2\n$ORIGIN sub.example.com.\nweb 5m A 192.0.2.3\n@ A 192.0.2.4\nhost.example.com. IN 120 A 192.0.2.5\n", "example.com");
    expect(z.bad).toEqual([]);
    expect(z.records.map((r) => `${r.name} ${r.value} ${r.ttl}`)).toEqual(["@ 192.0.2.1 3600", "@ 192.0.2.2 3600", "web.sub 192.0.2.3 300", "sub 192.0.2.4 3600", "host 192.0.2.5 120"]);
  });

  it("has no TTL when the file gives none, takes the class and TTL in either order, and drops comments", () => {
    const z = parseZoneFile("a IN 30 A 192.0.2.1 ; the first\nb 30 IN A 192.0.2.2\n; only a comment\n\nc A 192.0.2.3\ntxt TXT \"semi;colon\" ; real comment\n", "example.com");
    expect(z.records.map((r) => `${r.name}=${String(r.ttl)}`)).toEqual(["a=30", "b=30", "c=null", "txt=null"]);
    expect(z.records[3]!.value).toBe("semi;colon");
  });

  it("joins several quoted TXT strings and understands escapes", () => {
    const z = parseZoneFile('t TXT "part one " "part two" three\ne TXT "say \\"hi\\" \\065"\n', "example.com");
    expect(z.records.map((r) => r.value)).toEqual(["part one part twothree", 'say "hi" A']);
  });

  it("reports a bad line by its number and carries on to the next", () => {
    const z = parseZoneFile("ok A 192.0.2.1\nbroken\nmx MX ten mail.example.com.\nsrv SRV 1 2 x\nq TXT \"never closed\nfine A 192.0.2.2\n$INCLUDE other.zone\n  \nx CH A 1.2.3.4\nout.other.org. A 192.0.2.3\n", "example.com");
    expect(z.records.map((r) => r.name)).toEqual(["ok", "fine"]);
    expect(z.bad.map((b) => b.line).sort((a, b) => a - b)).toEqual([2, 3, 4, 5, 7, 9, 10]);
    expect(z.bad.find((b) => b.line === 7)!.message).toContain("$INCLUDE");
    expect(z.bad.find((b) => b.line === 10)!.message).toContain("outside example.com");
  });

  it("reports a record with no name before it, and a parenthesis never closed, at the line where it starts", () => {
    expect(parseZoneFile("  A 192.0.2.1\n", "example.com").bad).toEqual([{ line: 1, message: expect.stringContaining("no name") }]);
    expect(parseZoneFile("a TXT ( \"x\"\nb A 192.0.2.1\n", "example.com").bad).toEqual([{ line: 1, message: expect.stringContaining("parenthesis") }]);
  });
});

describe("zoneFileOf", () => {
  const dkim = `v=DKIM1; k=rsa; p=${"A".repeat(400)}`;
  const records = [
    { name: "@", type: "ALIAS", value: "uixie.porkbun.com", ttl: 600, priority: null },
    { name: "@", type: "MX", value: "mail.example.com", ttl: 3600, priority: 10 },
    { name: "@", type: "TXT", value: "v=spf1 include:_spf.google.com ~all", ttl: 300, priority: null },
    { name: "@", type: "CAA", value: '0 issue "letsencrypt.org"', ttl: 600, priority: null },
    { name: "@", type: "NS", value: "curitiba.ns.porkbun.com", ttl: 86400, priority: null },
    { name: "@", type: "SOA", value: "ns1.example.net. hostmaster.example.com. 1 7200 3600 604800 600", ttl: 600, priority: null },
    { name: "*", type: "A", value: "203.0.113.10", ttl: 600, priority: null },
    { name: "www", type: "CNAME", value: "example.com", ttl: 600, priority: null },
    { name: "_sip._tcp", type: "SRV", value: "60 5060 sip.example.com", ttl: 600, priority: 10 },
    { name: "google._domainkey", type: "TXT", value: dkim, ttl: 600, priority: null },
    { name: "quoted", type: "TXT", value: 'say "hi" \\ back; not a comment', ttl: 600, priority: null },
    { name: "accents", type: "TXT", value: "é".repeat(200), ttl: 600, priority: null },
    { name: "empty", type: "TXT", value: "", ttl: 600, priority: null },
    { name: "sub", type: "NS", value: "ns1.other.net", ttl: 600, priority: null },
    { name: "v6", type: "AAAA", value: "2001:db8::1", ttl: 600, priority: null },
    { name: "auto", type: "A", value: "192.0.2.1", ttl: null, priority: null },
    { name: "_25._tcp.mail", type: "TLSA", value: "3 1 1 abcd", ttl: 600, priority: null },
  ];
  const file = zoneFileOf("example.com", records, { provider: "Porkbun", at: "2026-12-07T10:00:00.000Z" });
  const lines = file.split("\n");
  const line = (start: string) => lines.find((l) => l.startsWith(start))!;
  /** The quoted strings of a line, unescaped. */
  const strings = (l: string) => [...l.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!.replace(/\\(.)/g, "$1"));

  it("parses back to the same records: name, type, value, TTL and priority; a TTL the provider chooses becomes the file's $TTL", () => {
    const parsed = parseZoneFile(file, "example.com");
    expect(parsed.bad).toEqual([]);
    const editable = records.filter((r) => !["SOA", "TLSA"].includes(r.type) && !(r.type === "NS" && r.name === "@"));
    expect(parsed.records.map(({ name, type, value, ttl, priority }) => ({ name, type, value, ttl, priority }))).toEqual(editable.map((r) => ({ ...r, ttl: r.ttl ?? EXPORT_TTL })));
    expect(parsed.skipped.map((s) => s.text.split(" ")[3])).toEqual(["NS", "SOA", "TLSA"]);
  });

  it("writes a header, $ORIGIN and $TTL, every record the provider lists, names relative and hostnames with their trailing dot", () => {
    expect(lines.slice(0, 3)).toEqual(["; example.com, as Porkbun listed it at 2026-12-07T10:00:00.000Z. Exported by Nomad Basecamp.", "$ORIGIN example.com.", `$TTL ${EXPORT_TTL}`]);
    expect(lines.filter((l) => l && !l.startsWith(";") && !l.startsWith("$"))).toHaveLength(records.length);
    expect(line("@\t600\tIN\tALIAS")).toBe("@\t600\tIN\tALIAS\tuixie.porkbun.com.");
    expect(line("@\t3600\tIN\tMX")).toBe("@\t3600\tIN\tMX\t10 mail.example.com.");
    expect(line("@\t600\tIN\tCAA")).toBe('@\t600\tIN\tCAA\t0 issue "letsencrypt.org"');
    expect(line("*\t")).toBe("*\t600\tIN\tA\t203.0.113.10");
    expect(line("www\t")).toBe("www\t600\tIN\tCNAME\texample.com.");
    expect(line("_sip._tcp\t")).toBe("_sip._tcp\t600\tIN\tSRV\t10 60 5060 sip.example.com.");
    expect(line("auto\t")).toBe("auto\tIN\tA\t192.0.2.1");
    expect(line("_25._tcp.mail\t")).toBe("_25._tcp.mail\t600\tIN\tTLSA\t3 1 1 abcd");
  });

  it("quotes TXT with its quotes and backslashes escaped, in strings of at most 255 bytes", () => {
    expect(line("quoted\t")).toBe('quoted\t600\tIN\tTXT\t"say \\"hi\\" \\\\ back; not a comment"');
    expect(line("empty\t")).toBe('empty\t600\tIN\tTXT\t""');
    for (const [name, value] of [["google._domainkey", dkim], ["accents", "é".repeat(200)]] as const) {
      const parts = strings(line(`${name}\t`));
      expect(parts).toHaveLength(2);
      expect(parts.join("")).toBe(value);
      expect(parts.every((p) => Buffer.byteLength(p) <= 255)).toBe(true);
    }
  });

  it("leaves out an SOA that is not a whole one, as DigitalOcean lists it", () => {
    const out = zoneFileOf("example.com", [{ name: "@", type: "SOA", value: "1800", ttl: 1800, priority: null }, records[6]!], { provider: "DigitalOcean", at: "2026-12-07T10:00:00.000Z" });
    expect(out.split("\n").slice(3)).toEqual(["*\t600\tIN\tA\t203.0.113.10", ""]);
  });
});
