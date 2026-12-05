import { dnsProviderNames } from "@onenomad/schema/entities/dns";
import { api, useLoad } from "../api.ts";
import { Link } from "../router.tsx";
import { Shell } from "../shell.tsx";
import { Icon, ProblemNote, Skeleton } from "../ui.tsx";

// DNS: the zones of every connected provider, with whose they are. A zone opens its records (DnsZone.tsx).

export function Dns() {
  const zones = useLoad((signal) => api.dnsZonesList({ signal }), []);
  return (
    <Shell nav="DNS" title="DNS">
      <div className="page-head">
        <div><h1 className="h1">DNS</h1><p className="lede">The zones of the DNS providers connected in Settings. Basecamp reads and changes them through each provider's API.</p></div>
        <Link className="btn" to="/settings"><Icon name="settings" />Connections</Link>
      </div>
      {zones.error && <ProblemNote problem={zones.error} className="mb-4" />}
      {zones.data?.problems.map((p) => <ProblemNote key={p.connection} problem={{ message: `${p.connection}: ${p.error}` }} className="mb-4" />)}
      {!zones.data ? zones.loading && <Skeleton rows={3} /> : zones.data.items.length === 0 ? (
        <div className="empty">No zones. Connect a provider in <Link to="/settings">Settings</Link>, or check that its token reaches a zone.</div>
      ) : (
        <div className="card">
          <div className="list-row list-head" style={{ gridTemplateColumns: "minmax(0, 1.4fr) minmax(0, 0.8fr) minmax(0, 0.8fr) minmax(0, 1.6fr)" }}><span>Zone</span><span>Provider</span><span>Connection</span><span>Access</span></div>
          {zones.data.items.map((z) => (
            <div className="list-row" key={z.name} style={{ gridTemplateColumns: "minmax(0, 1.4fr) minmax(0, 0.8fr) minmax(0, 0.8fr) minmax(0, 1.6fr)" }}>
              <Link className="mono ulink" to={`/dns/${z.name}`}>{z.name}</Link>
              <span>{dnsProviderNames[z.provider as keyof typeof dnsProviderNames] ?? z.provider}</span>
              <span className="fg-2">{z.connection.name}</span>
              {z.writable ? <span className="fg-2">Read and write</span> : <span className="row gap-2"><Icon name="circle-alert" className="icon-sm" /><span>{z.note ?? "Read only"}</span></span>}
            </div>
          ))}
        </div>
      )}
    </Shell>
  );
}
