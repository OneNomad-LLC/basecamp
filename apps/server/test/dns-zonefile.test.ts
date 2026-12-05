import { describe, expect, it } from "vitest";
import { parseZoneFile, ttlOf } from "../src/dns/zonefile.ts";
import { vercelExport } from "./zone-fixtures.ts";

// The BIND zone-file parser (task 12.4): the format, not the validity of a value.

describe("ttlOf", () => {
  it("reads seconds and BIND's unit suffixes", () => {
    expect([ttlOf("300"), ttlOf("1h"), ttlOf("1h30m"), ttlOf("2D"), ttlOf("1w"), ttlOf("abc"), ttlOf("IN")]).toEqual([300, 3600, 5400, 172800, 604800, null, null]);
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
