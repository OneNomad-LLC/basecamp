import { useState } from "react";
import type { Domain, DnsRecord } from "@onenomad/schema/entities/domain";
import { domainProblem } from "@onenomad/schema/entities/domain";
import { api, problemOf, useLoad, type Problem } from "../api.ts";
import { ago } from "../format.ts";
import { Shell } from "../shell.tsx";
import { CopyButton, Dialog, Icon, Menu, ProblemNote, Skeleton, Status, toast } from "../ui.tsx";
import { PlanDialog, useAppScope } from "./parts.tsx";

// S10. An app's custom domains: each starts pending with the DNS record to create, and is verified from the server. A miss is
// not an error (the API answers 200 with what DNS returned and what was wanted): it is shown under the domain. Adding,
// verifying and removing need a project admin and the `domains` scope; the API's refusal is shown as it words it, because the
// caller's role is not in the API.

/** The records to create, one row each: type, name, value, each copyable. */
function Dns({ record, alternative }: { record: DnsRecord; alternative: DnsRecord | null }) {
  const row = (r: DnsRecord, i: number) => (
    <div className="dns" key={i}>
      <span className="label">Type</span><span className="mono">{r.type}</span>
      <span className="label">Name</span><div className="cmd"><code>{r.name}</code><CopyButton text={r.name} /></div>
      <span className="label">Value</span><div className="cmd"><code>{r.value}</code><CopyButton text={r.value} /></div>
    </div>
  );
  return <div className="stack-4">{row(record, 0)}{alternative && <><div className="help">Or, for a subdomain, point it at the app's automatic address, which follows the server if its address changes:</div>{row(alternative, 1)}</>}</div>;
}

export function AddDomainDialog({ project, app, onClose, onAdded }: { project: string; app: string; onClose: () => void; onAdded: () => void }) {
  const [host, setHost] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const [added, setAdded] = useState<Domain>();
  const typed = host.trim().toLowerCase().replace(/\.$/, "");
  const local = typed ? domainProblem(typed) : null;
  const add = async () => {
    setBusy(true);
    setProblem(undefined);
    try { setAdded(await api.domainsAdd({ params: { project, app }, body: { hostname: host } })); onAdded(); } catch (e) { setProblem(problemOf(e)); }
    setBusy(false);
  };
  if (added) {
    return (
      <Dialog title="Create the DNS Record" wide onClose={onClose} onSubmit={onClose}
        lede={<><span className="mono">{added.hostname}</span> is added but pending. Create this record at your DNS provider, then choose Verify. DNS changes can take a while to spread.</>}
        foot={<><span /><button className="btn btn-primary" type="submit">Done</button></>}>
        <Dns record={added.record} alternative={added.alternative} />
      </Dialog>
    );
  }
  return (
    <Dialog title="Add Domain" onClose={onClose} onSubmit={() => { if (!busy && typed && !local) void add(); }}
      lede="The app answers on this name as well as its automatic address. You will point the name at this server next."
      foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit" disabled={busy || !typed || !!local}>{busy ? "Adding…" : "Add Domain"}</button></>}>
      <div className="field">
        <label className="label" htmlFor="domain-host">Domain name</label>
        <input className="input mono" id="domain-host" autoComplete="off" spellCheck={false} placeholder="shop.example.com" value={host} onChange={(e) => setHost(e.target.value)} aria-invalid={!!local || undefined} aria-describedby={local ? "domain-host-error" : undefined} />
        {local ? <span className="field-error" id="domain-host-error">{local}</span> : <span className="help">A full name such as <span className="mono">shop.example.com</span>. No wildcard and no IP address.</span>}
      </div>
      {problem && <ProblemNote problem={problem} />}
    </Dialog>
  );
}

interface Check { expected: string; found: string[]; message: string }

function DomainCard({ d, onVerify, onRemove, check, verifying }: { d: Domain; onVerify: () => void; onRemove: () => void; check?: Check; verifying: boolean }) {
  const pending = d.status !== "verified";
  return (
    <section className="card" aria-label={d.hostname}>
      <div className="card-head">
        <h2 className="card-title"><span className="mono">{d.hostname}</span><Status status={d.status} /></h2>
        <div className="card-actions">
          {pending && <button className="btn" type="button" onClick={onVerify} disabled={verifying}><Icon name="refresh-cw" />{verifying ? "Checking…" : "Verify"}</button>}
          {!pending && <a className="btn" href={d.url} target="_blank" rel="noreferrer">Visit<Icon name="arrow-up-right" className="icon-sm" /></a>}
          <Menu label={`Actions for ${d.hostname}`} items={[{ label: "Remove", icon: "trash-2", onSelect: onRemove, danger: true }]} />
        </div>
      </div>
      <div className="card-body stack-4">
        {pending ? (
          <>
            <div className="fg-2">Create this record at your DNS provider, then choose Verify.</div>
            <Dns record={d.record} alternative={d.alternative} />
            {check && (
              <div className="check-result" role="status">
                <div className="medium">Not pointing at this server yet</div>
                <div>{check.message}</div>
                <dl className="stack-2 mt-2">
                  <div><dt className="fact-label">Expected</dt><dd className="mono">{check.expected}</dd></div>
                  <div><dt className="fact-label">Found</dt><dd className="mono">{check.found.length ? check.found.join(", ") : "No answer"}</dd></div>
                </dl>
              </div>
            )}
          </>
        ) : (
          <div className="fg-2">Serves the app's live version at <a className="ulink" href={d.url} target="_blank" rel="noreferrer">{d.url}</a>. Verified {d.verifiedAt ? ago(d.verifiedAt).toLowerCase() : ""}.</div>
        )}
      </div>
    </section>
  );
}

export function AppDomains({ projectRef, appRef }: { projectRef: string; appRef: string }) {
  const scope = useAppScope(projectRef, appRef);
  const list = useLoad((signal) => api.domainsList({ params: { project: projectRef, app: appRef }, signal }), [projectRef, appRef]);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<Domain | null>(null);
  const [checks, setChecks] = useState<Record<string, Check>>({});
  const [verifying, setVerifying] = useState<string | null>(null);
  const [problem, setProblem] = useState<Problem>();
  const { project, app } = scope.data ?? {};
  const params = { project: projectRef, app: appRef };

  const verify = async (d: Domain) => {
    setVerifying(d.id);
    setProblem(undefined);
    try {
      const r = await api.domainsVerify({ params: { ...params, domain: d.id } });
      if (r.check.passed) { toast(`${d.hostname} is verified. ${r.check.message}`); setChecks((c) => Object.fromEntries(Object.entries(c).filter(([id]) => id !== d.id))); }
      else setChecks((c) => ({ ...c, [d.id]: { expected: r.check.expected, found: r.check.found, message: r.check.message } }));
      list.reload();
    } catch (e) { setProblem(problemOf(e)); }
    setVerifying(null);
  };

  return (
    <Shell nav="Domains" project={project} app={app} title="Domains">
      {adding && <AddDomainDialog project={projectRef} app={appRef} onClose={() => { setAdding(false); list.reload(); }} onAdded={list.reload} />}
      {removing && (
        <PlanDialog title="Remove Domain" danger submitLabel="Remove Domain" busyLabel="Removing…" onClose={() => setRemoving(null)}
          lede={<><span className="mono">{removing.hostname}</span> stops answering at once. The app's automatic address is not affected.</>}
          plan={(signal) => api.domainsRemove({ params: { ...params, domain: removing.id }, dryRun: true, signal })}
          run={async () => { await api.domainsRemove({ params: { ...params, domain: removing.id } }); toast(`${removing.hostname} is removed.`); setRemoving(null); list.reload(); }} />
      )}
      <div className="page-head">
        <div><h1 className="h1">Domains</h1><p className="lede">Serve the app on your own names. Each one is checked against DNS from this server, then gets its certificate.</p></div>
        <button className="btn btn-primary" type="button" onClick={() => setAdding(true)} disabled={!list.data}><Icon name="plus" />Add Domain</button>
      </div>
      {(scope.error ?? list.error ?? problem) && <ProblemNote problem={(scope.error ?? list.error ?? problem)!} className="mb-4" />}
      {!list.data ? list.loading && <Skeleton rows={3} /> : list.data.items.length === 0 ? (
        <div className="empty">No custom domains. The app answers only at {app?.url ? <a className="ulink" href={app.url} target="_blank" rel="noreferrer">{new URL(app.url).host}</a> : "its automatic address once it is live"}.</div>
      ) : (
        <div className="stack-4">
          {list.data.items.map((d) => <DomainCard key={d.id} d={d} check={checks[d.id]} verifying={verifying === d.id} onVerify={() => void verify(d)} onRemove={() => setRemoving(d)} />)}
        </div>
      )}
    </Shell>
  );
}
