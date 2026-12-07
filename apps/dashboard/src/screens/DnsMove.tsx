import { useEffect, useState } from "react";
import { dnsProviderLabel, type DnsConnection, type DnsNameservers, type DnsNotSeen } from "@onenomad/schema/entities/dns";
import type { DryRunPlan } from "@onenomad/schema/routes/define";
import { api, problemOf, type Problem } from "../api.ts";
import { Dialog, Icon, ProblemNote, toast } from "../ui.tsx";
import { PlanDialog } from "./parts.tsx";

// Moving a domain's DNS from the dashboard: a zone made at DigitalOcean, copied to another connection, its nameservers shown and switched at the registrar,
// and the move that does both. Every change is planned first (PlanDialog); errors are shown with ProblemNote.

const hosts = (ns: readonly string[] | null): string => (ns === null ? "unknown" : ns.length ? ns.join(", ") : "none");
const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x) => b.includes(x));
type Found = DnsNameservers | Problem;

/** Each zone's nameservers, asked one zone at a time: each asks the registrar twice, and Porkbun limits the pace. */
export function useNameservers(zones: readonly string[], version: number): Record<string, Found> {
  const [found, setFound] = useState<Record<string, Found>>({});
  const key = zones.join(" ");
  useEffect(() => {
    const names = key ? key.split(" ") : [];
    const ctl = new AbortController();
    setFound({});
    void (async () => {
      for (const zone of names) {
        try {
          const ns = await api.dnsNameserversGet({ params: { zone }, signal: ctl.signal });
          setFound((f) => ({ ...f, [zone]: ns }));
        } catch (e) {
          if (ctl.signal.aborted) return;
          setFound((f) => ({ ...f, [zone]: problemOf(e) }));
        }
      }
    })();
    return () => ctl.abort();
  }, [key, version]);
  return found;
}

/** Who answers for the zone, and what the registrar has. */
export function NameserverCell({ ns }: { ns: Found | undefined }) {
  if (!ns) return <span className="fg-2">Checking…</span>;
  if (!("zone" in ns)) return <span className="row gap-2" title={ns.message}><Icon name="circle-alert" className="icon-sm" /><span className="truncate">Could not check</span></span>;
  const by = ns.providers.find((p) => p.answering);
  const reg = ns.registrar;
  const spreading = reg?.nameservers && ns.answering && !sameSet(reg.nameservers, ns.answering);
  const registrar = !reg ? "Registrar not connected" : reg.error ? `Registrar: ${reg.error}` : `Registrar: ${hosts(reg.nameservers)}${spreading ? " (still spreading)" : ""}${reg.dnssec ? ", DNSSEC on" : ""}`;
  return (
    <div className="truncate" title={`Answering: ${hosts(ns.answering)}\n${registrar}`}>
      <div className="truncate">{by ? `${dnsProviderLabel(by.provider)} (${by.connection.name})` : hosts(ns.answering)}</div>
      <div className="help truncate">{registrar}</div>
    </div>
  );
}

/** The plan for switching a zone's nameservers to a connection's provider, then the switch. Shown after a write that is not seen, with Keep Them to say no. */
export function SwitchNameserversDialog({ zone, to, message, onClose, onDone }: { zone: string; to: { name: string; provider: string }; message?: string; onClose: () => void; onDone: () => void }) {
  const label = `${dnsProviderLabel(to.provider)} (${to.name})`;
  return (
    <PlanDialog title="Switch Nameservers" submitLabel="Switch Nameservers" busyLabel="Switching…" cancelLabel={message ? "Keep Them" : "Cancel"} onClose={onClose}
      lede={<>{message ? `${message} ` : ""}Switching sets the nameservers of <span className="mono">{zone}</span> at its registrar to {label}'s. Resolvers follow within hours.</>}
      plan={(signal) => api.dnsNameserversSet({ params: { zone }, body: { to: to.name }, dryRun: true, signal })}
      run={async () => {
        const r = await api.dnsNameserversSet({ params: { zone }, body: { to: to.name } });
        toast(r.changed ? `${zone} now points to ${label}.` : `${zone} already pointed to ${label}.`);
        onDone();
      }} />
  );
}

/** Step one of a copy or move: the connection to take the zone. */
export function ChooseConnectionDialog({ title, lede, zone, from, connections, onClose, onPick }: {
  title: string; lede: string; zone: string; from: string; connections: readonly DnsConnection[]; onClose: () => void; onPick: (to: DnsConnection) => void;
}) {
  // A connection that has the zone already, or one whose provider makes zones through its API (DigitalOcean).
  const options = connections.filter((c) => c.name !== from && (c.provider === "digitalocean" || c.zones.some((z) => z.name === zone && z.writable)));
  const [to, setTo] = useState(options[0]?.name ?? "");
  const picked = options.find((c) => c.name === to);
  return (
    <Dialog title={title} lede={lede} onClose={onClose} onSubmit={() => { if (picked) onPick(picked); }}
      foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit" disabled={!picked}>Review</button></>}>
      {options.length === 0 ? <ProblemNote problem={{ message: `No other connection can take ${zone}.`, hint: "Connect DigitalOcean in Settings: Basecamp makes the zone there. Porkbun has a zone only for a domain registered there, and Cloudflare zones are made at Cloudflare." }} /> : (
        <div className="field">
          <label className="label" htmlFor="dns-to">To</label>
          <div className="select select-block"><select id="dns-to" value={to} onChange={(e) => setTo(e.target.value)}>{options.map((c) => <option key={c.id} value={c.name}>{dnsProviderLabel(c.provider)} ({c.name}){c.zones.some((z) => z.name === zone) ? "" : ", zone made there"}</option>)}</select></div>
        </div>
      )}
    </Dialog>
  );
}

/** The copy's plan, then the copy. A failed record is said with the rest copied; `onDone` gets whether the copy is seen. */
export function CopyPlanDialog({ zone, from, to, onClose, onDone }: { zone: string; from?: string; to: DnsConnection; onClose: () => void; onDone: (notSeen: DnsNotSeen | null) => void }) {
  const body = { to: to.name, ...(from && { from }) };
  return (
    <PlanDialog title="Copy Zone" submitLabel="Copy" busyLabel="Copying…" onClose={onClose}
      lede={<>What copying <span className="mono">{zone}</span> from {from ?? "the connection that answers for it"} to {dnsProviderLabel(to.provider)} ({to.name}) would do. Records are added or changed there, never deleted. Nothing is sent until you copy.</>}
      plan={(signal) => api.dnsZoneCopy({ params: { zone }, body, dryRun: true, signal })}
      run={async () => {
        const r = await api.dnsZoneCopy({ params: { zone }, body });
        if (r.failed > 0) throw new Error(`${r.failed} of the records could not be copied, the rest were. ${r.results.filter((x) => !x.ok).map((x) => `${x.type} ${x.name}: ${x.error}`).join(" ")}`);
        toast(`Copied: ${r.added} added, ${r.changed} changed, ${r.left} already there.`);
        onDone(r.notSeen);
      }} />
  );
}

/** The whole move planned in one: refused first when the nameservers cannot be switched, then the copy's plan and the switch's. */
async function movePlan(zone: string, from: string | undefined, to: DnsConnection, signal: AbortSignal): Promise<DryRunPlan> {
  const s = await api.dnsNameserversGet({ params: { zone }, signal });
  if (!s.registrar) throw new Error(`No connected registrar lists ${zone}, so Basecamp cannot switch its nameservers. Copy the zone instead, and set the nameservers where the domain is registered.`);
  if (s.registrar.error) throw new Error(`${s.registrar.connection.name} could not be asked about ${zone}: ${s.registrar.error}`);
  if (s.registrar.dnssec) throw new Error(`DNSSEC is on for ${zone} at ${s.registrar.connection.name}. Turn it off at the registrar first (remove the DS records), wait a day, then move.`);
  const copy = await api.dnsZoneCopy({ params: { zone }, body: { to: to.name, ...(from && { from }) }, dryRun: true, signal });
  const target = s.providers.find((p) => p.connection.id === to.id);
  // Until the copy has made the zone at the target, the server cannot plan the switch, so it is said from the nameservers read above.
  const ns = target?.holdsZone ? await api.dnsNameserversSet({ params: { zone }, body: { to: to.name }, dryRun: true, signal }) : null;
  return {
    dryRun: true,
    summary: `${copy.summary} ${ns ? ns.summary : `Then would set the nameservers at ${s.registrar.connection.name} from ${hosts(s.registrar.nameservers)} to ${hosts(target?.nameservers ?? [])}.`}`,
    wouldDo: [...copy.wouldDo, ...(ns ? ns.wouldDo : [{ action: "set nameservers", target: zone }])],
    warnings: [...copy.warnings, ...(ns ? ns.warnings : ["Resolvers follow within hours, and some keep the old nameservers for up to two days: the old zone is left as it is."])],
  };
}

export function MovePlanDialog({ zone, from, to, onClose, onDone }: { zone: string; from?: string; to: DnsConnection; onClose: () => void; onDone: () => void }) {
  const label = `${dnsProviderLabel(to.provider)} (${to.name})`;
  return (
    <PlanDialog title="Move DNS" submitLabel="Move DNS" busyLabel="Moving…" onClose={onClose}
      lede={<>Copies <span className="mono">{zone}</span> to {label}, then points its nameservers there at the registrar. Nothing is sent until you move.</>}
      plan={(signal) => movePlan(zone, from, to, signal)}
      run={async () => {
        const r = await api.dnsZoneCopy({ params: { zone }, body: { to: to.name, ...(from && { from }) } });
        if (r.failed > 0) throw new Error(`${r.failed} of the records could not be copied, so the nameservers were left as they are. ${r.results.filter((x) => !x.ok).map((x) => `${x.type} ${x.name}: ${x.error}`).join(" ")}`);
        await api.dnsNameserversSet({ params: { zone }, body: { to: to.name } });
        toast(`${zone} is moving to ${label}. Resolvers follow within hours.`);
        onDone();
      }} />
  );
}

/** A new, empty zone at a DigitalOcean connection. */
export function NewZoneDialog({ connections, onClose, onDone }: { connections: readonly DnsConnection[]; onClose: () => void; onDone: () => void }) {
  const options = connections.filter((c) => c.provider === "digitalocean");
  const [connection, setConnection] = useState(options[0]?.name ?? "");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const save = async () => {
    setBusy(true);
    setProblem(undefined);
    try {
      const z = await api.dnsZonesCreate({ params: { connection }, body: { name: name.trim() } });
      toast(`${z.name} is made at ${dnsProviderLabel(z.provider)}. It answers nothing until the nameservers point there.`);
      onDone();
    } catch (e) { setProblem(problemOf(e)); setBusy(false); }
  };
  return (
    <Dialog title="New Zone" onClose={onClose} onSubmit={() => { if (!busy && connection && name.trim()) void save(); }}
      lede="Makes an empty zone at DigitalOcean, ready for records before the domain's nameservers point there. Copy to… and Move DNS to… make the zone themselves."
      foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit" disabled={busy || !connection || !name.trim()}>{busy ? "Making…" : "Make Zone"}</button></>}>
      {problem && <ProblemNote problem={problem} />}
      {options.length === 0 ? <ProblemNote problem={{ message: "No DigitalOcean connection.", hint: "Connect DigitalOcean in Settings. Porkbun has a zone only for a domain registered there, and Cloudflare zones are made at Cloudflare." }} /> : (
        <>
          <div className="field">
            <label className="label" htmlFor="zone-connection">Connection</label>
            <div className="select select-block"><select id="zone-connection" value={connection} onChange={(e) => setConnection(e.target.value)}>{options.map((c) => <option key={c.id} value={c.name}>{c.name}</option>)}</select></div>
          </div>
          <div className="field">
            <label className="label" htmlFor="zone-name">Domain</label>
            <input className="input mono" id="zone-name" autoComplete="off" spellCheck={false} placeholder="example.com" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
        </>
      )}
    </Dialog>
  );
}
