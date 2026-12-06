import { useRef } from "react";
import { dnsProviderLabel } from "@onenomad/schema/entities/dns";
import { api, useLoad } from "../api.ts";
import { Link } from "../router.tsx";
import { Shell } from "../shell.tsx";
import { Icon, Learn, ProblemNote, Skeleton } from "../ui.tsx";

// DNS: the zones of every connected provider, with whose they are. A zone opens its records (DnsZone.tsx).

export function Dns() {
  // The list is what each connection reached when last checked; Refresh asks the providers now.
  const refresh = useRef(false);
  const zones = useLoad((signal) => { const asked = refresh.current; refresh.current = false; return api.dnsZonesList({ ...(asked && { query: { refresh: true } }), signal }); }, []);
  return (
    <Shell nav="DNS" title="DNS">
      <div className="page-head">
        <div><h1 className="h1">DNS</h1><p className="lede">The zones of the DNS providers connected in Settings. Basecamp reads and changes them through each provider's API. <Learn topic="dns" /></p></div>
        <div className="btn-row">
          <button className="btn" type="button" disabled={zones.loading} onClick={() => { refresh.current = true; zones.reload(); }}><Icon name="refresh-cw" />Refresh</button>
          <Link className="btn" to="/settings"><Icon name="settings" />Connections</Link>
        </div>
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
              <span>{dnsProviderLabel(z.provider)}</span>
              <span className="fg-2">{z.connection.name}</span>
              {z.servedElsewhere ? <span className="row gap-2"><Icon name="triangle-alert" className="icon-sm" /><span>Served elsewhere: {z.servedElsewhere}</span></span>
                : z.writable ? <span className="fg-2">Read and write</span> : <span className="row gap-2"><Icon name="circle-alert" className="icon-sm" /><span>{z.note ?? "Read only"}</span></span>}
            </div>
          ))}
        </div>
      )}
    </Shell>
  );
}
