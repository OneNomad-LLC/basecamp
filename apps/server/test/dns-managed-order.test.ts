import { describe, expect, it } from "vitest";
import type { Principal } from "../src/auth/authorize.ts";
import { domainDnsRecord } from "../src/db/schema.ts";
import { DnsProviderError, type DnsAdapter, type DnsRecord } from "../src/dns/adapter.ts";
import { createRecords, type Env, type Item, type ZonePlan } from "../src/domains/managed-dns.ts";

// What createRecords does at the provider and in the database, in what order, with stand-ins for both (domain-dns.test.ts has the same through the API): the new record
// is made and remembered before any record it replaces is deleted, so a name is never left bare.

const IP = "203.0.113.10";
const old: DnsRecord = { id: "7", name: "docs", type: "CNAME", value: "example.github.io", ttl: null, priority: null, proxied: null };
const want = { host: "docs.example.com", name: "docs", type: "A", value: IP } as const;

interface Script { create?: "ok" | "refuse"; remember?: "ok" | "fail"; delete?: "ok" | "fail" | ((id: string) => boolean) }

function setup(script: Script, zone = "example.com") {
  const calls: string[] = [];
  const adapter = {
    createRecord: async () => { calls.push("create"); if (script.create === "refuse") throw new DnsProviderError("rejected", "That address is blocked."); return { id: "42" } as DnsRecord; },
    deleteRecord: async (_zone: string, id: string) => {
      calls.push(`delete ${id}`);
      const fails = script.delete === "fail" || (typeof script.delete === "function" && script.delete(id));
      if (fails) throw new DnsProviderError("rejected", "The provider is busy.");
    },
  } as unknown as DnsAdapter;
  const db = { insert: (table: unknown) => ({ values: async () => { if (table !== domainDnsRecord) return; calls.push("remember"); if (script.remember === "fail") throw new Error("the database is down"); } }) };
  const env = { db, key: Buffer.alloc(32), config: {}, by: { kind: "user", userId: "usr_1", organisationId: "org_1" } as unknown as Principal, ip: null } as unknown as Env;
  const m = { conn: { id: "dns_1", provider: "digitalocean", name: "droplet" }, zone } as unknown as ZonePlan["m"];
  const items = (found: DnsRecord[]): Item[] => [{ want, exact: false, found }];
  const plan = (found: DnsRecord[]): ZonePlan => ({ m, adapter, items: items(found), error: null });
  return { calls, env, plan, adapter };
}
const ids = new Map([[want.host, "dom_1"]]);

describe("createRecords", () => {
  it("makes and remembers the new record, and only then deletes the one it replaces", async () => {
    const s = setup({});
    const out = await createRecords(s.env, [s.plan([old])], true, ids);
    expect(s.calls).toEqual(["create", "remember", "delete 7"]);
    expect(out).toMatchObject({ created: [{ name: want.host }], replaced: [{ was: ["CNAME example.github.io"] }], warning: null });
  });

  it("deletes nothing when the provider refuses the new record, so the name keeps what it had", async () => {
    const s = setup({ create: "refuse" });
    const out = await createRecords(s.env, [s.plan([old])], true, ids);
    expect(s.calls).toEqual(["create"]);
    expect(out.warning).toContain("That address is blocked.");
    expect(out).toMatchObject({ created: [], replaced: [] });
  });

  it("deletes the record it just made when it cannot remember it, and leaves the old ones", async () => {
    const s = setup({ remember: "fail" });
    const out = await createRecords(s.env, [s.plan([old])], true, ids);
    expect(s.calls).toEqual(["create", "remember", "delete 42"]);
    expect(out.warning).toContain("could not remember it, so it was deleted again");
    expect(out).toMatchObject({ created: [], replaced: [] });
  });

  it("names the record, with its provider id, when it cannot remember it and cannot delete it again", async () => {
    const s = setup({ remember: "fail", delete: "fail" });
    const out = await createRecords(s.env, [s.plan([old])], true, ids);
    expect(out.warning).toContain("could not be deleted again");
    expect(out.warning).toContain("record id 42");
  });

  it("reports a replaced record it could not delete, with its value, and that the new one is made", async () => {
    const s = setup({ delete: (id) => id === "7" });
    const out = await createRecords(s.env, [s.plan([old])], true, ids);
    expect(out.created).toHaveLength(1);
    expect(out.replaced).toEqual([]);
    expect(out.warning).toContain(`A ${IP} now`);
    expect(out.warning).toContain("CNAME example.github.io");
    expect(out.warning).toContain("The provider is busy.");
  });

  it("reports every zone it worked in, not only the first", async () => {
    const a = setup({}, "example.com");
    const b = setup({}, "example.org");
    const out = await createRecords(a.env, [a.plan([]), b.plan([])], false, ids);
    expect(out.zone).toBe("example.com, example.org");
    expect(out.provider).toBe("digitalocean");
  });
});
