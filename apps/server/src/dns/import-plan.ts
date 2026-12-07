import { dnsMinTtl, dnsProviderLabel, type DnsProvider } from "@onenomad/schema/entities/dns";
import type { DnsRecord } from "./adapter.ts";
import { checkRecord, readOnlyReason, type Checked } from "./validate.ts";
import type { BadLine, ParsedRecord, SkippedLine } from "./zonefile.ts";

// What importing a zone file would do to a zone (task 12.4), worked out from the file and the records the zone holds now, before any provider call. Pure.
// Every record is checked as 12.2 checks one, and against the zone as it will be after the import (a CNAME beside another record of its name is refused).

export interface PlanItem {
  line: number;
  action: "add" | "change" | "leave";
  record: Checked;
  /** The record at the provider that is changed, or that already says the same. */
  existing: DnsRecord | null;
  /** What was adjusted, for example a TTL raised to the provider's lowest. */
  notes: string[];
}
export interface ImportPlan { items: PlanItem[]; skipped: SkippedLine[]; bad: BadLine[] }

/** A, AAAA, CNAME and ALIAS at one name: when the zone and the file each have just one, the file's value replaces the zone's. Other types may hold several values, so a new one is added. */
const replaceable = new Set(["A", "AAAA", "CNAME", "ALIAS"]);
const lowerTypes = new Set(["A", "AAAA", "CNAME", "MX", "NS", "SRV", "ALIAS"]);
const same = (a: { type: string; value: string; priority: number | null }, b: { type: string; value: string; priority: number | null }): boolean =>
  a.type === b.type && a.priority === b.priority && (lowerTypes.has(a.type) ? a.value.toLowerCase() === b.value.toLowerCase() : a.value === b.value);

export function planImport(zone: string, provider: DnsProvider, parsed: readonly ParsedRecord[], skipped: readonly SkippedLine[], existing: readonly DnsRecord[]): ImportPlan {
  const plan: ImportPlan = { items: [], skipped: [...skipped], bad: [] };
  const min = dnsMinTtl[provider];
  const editable = existing.filter((r) => readOnlyReason(r) === null);

  // Each record as 12.2 would take it: normalised, with its own problems (a bad value is reported at its line).
  const seen = new Map<string, number>();
  const records: { line: number; record: Checked; notes: string[] }[] = [];
  for (const p of parsed) {
    const notes: string[] = [];
    let ttl = p.ttl;
    if (ttl !== null && ttl < min && !(provider === "cloudflare" && ttl === 1)) { notes.push(`TTL raised from ${ttl} to ${min}, the lowest ${dnsProviderLabel(provider)} takes.`); ttl = min; }
    const { record, issues } = checkRecord(zone, provider, { name: p.name, type: p.type, value: p.value, ttl, priority: p.priority }, []);
    // An ALIAS the provider cannot hold (only Porkbun has the type), or with a bad value, is skipped with the reason: it never refuses the whole import.
    if (issues.length && record.type === "ALIAS") { plan.skipped.push({ line: p.line, text: `${p.type} ${p.name} ${p.value}`, why: issues.map((i) => i.message).join(" ") }); continue; }
    for (const i of issues) plan.bad.push({ line: p.line, message: i.message });
    const key = `${record.name} ${record.type} ${record.value.toLowerCase()} ${record.priority ?? ""}`;
    const first = seen.get(key);
    if (first !== undefined) { plan.skipped.push({ line: p.line, text: `${p.type} ${p.name} ${p.value}`, why: `The same record as line ${first}.` }); continue; }
    seen.set(key, p.line);
    records.push({ line: p.line, record, notes });
  }

  // Leave alone what is there; change where one value replaces one; add the rest.
  const taken = new Set<string>();
  const items: PlanItem[] = records.map((r) => {
    const match = editable.find((e) => !taken.has(e.id) && e.name === r.record.name && same({ type: e.type, value: e.value, priority: e.priority }, r.record));
    if (match) taken.add(match.id);
    return { line: r.line, action: match ? "leave" : "add", record: r.record, existing: match ?? null, notes: r.notes };
  });
  for (const item of items.filter((i) => i.action === "add" && replaceable.has(i.record.type))) {
    const at = (r: { name: string; type: string }) => r.name === item.record.name && r.type === item.record.type;
    const there = editable.filter((e) => at(e) && !taken.has(e.id));
    if (items.filter((i) => at(i.record) && i.action !== "leave").length === 1 && there.length === 1 && !items.some((i) => i.action === "leave" && at(i.record))) {
      item.action = "change";
      item.existing = there[0]!;
      taken.add(there[0]!.id);
    }
  }

  // The zone as it will be: the records it holds (a changed one as changed) and the ones to add. Each record is checked against the others.
  const after = [
    ...existing.filter((e) => !items.some((i) => i.action === "change" && i.existing === e)).map((e) => ({ key: e.id, rec: e })),
    ...items.filter((i) => i.action !== "leave").map((i) => ({ key: `line ${i.line}`, rec: { id: `line ${i.line}`, ...i.record, proxied: null } as DnsRecord })),
  ];
  // ALIAS lines go first: one that clashes is skipped with the reason and taken out of the zone as it will be (a change leaves the old ALIAS in place), so
  // it never refuses the import and the other lines are checked without it.
  const dropped = new Set<PlanItem>();
  for (const i of [...items].sort((a, b) => Number(b.record.type === "ALIAS") - Number(a.record.type === "ALIAS"))) {
    const own = i.action === "leave" ? i.existing!.id : `line ${i.line}`;
    const { clash } = checkRecord(zone, provider, i.record, after.filter((a) => a.key !== own).map((a) => a.rec));
    if (!clash) continue;
    if (i.record.type !== "ALIAS") { plan.bad.push({ line: i.line, message: clash }); continue; }
    dropped.add(i);
    plan.skipped.push({ line: i.line, text: `ALIAS ${i.record.name} ${i.record.value}`, why: clash });
    if (i.action !== "leave") after.splice(after.findIndex((a) => a.key === own), 1, ...(i.existing ? [{ key: i.existing.id, rec: i.existing }] : []));
  }
  plan.items = items.filter((i) => !dropped.has(i));
  plan.bad.sort((a, b) => a.line - b.line);
  plan.skipped.sort((a, b) => a.line - b.line);
  return plan;
}
