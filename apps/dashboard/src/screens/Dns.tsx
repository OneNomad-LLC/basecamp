import { useRef, useState } from "react";
import { dnsProviderLabel, type DnsConnection, type DnsZone } from "@onenomad/schema/entities/dns";
import { api, useLoad } from "../api.ts";
import { Link } from "../router.tsx";
import { Shell } from "../shell.tsx";
import { Icon, Learn, Menu, ProblemNote, Skeleton } from "../ui.tsx";
import { ChooseConnectionDialog, CopyPlanDialog, MovePlanDialog, NameserverCell, NewZoneDialog, SwitchNameserversDialog, useNameservers } from "./DnsMove.tsx";

// DNS: the zones of every connected provider, with whose they are and who answers for them. A zone opens its records (DnsZone.tsx); its menu copies it to
// another connection, moves its DNS there, or points its nameservers at its own provider (DnsMove.tsx).

const cols = "minmax(0, 1.2fr) minmax(0, 0.7fr) minmax(0, 0.7fr) minmax(0, 1.2fr) minmax(0, 1.6fr) 28px";
// A copy names its source only when that zone is the live one: otherwise the server picks the provider that answers, or refuses an old copy.
const liveSource = (z: DnsZone): string | undefined => (z.servedElsewhere ? undefined : z.connection.name);
type Step = { kind: "copy" | "move"; zone: DnsZone; to?: DnsConnection } | { kind: "switch"; zone: DnsZone; message?: string } | { kind: "new" };

export function Dns() {
  // The list is what each connection reached when last checked; Refresh asks the providers now.
  const refresh = useRef(false);
  const zones = useLoad((signal) => { const asked = refresh.current; refresh.current = false; return api.dnsZonesList({ ...(asked && { query: { refresh: true } }), signal }); }, []);
  const connections = useLoad((signal) => api.dnsConnectionsList({ signal }), []);
  const [version, setVersion] = useState(0);
  const nameservers = useNameservers([...new Set(zones.data?.items.map((z) => z.name) ?? [])], version);
  const [step, setStep] = useState<Step | null>(null);
  const all = connections.data?.items ?? [];
  const done = () => { setStep(null); refresh.current = true; zones.reload(); connections.reload(); setVersion((v) => v + 1); };

  return (
    <Shell nav="DNS" title="DNS">
      <div className="page-head">
        <div><h1 className="h1">DNS</h1><p className="lede">The zones of the DNS providers connected in Settings. Basecamp reads and changes them through each provider's API, and switches a domain's nameservers at Porkbun when it is registered there. <Learn topic="dns" /></p></div>
        <div className="btn-row">
          <button className="btn" type="button" disabled={zones.loading} onClick={() => { refresh.current = true; zones.reload(); setVersion((v) => v + 1); }}><Icon name="refresh-cw" />Refresh</button>
          <Link className="btn" to="/settings"><Icon name="settings" />Connections</Link>
          <button className="btn btn-primary" type="button" disabled={!connections.data} onClick={() => setStep({ kind: "new" })}><Icon name="plus" />New Zone</button>
        </div>
      </div>
      {zones.error && <ProblemNote problem={zones.error} className="mb-4" />}
      {zones.data?.problems.map((p) => <ProblemNote key={p.connection} problem={{ message: `${p.connection}: ${p.error}` }} className="mb-4" />)}
      {!zones.data ? zones.loading && <Skeleton rows={3} /> : zones.data.items.length === 0 ? (
        <div className="empty">No zones. Connect a provider in <Link to="/settings">Settings</Link>, or check that its token reaches a zone.</div>
      ) : (
        <div className="card">
          <div className="list-row list-head" style={{ gridTemplateColumns: cols }}><span>Zone</span><span>Provider</span><span>Connection</span><span>Access</span><span>Nameservers</span><span /></div>
          {zones.data.items.map((z) => (
            <div className="list-row" key={`${z.connection.id} ${z.name}`} style={{ gridTemplateColumns: cols }}>
              <Link className="mono ulink truncate" to={`/dns/${z.name}`}>{z.name}</Link>
              <span>{dnsProviderLabel(z.provider)}</span>
              <span className="fg-2">{z.connection.name}</span>
              {z.servedElsewhere ? <span className="row gap-2"><Icon name="triangle-alert" className="icon-sm" /><span className="truncate" title={z.servedElsewhere}>Served elsewhere: {z.servedElsewhere}</span></span>
                : z.writable ? <span className="fg-2">Read and write</span> : <span className="row gap-2"><Icon name="circle-alert" className="icon-sm" /><span>{z.note ?? "Read only"}</span></span>}
              <NameserverCell ns={nameservers[z.name]} />
              <Menu label={`Actions for ${z.name} at ${z.connection.name}`} items={[
                { label: "Copy to…", icon: "copy", onSelect: () => setStep({ kind: "copy", zone: z }), disabled: !connections.data },
                { label: "Move DNS to…", icon: "arrow-up-right", onSelect: () => setStep({ kind: "move", zone: z }), disabled: !connections.data },
                ...(z.servedElsewhere && z.writable ? [{ label: `Point Nameservers to ${dnsProviderLabel(z.provider)}`, icon: "refresh-cw", onSelect: () => setStep({ kind: "switch", zone: z }) }] : []),
              ]} />
            </div>
          ))}
        </div>
      )}
      {connections.error && <ProblemNote problem={connections.error} className="mt-4" />}
      {step?.kind === "new" && <NewZoneDialog connections={all} onClose={() => setStep(null)} onDone={done} />}
      {(step?.kind === "copy" || step?.kind === "move") && !step.to && (
        <ChooseConnectionDialog title={step.kind === "copy" ? "Copy Zone" : "Move DNS"} zone={step.zone.name} from={step.zone.connection.name} connections={all} onClose={() => setStep(null)}
          lede={step.kind === "copy" ? `Copy the records of ${step.zone.name} from ${step.zone.connection.name} to another connection. You see the plan before anything is sent.` : `Copy ${step.zone.name} to another connection, then point its nameservers there. You see the plan before anything is sent.`}
          onPick={(to) => setStep({ ...step, to })} />
      )}
      {step?.kind === "copy" && step.to && (
        <CopyPlanDialog zone={step.zone.name} from={liveSource(step.zone)} to={step.to} onClose={() => setStep(null)}
          onDone={(n) => { done(); if (n?.canSwitch) setStep({ kind: "switch", zone: { ...step.zone, connection: n.connection, provider: n.provider }, message: n.message }); }} />
      )}
      {step?.kind === "move" && step.to && <MovePlanDialog zone={step.zone.name} from={liveSource(step.zone)} to={step.to} onClose={() => setStep(null)} onDone={done} />}
      {step?.kind === "switch" && <SwitchNameserversDialog zone={step.zone.name} to={{ name: step.zone.connection.name, provider: step.zone.provider }} message={step.message} onClose={() => setStep(null)} onDone={done} />}
    </Shell>
  );
}
