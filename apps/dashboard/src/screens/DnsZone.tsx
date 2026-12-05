import { useState } from "react";
import { dnsMinTtl, dnsProviderNames, dnsRecordTypes, type DnsRecord } from "@onenomad/schema/entities/dns";
import { api, problemOf, useLoad, type Problem } from "../api.ts";
import { Link } from "../router.tsx";
import { Shell } from "../shell.tsx";
import { Dialog, Icon, Menu, ProblemNote, Skeleton, toast } from "../ui.tsx";
import { PlanDialog } from "./parts.tsx";

// One zone of a connected DNS provider: its records, read from the provider each time the page opens, and added, changed and deleted there at once. The values
// are checked by the server before the provider is called, and a refusal comes back in words. The apex NS, SOA and other types are shown and not edited.

const cols = "minmax(0, 1fr) 80px minmax(0, 2fr) 80px minmax(0, 1fr) 28px";
const hasPriority = (type: string): boolean => type === "MX" || type === "SRV";
const valueOf = (r: DnsRecord): string => (r.priority === null ? r.value : `${r.priority} ${r.value}`);

function RecordDialog({ zone, minTtl, existing, onClose, onSaved }: { zone: string; minTtl: number; existing?: DnsRecord; onClose: () => void; onSaved: () => void }) {
  const [type, setType] = useState(existing?.type ?? "A");
  const [name, setName] = useState(existing?.name ?? "");
  const [value, setValue] = useState(existing?.value ?? "");
  const [priority, setPriority] = useState(existing?.priority === null || existing === undefined ? "" : String(existing.priority));
  const [ttl, setTtl] = useState(existing?.ttl === null || existing === undefined ? "" : String(existing.ttl));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();

  const save = async () => {
    setBusy(true);
    setProblem(undefined);
    const body = { name: name.trim(), type: type as (typeof dnsRecordTypes)[number], value: value.trim(), ttl: ttl.trim() === "" ? null : Number(ttl), priority: hasPriority(type) && priority.trim() !== "" ? Number(priority) : null };
    try {
      if (existing) await api.dnsRecordsUpdate({ params: { zone, record: existing.id }, body });
      else await api.dnsRecordsAdd({ params: { zone }, body });
      toast(existing ? `${name.trim()} is changed.` : `${name.trim()} is added.`);
      onSaved();
    } catch (e) { setProblem(problemOf(e)); setBusy(false); }
  };
  const invalid = !name.trim() || !value.trim() || (ttl.trim() !== "" && !/^\d+$/.test(ttl.trim())) || (priority.trim() !== "" && !/^\d+$/.test(priority.trim()));

  return (
    <Dialog side title={existing ? "Edit Record" : "Add Record"} onClose={onClose} onSubmit={() => { if (!busy && !invalid) void save(); }}
      lede="Applied at the provider as soon as you save. The value is checked first, and nothing is sent when it is wrong."
      foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit" disabled={busy || invalid}>{busy ? "Saving…" : "Save"}</button></>}>
      {problem && <ProblemNote problem={problem} />}
      {existing?.usedBy && <div className="well-note well-note-solo"><Icon name="triangle-alert" className="icon-sm" />{existing.usedBy.hostname} is served by the app {existing.usedBy.app.name} in {existing.usedBy.project.name}. Changing this record can take its address away.</div>}
      <div className="field">
        <label className="label" htmlFor="rec-type">Type</label>
        <div className="select select-block"><select id="rec-type" value={type} onChange={(e) => setType(e.target.value)}>{dnsRecordTypes.map((t) => <option key={t} value={t}>{t}</option>)}</select></div>
      </div>
      <div className="field">
        <label className="label" htmlFor="rec-name">Name</label>
        <input className="input mono" id="rec-name" autoComplete="off" spellCheck={false} placeholder="@" value={name} onChange={(e) => setName(e.target.value)} />
        <span className="help"><span className="mono">@</span> is {zone} itself; <span className="mono">www</span> is www.{zone}; <span className="mono">*</span> is every other name.</span>
      </div>
      <div className="field">
        <label className="label" htmlFor="rec-value">Value</label>
        <input className="input mono" id="rec-value" autoComplete="off" spellCheck={false} value={value} onChange={(e) => setValue(e.target.value)} />
        <span className="help">{type === "A" ? "An IPv4 address." : type === "AAAA" ? "An IPv6 address." : type === "TXT" ? "The text, without quotes." : type === "SRV" ? "weight port target, for example 10 5060 sip.example.com." : type === "CAA" ? 'flags tag "value", for example 0 issue "letsencrypt.org".' : "A hostname, without a trailing dot."}</span>
      </div>
      {hasPriority(type) && (
        <div className="field"><label className="label" htmlFor="rec-priority">Priority</label><input className="input" id="rec-priority" inputMode="numeric" placeholder={type === "MX" ? "10" : "0"} value={priority} onChange={(e) => setPriority(e.target.value)} /></div>
      )}
      <div className="field">
        <label className="label" htmlFor="rec-ttl">TTL (seconds)</label>
        <input className="input" id="rec-ttl" inputMode="numeric" placeholder="Automatic" value={ttl} onChange={(e) => setTtl(e.target.value)} />
        <span className="help">Leave empty to let the provider choose. This provider takes {minTtl} seconds or more.</span>
      </div>
    </Dialog>
  );
}

export function DnsZone({ zone }: { zone: string }) {
  const list = useLoad((signal) => api.dnsRecordsList({ params: { zone }, signal }), [zone]);
  const [editing, setEditing] = useState<DnsRecord | "new" | null>(null);
  const [removing, setRemoving] = useState<DnsRecord | null>(null);
  const info = list.data?.zone;
  const minTtl = info ? dnsMinTtl[info.provider as keyof typeof dnsMinTtl] ?? 60 : 60;

  return (
    <Shell nav="DNS" title={zone}>
      <div className="page-head">
        <div>
          <Link className="ulink" to="/dns"><Icon name="arrow-left" className="icon-sm" /> DNS</Link>
          <h1 className="h1 mono">{zone}</h1>
          <p className="lede">{info ? `At ${dnsProviderNames[info.provider as keyof typeof dnsProviderNames] ?? info.provider}, through ${info.connection.name}. ` : ""}Changes are applied at the provider at once.</p>
        </div>
        <button className="btn btn-primary" type="button" onClick={() => setEditing("new")} disabled={!info?.writable}><Icon name="plus" />Add Record</button>
      </div>
      {list.error && <ProblemNote problem={list.error} className="mb-4" />}
      {info && !info.writable && <ProblemNote problem={{ message: `${zone} is read only: ${info.note ?? "the provider does not let this token change it."}` }} className="mb-4" />}
      {!list.data ? list.loading && <Skeleton rows={4} /> : list.data.items.length === 0 ? (
        <div className="empty">This zone has no records.</div>
      ) : (
        <div className="card">
          <div className="list-row list-head" style={{ gridTemplateColumns: cols }}><span>Name</span><span>Type</span><span>Value</span><span>TTL</span><span>Used by</span><span /></div>
          {list.data.items.map((r) => (
            <div className="list-row" key={r.id} style={{ gridTemplateColumns: cols }}>
              <span className="mono truncate" title={r.name}>{r.name}</span>
              <span title={r.readOnlyReason ?? undefined}>{r.type}{!r.editable && <span className="help"> read only</span>}</span>
              <span className="mono truncate" title={valueOf(r)}>{valueOf(r)}{r.proxied && <span className="help"> proxied</span>}</span>
              <span className="fg-2">{r.ttl ?? "Auto"}</span>
              {r.usedBy ? <span className="truncate" title={r.usedBy.hostname}>{r.usedBy.app.name} <span className="fg-2">({r.usedBy.project.name})</span></span> : <span className="fg-2">None</span>}
              {r.editable ? (
                <Menu label={`Actions for ${r.type} ${r.name}`} items={[
                  { label: "Edit", icon: "settings", onSelect: () => setEditing(r) },
                  { label: "Delete", icon: "trash-2", onSelect: () => setRemoving(r), danger: true },
                ]} />
              ) : <span />}
            </div>
          ))}
        </div>
      )}
      {editing && <RecordDialog zone={zone} minTtl={minTtl} existing={editing === "new" ? undefined : editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); list.reload(); }} />}
      {removing && (
        <PlanDialog title="Delete Record" danger submitLabel="Delete Record" busyLabel="Deleting…" onClose={() => setRemoving(null)}
          lede={<>The {removing.type} record <span className="mono">{removing.name}</span> is deleted at the provider at once.</>}
          plan={(signal) => api.dnsRecordsRemove({ params: { zone, record: removing.id }, dryRun: true, signal })}
          run={async () => { await api.dnsRecordsRemove({ params: { zone, record: removing.id } }); toast(`${removing.name} is deleted.`); setRemoving(null); list.reload(); }} />
      )}
    </Shell>
  );
}
