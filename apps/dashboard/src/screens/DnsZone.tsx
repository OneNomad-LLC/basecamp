import { useRef, useState } from "react";
import { dnsMinTtl, dnsProviderLabel, dnsRecordTypes, type DnsNotSeen, type DnsProvider, type DnsRecord } from "@onenomad/schema/entities/dns";
import { api, problemOf, useLoad, type Problem } from "../api.ts";
import { Link } from "../router.tsx";
import { Shell } from "../shell.tsx";
import { Dialog, Icon, Learn, Menu, ProblemNote, Skeleton, toast } from "../ui.tsx";
import { SwitchNameserversDialog } from "./DnsMove.tsx";
import { PlanDialog } from "./parts.tsx";

// One zone of a connected DNS provider: its records, read from the provider each time the page opens, and added, changed and deleted there at once. The values
// are checked by the server before the provider is called, and a refusal comes back in words. The apex NS, SOA and other types are shown and not edited.

const cols = "minmax(0, 1fr) 80px minmax(0, 2fr) 80px minmax(0, 1fr) 28px";
const hasPriority = (type: string): boolean => type === "MX" || type === "SRV";
const valueOf = (r: DnsRecord): string => (r.priority === null ? r.value : `${r.priority} ${r.value}`);

function RecordDialog({ zone, provider, minTtl, existing, onClose, onSaved }: { zone: string; provider: string; minTtl: number; existing?: DnsRecord; onClose: () => void; onSaved: (notSeen: DnsNotSeen | null) => void }) {
  // Only Porkbun has ALIAS records; the others refuse the type.
  const types = dnsRecordTypes.filter((t) => t !== "ALIAS" || provider === "porkbun");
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
      const res = existing ? await api.dnsRecordsUpdate({ params: { zone, record: existing.id }, body }) : await api.dnsRecordsAdd({ params: { zone }, body });
      toast(existing ? `${name.trim()} is changed.` : `${name.trim()} is added.`);
      onSaved(res.notSeen);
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
        <div className="select select-block"><select id="rec-type" value={type} onChange={(e) => setType(e.target.value)}>{types.map((t) => <option key={t} value={t}>{t}</option>)}</select></div>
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

/** Step one of an import: the zone file pasted or chosen. Step two (the plan, then Apply) is a PlanDialog. */
function ImportDialog({ zone, onClose, onReview }: { zone: string; onClose: () => void; onReview: (text: string) => void }) {
  const [text, setText] = useState("");
  const [problem, setProblem] = useState<Problem>();
  const input = useRef<HTMLInputElement>(null);
  const pick = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    try { setText(await file.text()); setProblem(undefined); } catch (e) { setProblem(problemOf(e)); }
  };
  return (
    <Dialog title="Import Zone File" onClose={onClose} onSubmit={() => { if (text.trim()) onReview(text); }}
      lede={<>Paste or choose a BIND zone file, such as a Vercel or Cloudflare export, to bring its records into <span className="mono">{zone}</span>. You see what would be added, changed and left alone before anything is sent.</>}
      foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit" disabled={!text.trim()}>Review</button></>}>
      {problem && <ProblemNote problem={problem} />}
      <div className="field">
        <div className="btn-row">
          <label className="label" htmlFor="zone-file">Zone file</label>
          <input className="sr-file" ref={input} type="file" tabIndex={-1} aria-label="Choose a zone file" onChange={(e) => void pick(e.target.files)} />
          <button className="btn" type="button" onClick={() => input.current?.click()}><Icon name="upload" />Choose File</button>
        </div>
        <textarea className="textarea mono" id="zone-file" rows={12} autoComplete="off" spellCheck={false} placeholder={`$ORIGIN ${zone}.\n@ 3600 IN A 203.0.113.10\nwww 3600 IN CNAME ${zone}.`} value={text} onChange={(e) => setText(e.target.value)} />
        <span className="help">The apex SOA and NS records are skipped. Names are relative to {zone}.</span>
      </div>
    </Dialog>
  );
}

export function DnsZone({ zone }: { zone: string }) {
  const list = useLoad((signal) => api.dnsRecordsList({ params: { zone }, signal }), [zone]);
  const [editing, setEditing] = useState<DnsRecord | "new" | null>(null);
  const [removing, setRemoving] = useState<DnsRecord | null>(null);
  const [importing, setImporting] = useState(false);
  /** The zone file's text once chosen: its plan is shown, then Apply. */
  const [review, setReview] = useState<string | null>(null);
  /** Switching the nameservers to this zone's provider: offered after a change that is not seen (with its message), or from the served-elsewhere note. */
  const [switching, setSwitching] = useState<{ message?: string } | null>(null);
  const saved = (n: DnsNotSeen | null) => { if (n?.canSwitch) setSwitching({ message: n.message }); else if (n) toast(n.message); };
  const info = list.data?.zone;
  const minTtl = info ? dnsMinTtl[info.provider as DnsProvider] ?? 60 : 60;
  const [exporting, setExporting] = useState(false);
  const [exportProblem, setExportProblem] = useState<Problem>();
  /** Downloads the zone's records, read from the provider now, as `<zone>.zone`. */
  const download = async () => {
    setExporting(true);
    setExportProblem(undefined);
    try {
      const res = await api.dnsZoneExport({ params: { zone } });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([res.zoneFile], { type: "text/plain" }));
      a.download = `${zone}.zone`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 0);
    } catch (e) { setExportProblem(problemOf(e)); }
    setExporting(false);
  };

  return (
    <Shell nav="DNS" title={zone}>
      <div className="page-head">
        <div>
          <Link className="ulink" to="/dns"><Icon name="arrow-left" className="icon-sm" /> DNS</Link>
          <h1 className="h1 mono">{zone}</h1>
          <p className="lede">{info ? `At ${dnsProviderLabel(info.provider)}, through ${info.connection.name}. ` : ""}Changes are applied at the provider at once. <Learn topic="dnsRecords" /></p>
        </div>
        <div className="btn-row">
          <button className="btn" type="button" onClick={() => void download()} disabled={!info || exporting}><Icon name="download" />{exporting ? "Exporting…" : "Export Zone File"}</button>
          <button className="btn" type="button" onClick={() => setImporting(true)} disabled={!info?.writable}><Icon name="upload" />Import Zone File</button>
          <button className="btn btn-primary" type="button" onClick={() => setEditing("new")} disabled={!info?.writable}><Icon name="plus" />Add Record</button>
        </div>
      </div>
      {list.error && <ProblemNote problem={list.error} className="mb-4" />}
      {exportProblem && <ProblemNote problem={exportProblem} className="mb-4" />}
      {info?.writable && info.servedElsewhere && (
        <div className="well-note well-note-solo mb-4"><Icon name="triangle-alert" className="icon-sm" /><span>{info.note} <button className="link-btn ulink" type="button" onClick={() => setSwitching({})}>Point the nameservers to {dnsProviderLabel(info.provider)}</button></span></div>
      )}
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
      {editing && <RecordDialog zone={zone} provider={info?.provider ?? ""} minTtl={minTtl} existing={editing === "new" ? undefined : editing} onClose={() => setEditing(null)} onSaved={(n) => { setEditing(null); list.reload(); saved(n); }} />}
      {importing && <ImportDialog zone={zone} onClose={() => setImporting(false)} onReview={(text) => { setImporting(false); setReview(text); }} />}
      {review !== null && (
        <PlanDialog title="Import Zone File" submitLabel="Apply" busyLabel="Importing…" onClose={() => setReview(null)}
          lede={<>What importing this file into <span className="mono">{zone}</span> would do. Nothing is sent until you apply.</>}
          plan={(signal) => api.dnsZoneImport({ params: { zone }, body: { zoneFile: review }, dryRun: true, signal })}
          run={async () => {
            const res = await api.dnsZoneImport({ params: { zone }, body: { zoneFile: review } });
            list.reload();
            if (res.failed > 0) throw new Error(`${res.failed} of the records could not be imported, the rest were. ${res.results.filter((r) => !r.ok).map((r) => `Line ${r.line} (${r.type} ${r.name}): ${r.error}`).join(" ")}`);
            toast(`Imported: ${res.added} added, ${res.changed} changed, ${res.left} already there.`);
            setReview(null);
            saved(res.notSeen);
          }} />
      )}
      {switching && info && (
        <SwitchNameserversDialog zone={zone} to={{ name: info.connection.name, provider: info.provider }} message={switching.message} onClose={() => setSwitching(null)} onDone={() => { setSwitching(null); list.reload(); }} />
      )}
      {removing && (
        <PlanDialog title="Delete Record" danger submitLabel="Delete Record" busyLabel="Deleting…" onClose={() => setRemoving(null)}
          lede={<>The {removing.type} record <span className="mono">{removing.name}</span> is deleted at the provider at once.</>}
          plan={(signal) => api.dnsRecordsRemove({ params: { zone, record: removing.id }, dryRun: true, signal })}
          run={async () => { await api.dnsRecordsRemove({ params: { zone, record: removing.id } }); toast(`${removing.name} is deleted.`); setRemoving(null); list.reload(); }} />
      )}
    </Shell>
  );
}
