import { describe, expect, it } from "vitest";
import type { DnsRecord } from "../src/dns/adapter.ts";
import { planImport } from "../src/dns/import-plan.ts";
import { parseZoneFile } from "../src/dns/zonefile.ts";

// The import plan (task 12.4): what a zone file would add, change and leave alone against the records a zone holds.

const rec = (id: string, name: string, type: string, value: string, extra: Partial<DnsRecord> = {}): DnsRecord => ({ id, name, type, value, ttl: 300, priority: null, proxied: null, ...extra });
const plan = (text: string, existing: DnsRecord[], provider: "digitalocean" | "porkbun" | "cloudflare" = "digitalocean") => {
  const z = parseZoneFile(text, "example.com");
  expect(z.bad).toEqual([]);
  return planImport("example.com", provider, z.records, z.skipped, existing);
};
const shape = (p: ReturnType<typeof plan>) => p.items.map((i) => `${i.line} ${i.action} ${i.record.name} ${i.record.type} ${i.record.value}${i.existing ? ` (${i.existing.id})` : ""}`);

describe("planImport", () => {
  it("adds what is missing, leaves what is identical, and changes a single value for another", () => {
    const p = plan("www A 192.0.2.2\n@ A 192.0.2.1\nnew A 192.0.2.9\ndocs CNAME Docs.Host.Example.\n", [rec("1", "@", "A", "192.0.2.1"), rec("2", "www", "A", "192.0.2.1"), rec("3", "docs", "CNAME", "docs.host.example")]);
    expect(p.bad).toEqual([]);
    expect(shape(p)).toEqual(["1 change www A 192.0.2.2 (2)", "2 leave @ A 192.0.2.1 (1)", "3 add new A 192.0.2.9", "4 leave docs CNAME docs.host.example (3)"]);
  });

  it("adds, never changes, a value for a type that may hold several (TXT, MX), and treats a different priority as another record", () => {
    const p = plan('@ TXT "v=spf1 -all"\n@ MX 10 a.example.com.\n@ MX 20 b.example.com.\n', [rec("1", "@", "TXT", "google-site-verification=abc"), rec("2", "@", "MX", "a.example.com", { priority: 20 })]);
    expect(shape(p).map((s) => s.split(" ")[1])).toEqual(["add", "add", "add"]);
  });

  it("does not guess when the zone or the file holds several values of the name", () => {
    const p = plan("rr A 192.0.2.3\nmulti A 192.0.2.5\nmulti A 192.0.2.6\n", [rec("1", "rr", "A", "192.0.2.1"), rec("2", "rr", "A", "192.0.2.2"), rec("3", "multi", "A", "192.0.2.4")]);
    expect(shape(p).map((s) => s.split(" ")[1])).toEqual(["add", "add", "add"]);
  });

  it("raises a TTL below the provider's lowest, with a note", () => {
    const p = plan("a 60 A 192.0.2.1\nb 3600 A 192.0.2.2\n", [], "porkbun");
    expect(p.items.map((i) => i.record.ttl)).toEqual([600, 3600]);
    expect(p.items[0]!.notes[0]).toContain("raised from 60 to 600");
    expect(p.items[1]!.notes).toEqual([]);
  });

  it("reports an invalid value at its line, and a record the same as an earlier one as skipped", () => {
    const z = parseZoneFile("ok A 192.0.2.1\nbad A not-an-ip\nok A 192.0.2.1\nm MX 10 -bad-.\n", "example.com");
    const p = planImport("example.com", "digitalocean", z.records, z.skipped, []);
    expect(p.bad.map((b) => b.line)).toEqual([2, 4]);
    expect(p.skipped).toEqual([{ line: 3, text: expect.any(String), why: "The same record as line 1." }]);
  });

  it("refuses a CNAME against the zone as it will be after the import, whichever side brings the other record", () => {
    // The zone has an A at shop; the file brings a CNAME there. The file's own A and CNAME at one name clash with each other.
    const p = plan("shop CNAME shops.host.example.\nboth CNAME x.host.example.\nboth TXT hello\nmail CNAME m.host.example.\n", [rec("1", "shop", "A", "192.0.2.1"), rec("2", "mail", "A", "192.0.2.2")]);
    expect(p.bad.map((b) => b.line)).toEqual([1, 2, 3, 4]);
    expect(p.bad[0]!.message).toContain("shop.example.com already has A records");
    // A CNAME that replaces the zone's only CNAME is fine.
    expect(plan("docs CNAME new.host.example.\n", [rec("1", "docs", "CNAME", "old.host.example")]).bad).toEqual([]);
  });
});
