import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dnsConnectionSchema, dnsImportResultSchema, dnsRecordListSchema } from "@onenomad/schema/entities/dns";
import { dryRunPlanSchema } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import { sql } from "drizzle-orm";
import { dnsLimits } from "@onenomad/schema/entities/dns";
import { auditEvent } from "../src/db/schema.ts";
import { withTestApp, type Credentials } from "./app.ts";
import { fakeDigitalOcean, fakePorkbun, type FakeProvider } from "./dns-fakes.ts";
import { vercelExport } from "./zone-fixtures.ts";

// Zone import (task 12.4) through the API against the fake providers: a Vercel export lands with every record in place, a dry run changes nothing, a bad
// line is refused by its number before any call, and one provider failure does not stop the rest.

const t = withTestApp();
beforeEach(() => t.reset());

const DO_TOKEN = "dop_v1_digitalocean_secret_token";
const PB = { apiKey: "pk1_porkbun_api_key_value", secretKey: "sk1_porkbun_secret_key_value" };
const closers: FakeProvider[] = [];
afterEach(async () => { delete t.deps.config.dnsApiUrls; await Promise.all(closers.splice(0).map((p) => p.close())); });
const up = <T extends FakeProvider>(p: T): T => { closers.push(p); return p; };

async function setup(refuse?: Parameters<typeof fakeDigitalOcean>[2]) {
  const digitalocean = up(await fakeDigitalOcean(DO_TOKEN, { "grvwines.com": [
    { type: "NS", name: "@", data: "ns1.digitalocean.com.", ttl: 1800 },
    { type: "A", name: "@", data: "76.76.21.21", ttl: 3600 },
    { type: "CNAME", name: "www", data: "old.example.com." },
    { type: "TXT", name: "_dmarc", data: "v=DMARC1; p=none; rua=mailto:dmarc@grvwines.com" },
  ] }, refuse));
  const porkbun = up(await fakePorkbun(PB, { "wines.com": { apiAccess: true, records: [] } }));
  t.deps.config.dnsApiUrls = { digitalocean: digitalocean.url, porkbun: porkbun.url };
  const owner = await t.signedInOwner();
  for (const [name, credentials] of [["droplet", { provider: "digitalocean", token: DO_TOKEN }], ["porkbun", { provider: "porkbun", ...PB }]] as const) {
    const res = await t.call(routes.dnsConnectionsCreate, { as: owner, body: { name, credentials } as never });
    expect(res.statusCode, res.body).toBe(201);
    dnsConnectionSchema.parse(res.json());
  }
  return { owner, digitalocean, porkbun };
}

const run = (as: Credentials, zone: string, zoneFile: string, dryRun = false) => t.call(routes.dnsZoneImport, { as, params: { zone }, body: { zoneFile }, query: { dryRun } });
const records = async (as: Credentials, zone: string) =>
  dnsRecordListSchema.parse((await t.call(routes.dnsRecordsList, { as, params: { zone } })).json()).items.map((r) => `${r.name} ${r.type} ${r.value}${r.priority === null ? "" : ` /${r.priority}`}`).sort();
const writes = (p: FakeProvider) => p.seen.filter((s) => s.method !== "GET").length;

const expected = [
  "@ A 76.76.21.21", "@ CAA 0 issue \"letsencrypt.org\"", "@ MX aspmx.l.google.com /10", "@ MX alt1.aspmx.l.google.com /20", "@ NS ns1.digitalocean.com",
  "@ TXT v=spf1 include:_spf.google.com ~all", "_dmarc TXT v=DMARC1; p=none; rua=mailto:dmarc@grvwines.com", "_sip._tcp SRV 60 5060 sipserver.grvwines.com /10",
  "google._domainkey TXT v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAxyz", "mail AAAA 2001:db8::25", "old A 203.0.113.9",
  "shop CNAME shops.example-host.com", "www CNAME cname.vercel-dns.com",
].sort();

describe("import", () => {
  it("imports a Vercel export with every record in place: the new ones added, the changed one changed, the same ones left, the apex SOA and NS skipped", async () => {
    const { owner, digitalocean } = await setup();
    const res = await run(owner, "grvwines.com", vercelExport);
    expect(res.statusCode, res.body).toBe(200);
    const out = dnsImportResultSchema.parse(res.json());
    expect(out).toMatchObject({ zone: "grvwines.com", added: 9, changed: 1, left: 2, failed: 0 });
    expect(out.skipped.map((s) => s.line)).toEqual([4, 10, 11, 25]);
    expect(await records(owner, "grvwines.com")).toEqual(expected);
    expect(writes(digitalocean)).toBe(10);

    const events = await t.db.select().from(auditEvent);
    const actions = events.map((e) => e.action).filter((a) => a.startsWith("dns.") && a !== "dns.connect").sort();
    expect(actions.filter((a) => a === "dns.record_add")).toHaveLength(9);
    expect(actions.filter((a) => a === "dns.record_update")).toHaveLength(1);
    expect(events.find((e) => e.action === "dns.zone_import")!.detail).toMatchObject({ zone: "grvwines.com", added: 9, changed: 1, left: 2, failed: 0 });
    for (const secret of [DO_TOKEN, PB.apiKey, PB.secretKey]) expect(JSON.stringify(events)).not.toContain(secret);

    // Run again: everything is there, nothing is sent.
    const again = dnsImportResultSchema.parse((await run(owner, "grvwines.com", vercelExport)).json());
    expect(again).toMatchObject({ added: 0, changed: 0, left: 12, failed: 0 });
    expect(writes(digitalocean)).toBe(10);
  });

  it("changes nothing on a dry run, and says what it would add, change and leave", async () => {
    const { owner, digitalocean } = await setup();
    const before = JSON.stringify([...digitalocean.zones]);
    const res = await run(owner, "grvwines.com", vercelExport, true);
    expect(res.statusCode, res.body).toBe(200);
    const plan = dryRunPlanSchema.parse(res.json());
    expect(plan.summary).toBe("Would add 9, change 1 and leave 2 alone at DigitalOcean; 4 skipped.");
    expect(plan.wouldDo.map((w) => w.action.split(" ")[0])).toEqual(expect.arrayContaining(["add", "change", "leave"]));
    expect(plan.wouldDo).toHaveLength(12);
    expect(plan.warnings.filter((w) => w.includes("skipped"))).toHaveLength(4);
    expect(writes(digitalocean)).toBe(0);
    expect(JSON.stringify([...digitalocean.zones])).toBe(before);
    expect((await t.db.select().from(auditEvent)).filter((e) => e.action.startsWith("dns.record") || e.action === "dns.zone_import")).toHaveLength(0);
  });

  it("refuses a bad line by its number, and sends nothing, on a dry run and on apply", async () => {
    const { owner, digitalocean } = await setup();
    const file = "$ORIGIN grvwines.com.\n@ A 192.0.2.1\nbroken\nmx MX ten mail.grvwines.com.\nbad A not-an-ip\nshop CNAME x.example.\nshop TXT hello\n";
    for (const dryRun of [true, false]) {
      const res = await run(owner, "grvwines.com", file, dryRun);
      expect(res.statusCode).toBe(400);
      const message = res.body;
      for (const line of [3, 4, 5, 6, 7]) expect(message, message).toContain(`Line ${line}:`);
      expect(message).not.toContain("Line 2:");
    }
    expect(writes(digitalocean)).toBe(0);
  });

  it("raises a TTL below the provider's lowest and says so", async () => {
    const { owner, porkbun } = await setup();
    const file = "$TTL 60\nwww IN A 192.0.2.1\n";
    const plan = dryRunPlanSchema.parse((await run(owner, "wines.com", file, true)).json());
    expect(plan.warnings).toEqual(["Line 2: TTL raised from 60 to 600, the lowest Porkbun takes."]);
    const out = dnsImportResultSchema.parse((await run(owner, "wines.com", file)).json());
    expect(out).toMatchObject({ added: 1, failed: 0 });
    expect(out.results[0]!.note).toContain("raised from 60 to 600");
    expect(porkbun.seen.filter((s) => s.method !== "GET" && s.path.includes("/create/")).at(-1)!.body).toMatchObject({ ttl: 600 });
  });

  it("reports the record the provider refused and carries on with the rest", async () => {
    const { owner } = await setup((b) => (b.data === "192.0.2.66" ? "That address is blocked." : null));
    const out = dnsImportResultSchema.parse((await run(owner, "grvwines.com", "a A 192.0.2.1\nb A 192.0.2.66\nc A 192.0.2.3\n")).json());
    expect(out).toMatchObject({ added: 2, failed: 1 });
    expect(out.results.map((r) => [r.line, r.ok])).toEqual([[1, true], [2, false], [3, true]]);
    expect(out.results[1]!.error).toContain("That address is blocked.");
    expect(await records(owner, "grvwines.com")).toEqual(expect.arrayContaining(["a A 192.0.2.1", "c A 192.0.2.3"]));
    expect(await records(owner, "grvwines.com")).not.toContain("b A 192.0.2.66");
  });

  it("refuses a file of more than the most records before asking the provider anything, on a dry run and on apply", async () => {
    const { owner, digitalocean } = await setup();
    const calls = digitalocean.seen.length;
    const file = Array.from({ length: dnsLimits.maxImportRecords + 1 }, (_, i) => `h${i} A 192.0.2.1`).join("\n");
    for (const dryRun of [true, false]) {
      const res = await run(owner, "grvwines.com", file, dryRun);
      expect(res.statusCode, res.body).toBe(400);
      expect(res.body).toContain(`at most ${dnsLimits.maxImportRecords}`);
    }
    expect(digitalocean.seen.length).toBe(calls);
    const exactly = Array.from({ length: dnsLimits.maxImportRecords }, (_, i) => `h${i} A 192.0.2.1`).join("\n");
    expect((await run(owner, "grvwines.com", exactly, true)).statusCode).toBe(200);
  });

  it("stops on a failure that is not the provider's, still writes the summary event, and says how many records were applied", async () => {
    const { owner, digitalocean } = await setup();
    // The audit event of the second new record cannot be written (the first new record has id 1004), as a database failure would.
    await t.db.execute(sql`alter table audit_event add constraint zz_import_fails check (not (action = 'dns.record_add' and detail->>'recordId' = '1005'))`);
    try {
      const res = await run(owner, "grvwines.com", "a A 192.0.2.1\nb A 192.0.2.2\nc A 192.0.2.3\n");
      expect(res.statusCode, res.body).toBe(500);
      expect(res.body).toContain("2 records were applied");
      expect(res.body).toContain("1 were not tried");
      expect(digitalocean.zones.get("grvwines.com")!.map((r) => r.name)).toEqual(expect.arrayContaining(["a", "b"]));
      expect(digitalocean.zones.get("grvwines.com")!.some((r) => r.name === "c")).toBe(false);
      const summary = (await t.db.select().from(auditEvent)).find((e) => e.action === "dns.zone_import")!;
      expect(summary.detail).toMatchObject({ zone: "grvwines.com", added: 2, stopped: true, notTried: 1 });
    } finally {
      await t.db.execute(sql`alter table audit_event drop constraint zz_import_fails`);
    }
  });

  it("answers 404 for a zone no connection reaches, and 403 to anyone but the owner", async () => {
    const { owner } = await setup();
    expect((await run(owner, "nope.dev", "a A 192.0.2.1\n")).statusCode).toBe(404);
    const member = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    expect((await run(member, "grvwines.com", "a A 192.0.2.1\n")).statusCode).toBe(403);
  });
});
