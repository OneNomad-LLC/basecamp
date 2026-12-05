import { useEffect, useState } from "react";
import { dnsMinTtl, dnsProviderNames, dnsProviders, type DnsConnection, type DnsCredentialsInput } from "@onenomad/schema/entities/dns";
import { api, problemOf, useLoad, type Problem } from "../api.ts";
import { agoInline } from "../format.ts";
import { announceDns } from "../shell.tsx";
import { Dialog, Icon, Menu, ProblemNote, Skeleton, toast } from "../ui.tsx";
import { PlanDialog } from "./parts.tsx";

// Settings > DNS: the owner's connections to DigitalOcean, Porkbun and Cloudflare. A token is write-only (the API never returns it), so changing one means
// typing it again. Basecamp only calls the provider's API; disconnecting forgets the token and leaves every record at the provider.

type Provider = (typeof dnsProviders)[number];
const label = (p: string): string => dnsProviderNames[p as Provider] ?? p;
const tokenHelp: Record<Provider, string> = {
  digitalocean: "A personal access token with read and write scope on domains (API, Tokens, in the DigitalOcean control panel).",
  cloudflare: "An API token with Zone: Read and DNS: Edit on the zones to manage (My Profile, API Tokens, in the Cloudflare dashboard).",
  porkbun: `An API key and its secret (Account, API Access, at Porkbun). Switch on API Access for each domain too: a domain without it is listed read-only. Porkbun keeps TTLs at ${dnsMinTtl.porkbun} seconds or more.`,
};

function ConnectionDialog({ connection, onClose, onSaved }: { connection: DnsConnection | null; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(connection?.name ?? "");
  const [provider, setProvider] = useState<Provider>((connection?.provider as Provider | undefined) ?? "cloudflare");
  const [replace, setReplace] = useState(!connection);
  const [token, setToken] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [secretKey, setSecretKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();

  const credentials = (): DnsCredentialsInput => (provider === "porkbun" ? { provider, apiKey: apiKey.trim(), secretKey: secretKey.trim() } : { provider, token: token.trim() });
  const save = async () => {
    setBusy(true);
    setProblem(undefined);
    try {
      if (connection) await api.dnsConnectionsUpdate({ params: { connection: connection.id }, body: { name: name.trim(), ...(replace && { credentials: credentials() }) } });
      else await api.dnsConnectionsCreate({ body: { name: name.trim(), credentials: credentials() } });
      toast(connection ? `${name.trim()} is saved.` : `${name.trim()} is connected.`);
      onSaved();
    } catch (e) { setProblem(problemOf(e)); setBusy(false); }
  };
  const haveSecret = provider === "porkbun" ? apiKey.trim() && secretKey.trim() : token.trim();
  const invalid = !name.trim() || (replace && !haveSecret);

  return (
    <Dialog title={connection ? "Edit DNS Connection" : "Connect DNS Provider"} wide onClose={onClose} onSubmit={() => { if (!busy && !invalid) void save(); }}
      lede="Basecamp reads and changes the zones through the provider's API. It never answers DNS itself, and nothing changes at the provider until you edit a record."
      foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit" disabled={busy || invalid}>{busy ? "Checking…" : connection ? "Save" : "Connect"}</button></>}>
      {problem && <ProblemNote problem={problem} />}
      <div className="field"><label className="label" htmlFor="dns-name">Name</label><input className="input" id="dns-name" maxLength={60} autoComplete="off" placeholder="main-dns" value={name} onChange={(e) => setName(e.target.value)} /></div>
      <div className="field">
        <label className="label" htmlFor="dns-provider">Provider</label>
        <div className="select select-block"><select id="dns-provider" value={provider} disabled={!!connection} onChange={(e) => setProvider(e.target.value as Provider)}>
          {dnsProviders.map((p) => <option key={p} value={p}>{label(p)}</option>)}
        </select></div>
      </div>
      {connection && <label className="choice"><input className="check" type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} /><span className="choice-text"><span className="choice-title">Replace the token</span><span className="help">Tokens are never shown again. The new one is checked with the provider first.</span></span></label>}
      {replace && (provider === "porkbun" ? <>
        <div className="field"><label className="label" htmlFor="dns-key">API key</label><input className="input mono" id="dns-key" type="password" autoComplete="off" spellCheck={false} placeholder="pk1_…" value={apiKey} onChange={(e) => setApiKey(e.target.value)} /></div>
        <div className="field"><label className="label" htmlFor="dns-secret">Secret key</label><input className="input mono" id="dns-secret" type="password" autoComplete="off" spellCheck={false} placeholder="sk1_…" value={secretKey} onChange={(e) => setSecretKey(e.target.value)} /><span className="help">{tokenHelp.porkbun}</span></div>
      </> : (
        <div className="field"><label className="label" htmlFor="dns-token">Token</label><input className="input mono" id="dns-token" type="password" autoComplete="off" spellCheck={false} value={token} onChange={(e) => setToken(e.target.value)} /><span className="help">{tokenHelp[provider]}</span></div>
      ))}
    </Dialog>
  );
}

function State({ c }: { c: DnsConnection }) {
  if (c.lastError) return <span className="row gap-2"><Icon name="circle-alert" className="icon-sm" /><span>{c.lastError}</span></span>;
  return <span className="fg-2">{c.zonesCheckedAt ? `Checked ${agoInline(c.zonesCheckedAt)}` : "Not checked yet"}</span>;
}

const zonesText = (c: DnsConnection): string => {
  const shut = c.zones.filter((z) => !z.writable).length;
  return `${c.zones.length} zone${c.zones.length === 1 ? "" : "s"}${shut ? `, ${shut} read-only` : ""}`;
};

export function DnsCard() {
  const list = useLoad((signal) => api.dnsConnectionsList({ signal }), []);
  const [editing, setEditing] = useState<DnsConnection | "new" | null>(null);
  const [removing, setRemoving] = useState<DnsConnection | null>(null);
  const [problem, setProblem] = useState<Problem>();
  useEffect(() => { if (list.data) announceDns(list.data.items.length > 0); }, [list.data]);

  const test = async (c: DnsConnection) => {
    setProblem(undefined);
    try {
      const r = await api.dnsConnectionsTest({ params: { connection: c.id } });
      if (r.ok) toast(`${c.name} works: ${r.zones.length} zone${r.zones.length === 1 ? "" : "s"}.`);
      list.reload();
    } catch (e) { setProblem(problemOf(e)); }
  };

  return (
    <section className="card" aria-labelledby="dns-title">
      <div className="card-body stack-4">
        <div className="section-head">
          <div><h2 className="settings-title" id="dns-title">DNS</h2><p className="help">Connect DigitalOcean, Porkbun or Cloudflare to manage the DNS of your domains from here. Optional: nothing changes until a provider is connected.</p></div>
          <button className="btn btn-primary" type="button" onClick={() => setEditing("new")}><Icon name="plus" />Connect</button>
        </div>
        {(list.error ?? problem) && <ProblemNote problem={(list.error ?? problem)!} />}
        {!list.data ? list.loading && <Skeleton rows={2} /> : list.data.items.length === 0 ? (
          <div className="empty">No DNS provider is connected.</div>
        ) : (
          <div className="list">
            {list.data.items.map((c) => (
              <div className="list-row" key={c.id} style={{ gridTemplateColumns: "minmax(0, 0.8fr) minmax(0, 0.7fr) minmax(0, 0.8fr) minmax(0, 1.4fr) 28px" }}>
                <span>{c.name}</span>
                <span>{label(c.provider)}</span>
                <span className="fg-2" title={c.zones.map((z) => z.name).join(", ")}>{zonesText(c)}</span>
                <State c={c} />
                <Menu label={`Actions for ${c.name}`} items={[
                  { label: "Check token", icon: "refresh-cw", onSelect: () => void test(c) },
                  { label: "Edit", icon: "settings", onSelect: () => setEditing(c) },
                  { label: "Disconnect", icon: "trash-2", onSelect: () => setRemoving(c), danger: true },
                ]} />
              </div>
            ))}
          </div>
        )}
      </div>
      {editing && <ConnectionDialog connection={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); list.reload(); }} />}
      {removing && (
        <PlanDialog title="Disconnect DNS Provider" danger submitLabel="Disconnect" busyLabel="Disconnecting…" onClose={() => setRemoving(null)}
          lede={<><span className="mono">{removing.name}</span> is forgotten here. Every record stays at {label(removing.provider)}; Basecamp changes nothing there.</>}
          plan={(signal) => api.dnsConnectionsDelete({ params: { connection: removing.id }, dryRun: true, signal })}
          run={async () => { await api.dnsConnectionsDelete({ params: { connection: removing.id } }); toast(`${removing.name} is disconnected.`); setRemoving(null); list.reload(); }} />
      )}
    </section>
  );
}
