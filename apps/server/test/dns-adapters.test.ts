import { afterEach, describe, expect, it, vi } from "vitest";
import { DnsProviderError, redact, type DnsAdapter, type DnsRecordInput } from "../src/dns/adapter.ts";
import { CloudflareAdapter } from "../src/dns/cloudflare.ts";
import { DigitalOceanAdapter } from "../src/dns/digitalocean.ts";
import { PorkbunAdapter } from "../src/dns/porkbun.ts";
import { markServedElsewhere } from "../src/dns/index.ts";
import { fakeCloudflare, fakeDigitalOcean, fakePorkbun, type FakeProvider } from "./dns-fakes.ts";

// DNS adapters (task 12.1), each against a local fake of its provider's API: zones, the record mapping to one model, a create, update and delete round trip,
// the provider's limits and refusals in words, and a token that is never in a message.

const closers: FakeProvider[] = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((p) => p.close())); });
const up = <T extends FakeProvider>(p: T): T => { closers.push(p); return p; };

const TOKEN = "tok_live_0123456789abcdef";
const KEYS = { apiKey: "pk1_aaaaaaaaaaaaaaaa", secretKey: "sk1_bbbbbbbbbbbbbbbb" };
const fails = async (p: Promise<unknown>): Promise<DnsProviderError> => { try { await p; } catch (e) { return e as DnsProviderError; } throw new Error("expected a refusal"); };

/** The round trip every adapter must make against its fake: create, read back, update, delete. */
async function roundTrip(a: DnsAdapter, zone: string) {
  const made = await a.createRecord(zone, { name: "app", type: "A", value: "203.0.113.7", ttl: 600 });
  expect(made).toMatchObject({ name: "app", type: "A", value: "203.0.113.7", ttl: 600 });
  expect((await a.listRecords(zone)).map((r) => r.id)).toContain(made.id);
  const changed = await a.updateRecord(zone, made.id, { name: "app", type: "A", value: "203.0.113.8", ttl: 900 });
  expect(changed).toMatchObject({ id: made.id, value: "203.0.113.8", ttl: 900 });
  await a.deleteRecord(zone, made.id);
  expect((await a.listRecords(zone)).map((r) => r.id)).not.toContain(made.id);
}

describe("DigitalOcean", () => {
  const zones = { "example.com": [
    { type: "NS", name: "@", data: "ns1.digitalocean.com" },
    { type: "A", name: "@", data: "203.0.113.1", ttl: 300 },
    { type: "CNAME", name: "www", data: "@" },
    { type: "MX", name: "@", data: "mail.example.com", priority: 10 },
    { type: "MX", name: "@", data: "aspmx.l.google.com", priority: 20 }, // a name outside the zone comes back whole and without a dot, like every other
    { type: "TXT", name: "@", data: "v=spf1 -all" },
    { type: "SRV", name: "_sip._tcp", data: "sip.example.com", priority: 5, weight: 10, port: 5060 },
    { type: "CAA", name: "@", data: "letsencrypt.org", flags: 0, tag: "issue" },
  ], "other.dev": [] };

  it("lists zones, across pages, and maps every record to the one model", async () => {
    const many = Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`z${i}.example`, []]));
    const p = up(await fakeDigitalOcean(TOKEN, { ...zones, ...many }));
    const a = new DigitalOceanAdapter(TOKEN, { baseUrl: p.url });
    const listed = await a.listZones();
    expect(listed).toHaveLength(252);
    expect(listed[0]).toEqual({ name: "example.com", writable: true, note: null });
    const byKey = (await a.listRecords("example.com")).map((r) => `${r.type} ${r.name} ${r.value} ${r.ttl} ${r.priority ?? "-"}`);
    expect(byKey).toEqual([
      "NS @ ns1.digitalocean.com 1800 -",
      "A @ 203.0.113.1 300 -",
      "CNAME www example.com 1800 -",
      "MX @ mail.example.com 1800 10",
      "MX @ aspmx.l.google.com 1800 20",
      "TXT @ v=spf1 -all 1800 -",
      "SRV _sip._tcp 10 5060 sip.example.com 1800 5",
      'CAA @ 0 issue "letsencrypt.org" 1800 -',
    ]);
  });

  it("creates, updates and deletes a record, sending hostnames absolute and sending the token only as a header", async () => {
    const p = up(await fakeDigitalOcean(TOKEN, zones));
    const a = new DigitalOceanAdapter(TOKEN, { baseUrl: p.url });
    await roundTrip(a, "example.com");
    const mx = await a.createRecord("example.com", { name: "@", type: "MX", value: "mx.example.net", priority: 5 });
    expect(mx).toMatchObject({ value: "mx.example.net", priority: 5 });
    expect(p.seen.at(-1)!.body).toMatchObject({ type: "MX", name: "@", data: "mx.example.net.", priority: 5 });
    await a.createRecord("example.com", { name: "_sip._udp", type: "SRV", value: "1 5061 sip2.example.com", priority: 3 });
    expect(p.seen.at(-1)!.body).toMatchObject({ data: "sip2.example.com.", priority: 3, weight: 1, port: 5061 });
    await a.createRecord("example.com", { name: "@", type: "CAA", value: '0 issue "digicert.com"' });
    expect(p.seen.at(-1)!.body).toMatchObject({ data: "digicert.com.", flags: 0, tag: "issue" });
    await a.createRecord("example.com", { name: "@", type: "CAA", value: '0 iodef "mailto:security@example.com"' });
    expect(p.seen.at(-1)!.body).toMatchObject({ data: "mailto:security@example.com", flags: 0, tag: "iodef" });
    // A change of the TTL alone sends the value back as it was read: the same name, not one with the zone on its end.
    const read = (await a.listRecords("example.com")).find((r) => r.id === mx.id)!;
    await a.updateRecord("example.com", read.id, { ...read, ttl: 900 });
    expect(p.seen.at(-1)!.body).toMatchObject({ type: "MX", data: "mx.example.net.", ttl: 900 });
    expect(p.seen.every((s) => s.headers.authorization === `Bearer ${TOKEN}` && !JSON.stringify(s.body).includes(TOKEN) && !s.path.includes(TOKEN))).toBe(true);
  });

  it("refuses a bad token with the provider's reason and never repeats the token", async () => {
    const p = up(await fakeDigitalOcean(TOKEN, zones));
    const e = await fails(new DigitalOceanAdapter("wrong-token-123456", { baseUrl: p.url }).listZones());
    expect(e.reason).toBe("bad_credentials");
    expect(e.message).toBe("DigitalOcean did not accept the token: Unable to authenticate you");
    expect(e.message).not.toContain("wrong-token");
  });

  it("says a zone is missing, a TTL is too low, and the provider cannot be reached", async () => {
    const p = up(await fakeDigitalOcean(TOKEN, zones));
    const a = new DigitalOceanAdapter(TOKEN, { baseUrl: p.url });
    expect((await fails(a.listRecords("nope.example"))).reason).toBe("not_found");
    expect((await fails(a.createRecord("example.com", { name: "x", type: "A", value: "1.2.3.4", ttl: 10 }))).message).toBe("DigitalOcean does not accept a TTL below 30 seconds.");
    const gone = await fails(new DigitalOceanAdapter(TOKEN, { baseUrl: "http://127.0.0.1:1" }).listZones());
    expect(gone.reason).toBe("unreachable");
    expect(gone.message).toMatch(/^DigitalOcean could not be reached: /);
  });
});

describe("Porkbun", () => {
  const zones = {
    "example.com": { apiAccess: true, records: [
      { name: "example.com", type: "A", content: "203.0.113.1" },
      { name: "www.example.com", type: "CNAME", content: "example.com", ttl: "1200" },
      { name: "example.com", type: "MX", content: "mail.example.com", prio: "10" },
      { name: "example.com", type: "TXT", content: "v=spf1 -all" },
      { name: "_sip._tcp.example.com", type: "SRV", content: "10 5060 sip.example.com", prio: "5" },
    ] },
    "closed.org": { apiAccess: false, records: [] },
  };

  it("lists zones and says which have API access off, and maps records to the one model", async () => {
    const p = up(await fakePorkbun(KEYS, zones));
    const a = new PorkbunAdapter(KEYS.apiKey, KEYS.secretKey, { baseUrl: p.url });
    expect(await a.listZones()).toEqual([
      { name: "example.com", writable: true, note: null },
      { name: "closed.org", writable: false, note: expect.stringContaining("switch on API Access") },
    ]);
    expect((await a.listRecords("example.com")).map((r) => `${r.type} ${r.name} ${r.value} ${r.ttl} ${r.priority ?? "-"}`)).toEqual([
      "A @ 203.0.113.1 600 -", "CNAME www example.com 1200 -", "MX @ mail.example.com 600 10", "TXT @ v=spf1 -all 600 -", "SRV _sip._tcp 10 5060 sip.example.com 600 5",
    ]);
  });

  it("counts a domain opened by the account-wide switch as writable, though listAll's apiAccess filter leaves it out", async () => {
    const p = up(await fakePorkbun(KEYS, zones, { accountApiAccess: true }));
    const a = new PorkbunAdapter(KEYS.apiKey, KEYS.secretKey, { baseUrl: p.url });
    expect(await a.listZones()).toEqual([{ name: "example.com", writable: true, note: null }, { name: "closed.org", writable: true, note: null }]);
    expect(p.seen.filter((s) => s.path.includes("/dns/retrieve/")).map((s) => s.path)).toEqual(["/api/json/v3/dns/retrieve/closed.org"]); // only the one the filter left out
    await roundTrip(a, "closed.org");
  });

  it("tries a domain once more after a \"too many requests\", and says why when Porkbun still gives no answer", async () => {
    const many = { ...zones, "busy.net": { apiAccess: false, records: [] }, "swamped.io": { apiAccess: false, records: [] } };
    const p = up(await fakePorkbun(KEYS, many, { accountApiAccess: true, rateLimited: { "busy.net": 1, "swamped.io": 2 } }));
    const a = new PorkbunAdapter(KEYS.apiKey, KEYS.secretKey, { baseUrl: p.url, rateLimitWaitMs: 1 });
    expect(await a.listZones()).toEqual([
      { name: "example.com", writable: true, note: null },
      { name: "closed.org", writable: true, note: null },
      { name: "busy.net", writable: true, note: null },
      { name: "swamped.io", writable: false, note: expect.stringMatching(/^Porkbun did not say whether the API can change this domain \(Porkbun says there have been too many requests: Rate limit exceeded\.\)/) },
    ]);
  });

  it("creates, updates and deletes a record, with the keys in the body of every call and nowhere else", async () => {
    const p = up(await fakePorkbun(KEYS, zones));
    const a = new PorkbunAdapter(KEYS.apiKey, KEYS.secretKey, { baseUrl: p.url });
    await roundTrip(a, "example.com");
    await a.createRecord("example.com", { name: "@", type: "A", value: "203.0.113.9", ttl: 600 });
    expect(p.seen.at(-2)!.body).toMatchObject({ apikey: KEYS.apiKey, secretapikey: KEYS.secretKey, name: "", type: "A", content: "203.0.113.9", ttl: 600 });
    expect(p.seen.every((s) => !s.path.includes(KEYS.apiKey) && !s.path.includes(KEYS.secretKey))).toBe(true);
  });

  it("reads and writes an ALIAS's hostname without a trailing dot", async () => {
    const p = up(await fakePorkbun(KEYS, { "parked.com": { apiAccess: true, records: [{ name: "parked.com", type: "ALIAS", content: "uixie.porkbun.com." }] } }));
    const a = new PorkbunAdapter(KEYS.apiKey, KEYS.secretKey, { baseUrl: p.url });
    expect(await a.listRecords("parked.com")).toEqual([{ id: expect.any(String), name: "@", type: "ALIAS", value: "uixie.porkbun.com", ttl: 600, priority: null, proxied: null }]);
    const made = await a.createRecord("parked.com", { name: "shop", type: "ALIAS", value: "site.example.net.", ttl: 600 });
    expect(p.seen.at(-2)!.body).toMatchObject({ name: "shop", type: "ALIAS", content: "site.example.net" });
    expect(made).toMatchObject({ name: "shop", type: "ALIAS", value: "site.example.net" });
  });

  it("keeps to the 600 second minimum and says so before calling", async () => {
    const p = up(await fakePorkbun(KEYS, zones));
    const a = new PorkbunAdapter(KEYS.apiKey, KEYS.secretKey, { baseUrl: p.url });
    const before = p.seen.length;
    const e = await fails(a.createRecord("example.com", { name: "x", type: "A", value: "1.2.3.4", ttl: 300 }));
    expect(e).toMatchObject({ reason: "ttl_too_low", message: "Porkbun does not accept a TTL below 600 seconds (10 minutes)." });
    expect(p.seen).toHaveLength(before);
  });

  it("says a domain's API access is off, in words that say what to do", async () => {
    const p = up(await fakePorkbun(KEYS, zones));
    const a = new PorkbunAdapter(KEYS.apiKey, KEYS.secretKey, { baseUrl: p.url });
    const e = await fails(a.listRecords("closed.org"));
    expect(e.reason).toBe("api_access_off");
    expect(e.message).toContain("Open the domain's Details there and switch on API Access");
  });

  it("refuses bad keys with the provider's reason and never repeats a key", async () => {
    const p = up(await fakePorkbun(KEYS, zones));
    const e = await fails(new PorkbunAdapter(KEYS.apiKey, "sk1_not-the-secret", { baseUrl: p.url }).listZones());
    expect(e).toMatchObject({ reason: "bad_credentials", message: "Porkbun did not accept the token: Invalid API key. (001)" });
    expect(e.message).not.toContain("sk1_");
  });

  it("reads and sets a domain's nameservers at the registry, counts its DNSSEC records, and refuses a domain with API access off", async () => {
    const ds = { "2371": { keyTag: "2371", alg: "13", digestType: "2", digest: "1F98" } };
    const p = up(await fakePorkbun(KEYS, { ...zones, "signed.net": { apiAccess: true, records: [], ns: ["Kelly.NS.Cloudflare.com.", "pedro.ns.cloudflare.com"], dnssec: ds } }));
    const a = new PorkbunAdapter(KEYS.apiKey, KEYS.secretKey, { baseUrl: p.url });
    expect(await a.nameservers()).toEqual(["curitiba.ns.porkbun.com", "fortaleza.ns.porkbun.com", "maceio.ns.porkbun.com", "salvador.ns.porkbun.com"]);
    expect(await a.getNameservers("signed.net")).toEqual(["kelly.ns.cloudflare.com", "pedro.ns.cloudflare.com"]);
    expect(await a.dnssecRecords("signed.net")).toBe(1);
    expect(await a.dnssecRecords("example.com")).toBe(0); // Porkbun answers none as an empty list
    await a.setNameservers("example.com", ["ns1.digitalocean.com", "ns2.digitalocean.com", "ns3.digitalocean.com"]);
    expect(p.seen.at(-1)).toMatchObject({ path: "/api/json/v3/domain/updateNs/example.com", body: { apikey: KEYS.apiKey, secretapikey: KEYS.secretKey, ns: ["ns1.digitalocean.com", "ns2.digitalocean.com", "ns3.digitalocean.com"] } });
    expect(await a.getNameservers("example.com")).toEqual(["ns1.digitalocean.com", "ns2.digitalocean.com", "ns3.digitalocean.com"]);
    expect(p.seen.filter((s) => s.path.includes("getNs") || s.path.includes("getDnssec")).map((s) => s.path)).toContain("/api/json/v3/dns/getDnssecRecords/signed.net");
    expect((await fails(a.setNameservers("closed.org", ["a.example.net", "b.example.net"]))).reason).toBe("api_access_off");
  });
});

describe("Cloudflare", () => {
  const zones = { "example.com": [
    { type: "A", name: "example.com", content: "203.0.113.1", ttl: 1, proxied: true },
    { type: "CNAME", name: "www.example.com", content: "example.com", ttl: 300, proxied: false },
    { type: "MX", name: "example.com", content: "mail.example.com", priority: 10, ttl: 300 },
    { type: "TXT", name: "example.com", content: '"v=spf1 -all"', ttl: 300 },
    { type: "SRV", name: "_sip._tcp.example.com", content: "10 5060 sip.example.com", ttl: 300, data: { priority: 5, weight: 10, port: 5060, target: "sip.example.com" } },
    { type: "CAA", name: "example.com", content: '0 issue "letsencrypt.org"', ttl: 300, data: { flags: 0, tag: "issue", value: "letsencrypt.org" } },
  ], "other.dev": [] };

  it("lists zones across pages and maps records: automatic TTL, proxied kept as information, TXT without its quotes", async () => {
    const many = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`z${i}.example`, []]));
    const p = up(await fakeCloudflare(TOKEN, { ...zones, ...many }));
    const a = new CloudflareAdapter(TOKEN, { baseUrl: p.url });
    expect(await a.listZones()).toHaveLength(122);
    const records = await a.listRecords("example.com");
    expect(records.map((r) => `${r.type} ${r.name} ${r.value} ${r.ttl ?? "auto"} ${r.priority ?? "-"} ${r.proxied}`)).toEqual([
      "A @ 203.0.113.1 auto - true", "CNAME www example.com 300 - false", "MX @ mail.example.com 300 10 false", "TXT @ v=spf1 -all 300 - false",
      "SRV _sip._tcp 10 5060 sip.example.com 300 5 false", 'CAA @ 0 issue "letsencrypt.org" 300 - false',
    ]);
  });

  it("reads a long TXT value, which Cloudflare gives as several quoted strings, as one text, and sends a text as one quoted string", async () => {
    const key = `v=DKIM1; k=rsa; p=${"A".repeat(300)}`;
    const p = up(await fakeCloudflare(TOKEN, { "example.com": [
      { type: "TXT", name: "s1._domainkey.example.com", content: `"${key.slice(0, 255)}" "${key.slice(255)}"` },
      { type: "TXT", name: "note.example.com", content: '"say \\"hi\\" \\\\ bye"' },
    ] }));
    const a = new CloudflareAdapter(TOKEN, { baseUrl: p.url });
    const [dkim, note] = await a.listRecords("example.com");
    expect(dkim!.value).toBe(key);
    expect(note!.value).toBe('say "hi" \\ bye');
    // Written again (a copy, a change of the TTL alone), each goes as one quoted string, which Cloudflare cuts up as before.
    const made = await a.createRecord("example.com", { name: "s2._domainkey", type: "TXT", value: key });
    expect(p.seen.at(-1)!.body).toMatchObject({ content: `"${key}"` });
    expect(made.value).toBe(key);
    await a.createRecord("example.com", { name: "note2", type: "TXT", value: note!.value });
    expect(p.seen.at(-1)!.body).toMatchObject({ content: '"say \\"hi\\" \\\\ bye"' });
  });

  it("creates, updates and deletes a record, never proxied, with the token only as a header", async () => {
    const p = up(await fakeCloudflare(TOKEN, zones));
    const a = new CloudflareAdapter(TOKEN, { baseUrl: p.url });
    await roundTrip(a, "example.com");
    const created = p.seen.find((s) => s.method === "POST" && s.path.endsWith("/dns_records"))!;
    expect(created.body).toMatchObject({ type: "A", name: "app.example.com", content: "203.0.113.7", ttl: 600, proxied: false });
    const patched = p.seen.find((s) => s.method === "PATCH")!;
    expect(patched.body).not.toHaveProperty("proxied");
    const srv: DnsRecordInput = { name: "_sip._udp", type: "SRV", value: "1 5061 sip2.example.com", priority: 3 };
    await a.createRecord("example.com", srv);
    expect(p.seen.at(-1)!.body).toMatchObject({ name: "_sip._udp.example.com", data: { priority: 3, weight: 1, port: 5061, target: "sip2.example.com" } });
    await a.createRecord("example.com", { name: "@", type: "TXT", value: "hello world" });
    expect((await a.listRecords("example.com")).find((r) => r.value === "hello world")).toBeTruthy();
    expect(p.seen.every((s) => s.headers.authorization === `Bearer ${TOKEN}` && !JSON.stringify(s.body).includes(TOKEN) && !s.path.includes(TOKEN))).toBe(true);
  });

  it("makes an automatic TTL from none, and refuses one below 60", async () => {
    const p = up(await fakeCloudflare(TOKEN, zones));
    const a = new CloudflareAdapter(TOKEN, { baseUrl: p.url });
    const r = await a.createRecord("example.com", { name: "auto", type: "A", value: "203.0.113.2" });
    expect(r.ttl).toBeNull();
    expect((await fails(a.createRecord("example.com", { name: "x", type: "A", value: "1.2.3.4", ttl: 30 }))).reason).toBe("ttl_too_low");
  });

  it("refuses a bad token with the provider's reason and says a zone is missing", async () => {
    const p = up(await fakeCloudflare(TOKEN, zones));
    const e = await fails(new CloudflareAdapter("not-the-token-123456", { baseUrl: p.url }).listZones());
    expect(e).toMatchObject({ reason: "bad_credentials", message: "Cloudflare did not accept the token: Invalid access token" });
    expect((await fails(new CloudflareAdapter(TOKEN, { baseUrl: p.url }).listRecords("nope.example"))).reason).toBe("not_found");
  });

  it("reads the nameservers Cloudflare gave a zone, and says when it has no such zone", async () => {
    const p = up(await fakeCloudflare(TOKEN, zones));
    const a = new CloudflareAdapter(TOKEN, { baseUrl: p.url });
    expect(await a.nameservers("example.com")).toEqual(["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"]);
    expect((await fails(a.nameservers("nope.example"))).reason).toBe("not_found");
  });
});

describe("DigitalOcean zones", () => {
  it("makes a zone with only its name, which then has DigitalOcean's three NS records, and refuses one it already has", async () => {
    const p = up(await fakeDigitalOcean(TOKEN, { "example.com": [] }));
    const a = new DigitalOceanAdapter(TOKEN, { baseUrl: p.url });
    await a.createZone("new.dev");
    expect(p.seen.at(-1)).toMatchObject({ method: "POST", path: "/v2/domains", body: { name: "new.dev" } });
    expect((await a.listZones()).map((z) => z.name)).toEqual(["example.com", "new.dev"]);
    expect((await a.listRecords("new.dev")).filter((r) => r.type === "NS").map((r) => r.value)).toEqual(await a.nameservers());
    expect(await a.nameservers()).toEqual(["ns1.digitalocean.com", "ns2.digitalocean.com", "ns3.digitalocean.com"]);
    expect(await fails(a.createZone("example.com"))).toMatchObject({ reason: "rejected", message: "DigitalOcean refused it: Name already exists" });
  });
});

describe("what any provider's status means", () => {
  const answering = (status: number, body: unknown) => ({ baseUrl: "http://provider.invalid", fetch: (async () => new Response(JSON.stringify(body), { status })) as typeof fetch });

  it("reads 429 as too many requests, in the provider's words", async () => {
    const e = await fails(new DigitalOceanAdapter(TOKEN, answering(429, { id: "too_many_requests", message: "Slow down." })).listZones());
    expect(e).toMatchObject({ reason: "rate_limited", message: "DigitalOcean says there have been too many requests: Slow down." });
  });

  it("reads a 5xx as the provider having trouble, not as a refusal of the request", async () => {
    const e = await fails(new CloudflareAdapter(TOKEN, answering(503, { errors: [{ message: "Maintenance." }] })).listZones());
    expect(e.reason).toBe("unreachable");
    expect(e.message).toContain("status 503");
  });

  it("cuts a token out of what a provider says, but not a secret too short to be one", () => {
    expect(redact(`echo ${TOKEN} echo`, [TOKEN])).toBe("echo [hidden] echo");
    // The shortest secret cut out is 4 characters (MIN_REDACTED_LENGTH): below that, cutting it would mangle ordinary words, and real tokens are far longer.
    expect(redact("a token abcd and abc", ["abcd", "abc"])).toBe("a token [hidden] and abc");
  });
});

describe("markServedElsewhere", () => {
  const zones = [{ name: "a.com", writable: true, note: null }, { name: "b.com", writable: false, note: "API access is off." }];
  it("leaves a zone the provider answers for, counts any of its nameservers as enough, and marks the rest", async () => {
    const ns: Record<string, string[]> = { "a.com": ["ns1.digitalocean.com.", "other.example.net"], "b.com": ["kelly.ns.cloudflare.com"] };
    const out = await markServedElsewhere(zones, "digitalocean", async (n) => ns[n]!);
    expect(out[0]).toEqual({ name: "a.com", writable: true, note: null, servedElsewhere: null });
    expect(out[1]).toEqual({ name: "b.com", writable: false, servedElsewhere: "kelly.ns.cloudflare.com", note: "API access is off. DNS for b.com is answered by kelly.ns.cloudflare.com, not DigitalOcean, so a change made here is not seen until its nameservers point to DigitalOcean." });
  });
  it("says nothing when the lookup fails, times out or finds no nameservers", async () => {
    vi.useFakeTimers();
    try {
      const pending = markServedElsewhere(zones, "porkbun", (n) => (n === "a.com" ? new Promise<string[]>(() => undefined) : Promise.resolve([])));
      await vi.advanceTimersByTimeAsync(3000);
      expect((await pending).map((z) => z.servedElsewhere)).toEqual([null, null]);
      expect((await markServedElsewhere(zones, "porkbun", () => Promise.reject(new Error("SERVFAIL")))).map((z) => z.note)).toEqual([null, "API access is off."]);
    } finally { vi.useRealTimers(); }
  });
});
