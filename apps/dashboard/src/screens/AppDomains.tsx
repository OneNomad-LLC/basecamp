import { useState } from "react";
import { dnsProviderNames } from "@onenomad/schema/entities/dns";
import type { Domain, DomainAdded, DnsRecord } from "@onenomad/schema/entities/domain";
import { defaultRedirectStatus, domainPairs, domainProblem, isWildcard, redirectsHere, redirectStatuses, wildcardNote, wwwPair } from "@onenomad/schema/entities/domain";
import { api, problemOf, useLoad, type Problem } from "../api.ts";
import { agoInline } from "../format.ts";
import { useSession } from "../session.tsx";
import { Shell } from "../shell.tsx";
import { CopyButton, Dialog, Icon, Menu, ProblemNote, Skeleton, Status, toast } from "../ui.tsx";
import { PlanDialog, useAppScope, useEnvironments } from "./parts.tsx";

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

/** The DNS state of a domain: pending, verified, or (verified, but its DNS no longer points here) Invalid configuration. It keeps serving while it is invalid. */
export function DomainStatus({ d }: { d: { status: string; misconfiguredSince: string | null } }) {
  return d.misconfiguredSince ? <span className="invalid-config"><Icon name="circle-alert" />Invalid configuration</span> : <Status status={d.status} />;
}

const providerName = (p: string): string => dnsProviderNames[p as keyof typeof dnsProviderNames] ?? p;

type Status = (typeof redirectStatuses)[number];
const statusLabel: Record<Status, string> = { 301: "301 Moved permanently", 302: "302 Found (temporary)", 307: "307 Temporary, keeps the method", 308: "308 Permanent, keeps the method" };

/** Where a domain that redirects sends its visitors, in words: `308 to example.com`. */
export const redirectText = (r: NonNullable<Domain["redirect"]>) => `${r.status} to ${r.to}`;

/** The status choice of a redirect, shared by the add and edit dialogs. */
function StatusSelect({ id, value, onChange }: { id: string; value: Status; onChange: (status: Status) => void }) {
  return (
    <div className="field">
      <label className="label" htmlFor={id}>Redirect status</label>
      <div className="select"><select id={id} value={value} onChange={(e) => onChange(redirectStatuses.find((s) => String(s) === e.target.value)!)}>
        {redirectStatuses.map((s) => <option key={s} value={s}>{statusLabel[s]}</option>)}
      </select></div>
      <span className="help">The path and query go along with the visitor.</span>
    </div>
  );
}

/** The domain a redirect points at: one of the app's domains that serves the app. */
function TargetSelect({ id, targets, value, onChange }: { id: string; targets: string[]; value: string; onChange: (to: string) => void }) {
  return (
    <div className="field">
      <label className="label" htmlFor={id}>Redirect to</label>
      <div className="select"><select id={id} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Choose a domain</option>
        {targets.map((t) => <option key={t} value={t}>{t}</option>)}
      </select></div>
      <span className="help">Another domain of this app that serves it. Add that one first if it is not listed.</span>
    </div>
  );
}

/**
 * The environment a domain serves: production, or one branch's preview (Vercel's Git branch setting). The branches are the app's repository's and the previews it
 * already has; a branch with no live deployment leaves the domain without a route until one is deployed.
 */
function BranchSelect({ id, project, app, value, onChange }: { id: string; project: string; app: string; value: string; onChange: (branch: string) => void }) {
  const scope = useAppScope(project, app);
  const source = scope.data?.app.source;
  const repo = useLoad((signal) => (source?.type === "github" ? api.githubBranches({ query: { repository: source.repo, installation: source.installationId, limit: 100 }, signal }) : Promise.resolve(null)), [source?.type === "github" ? source.repo : null]);
  const previews = useEnvironments(project, app);
  const production = source?.type === "github" ? source.branch : null;
  const names = [...new Set([...(repo.data?.items.map((b) => b.name) ?? []), ...(previews.data?.flatMap((e) => (e.kind === "preview" && e.branch ? [e.branch] : [])) ?? []), ...(value ? [value] : [])])].filter((b) => b !== production).sort();
  return (
    <div className="field">
      <label className="label" htmlFor={id}>Environment</label>
      <div className="select"><select id={id} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Production{production ? ` (${production})` : ""}</option>
        {names.map((b) => <option key={b} value={b}>Preview of {b}</option>)}
      </select></div>
      <span className="help">A branch's domain shows that branch's live version, follows each deploy of it, and is protected as a preview address. It has no route while the branch has nothing live.</span>
    </div>
  );
}

/** Removing a domain: what the plan says, and, when Basecamp made DNS records for it, whether to remove those too (it does by default, and never any it did not make). */
export function RemoveDomainDialog({ project, app, domain, onClose, onRemoved }: { project: string; app: string; domain: { id: string; hostname: string; dns: Domain["dns"] }; onClose: () => void; onRemoved: () => void }) {
  const [keep, setKeep] = useState(false);
  const params = { project, app, domain: domain.id };
  const query = keep ? { dnsRecords: false } : {};
  const made = domain.dns?.records ?? 0;
  return (
    <PlanDialog title="Remove Domain" danger submitLabel="Remove Domain" busyLabel="Removing…" onClose={onClose} deps={[keep]}
      lede={<><span className="mono">{domain.hostname}</span> stops answering at once. The app's automatic address is not affected.
        {made > 0 && <label className="choice mt-2"><input className="check" type="checkbox" checked={!keep} onChange={(e) => setKeep(!e.target.checked)} /><span className="choice-text"><span className="choice-title">Also remove its DNS {made === 1 ? "record" : "records"}</span><span className="help">The {made === 1 ? "record" : `${made} records`} Basecamp made at the provider. Nothing else in the zone is touched.</span></span></label>}</>}
      plan={(signal) => api.domainsRemove({ params, query, dryRun: true, signal })}
      run={async () => {
        const r = await api.domainsRemove({ params, query });
        toast(`${domain.hostname} is removed.${r.dns?.left.length ? ` ${r.dns.left.length} DNS ${r.dns.left.length === 1 ? "record was" : "records were"} left at the provider.` : ""}`);
        onRemoved();
      }} />
  );
}

export function AddDomainDialog({ project, app, onClose, onAdded }: { project: string; app: string; onClose: () => void; onAdded: () => void }) {
  const [host, setHost] = useState("");
  const [redirects, setRedirects] = useState(false);
  const [to, setTo] = useState("");
  const [status, setStatus] = useState<Status>(defaultRedirectStatus);
  const [branch, setBranch] = useState("");
  // Vercel's default for an apex and its www: the apex redirects to www.
  const [pair, setPair] = useState<"none" | (typeof domainPairs)[number]>("apex-to-www");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const [added, setAdded] = useState<DomainAdded>();
  // Only the owner reads the DNS connections, so only the owner is offered the record; for anyone else the zones list is empty and the dialog is as it was.
  const { user } = useSession();
  const zones = useLoad(async (signal) => (user.isOwner ? (await api.dnsZonesList({ signal })).items : []), [user.isOwner]);
  const [makeRecord, setMakeRecord] = useState(true);
  const [replaceRecord, setReplaceRecord] = useState(false);
  const existing = useLoad((signal) => api.domainsList({ params: { project, app }, signal }), [project, app]);
  const typed = host.trim().toLowerCase().replace(/\.$/, "");
  const local = typed ? domainProblem(typed) : null;
  const names = typed && !local ? wwwPair(typed) : null;
  const base = isWildcard(typed) ? typed.slice(2) : typed;
  const managed = typed && !local ? (zones.data ?? []).filter((z) => z.writable && (base === z.name || base.endsWith(`.${z.name}`))).sort((a, b) => b.name.length - a.name.length)[0] : undefined;
  const have = new Set(existing.data?.items.map((d) => d.hostname));
  const targets = (existing.data?.items ?? []).filter((d) => !d.redirect && !isWildcard(d.hostname)).map((d) => d.hostname);
  // The other half is offered only while it is free: one already added is changed from its own menu.
  const offerPair = !!names && !redirects && !have.has(names.added === "apex" ? names.www : names.apex);
  const pairRedirects = offerPair && (pair === "apex-to-www" || pair === "www-to-apex");
  const add = async () => {
    setBusy(true);
    setProblem(undefined);
    const redirect = redirects ? { redirectTo: to, redirectStatus: status } : pairRedirects ? { redirectStatus: status } : {};
    try { setAdded(await api.domainsAdd({ params: { project, app }, body: { hostname: host, ...redirect, ...(!redirects && branch && { branch }), ...(offerPair && pair !== "none" && { pair }), ...(managed && { dnsRecord: makeRecord, ...(makeRecord && replaceRecord && { replaceDnsRecord: true }) }) } })); onAdded(); } catch (e) { setProblem(problemOf(e)); }
    setBusy(false);
  };
  if (added) {
    const both = [added, ...(added.companion ? [added.companion] : [])];
    // A record Basecamp made, or found right, needs no instructions: only the names without one show the record to create by hand.
    const o = added.dnsRecords;
    const done = (d: Domain) => !!o && [...o.created, ...o.kept].some((r) => r.name === d.hostname);
    const byHand = both.filter((d) => !done(d));
    const names = both.map((d, i) => <span key={d.id}>{i > 0 && " and "}<span className="mono">{d.hostname}</span></span>);
    return (
      <Dialog title={byHand.length ? "Create the DNS Record" : "Domain Added"} wide onClose={onClose} onSubmit={onClose}
        lede={byHand.length
          ? <>{names} {both.length > 1 ? "are" : "is"} added but pending. Create {byHand.length > 1 ? "these records" : "this record"} at your DNS provider, then choose Verify. DNS changes can take a while to spread.</>
          : <>{names} {both.length > 1 ? "are" : "is"} added, and the DNS {both.length > 1 ? "records are" : "record is"} in place at {providerName(o!.provider)}. The server has already checked once and verifies {both.length > 1 ? "them" : "it"} on its own as soon as DNS has caught up.</>}
        foot={<><span /><button className="btn btn-primary" type="submit">Done</button></>}>
        {added.warning && <div className="well-note well-note-solo"><Icon name="circle-alert" className="icon-sm" />{added.warning}</div>}
        {o && (
          <div className="stack-2">
            {o.created.map((r) => <div className="well-note well-note-solo" key={`c${r.name}`}><Icon name="check" className="icon-sm" />Created <span className="mono">{r.type} {r.name} {r.value}</span> in {o.zone}.{o.replaced.find((x) => x.name === r.name) && ` It replaced ${o.replaced.find((x) => x.name === r.name)!.was.join(", ")}.`}</div>)}
            {o.kept.map((r) => <div className="well-note well-note-solo" key={`k${r.name}`}><Icon name="info" className="icon-sm" /><span className="mono">{r.type} {r.name} {r.value}</span> was already in {o.zone}. It is kept, and removing the domain will not remove it.</div>)}
            {o.conflicts.map((r) => <div className="well-note well-note-solo" key={`x${r.name}`}><Icon name="circle-alert" className="icon-sm" /><span className="mono">{r.name}</span> already has <span className="mono">{r.found.join(", ")}</span>, so the record was not created. Change it on the DNS page, or remove this domain and add it again with “Replace” ticked.</div>)}
            {o.warning && <div className="well-note well-note-solo"><Icon name="circle-alert" className="icon-sm" />{o.warning}</div>}
          </div>
        )}
        {byHand.map((d) => (
          <div className="stack-4" key={d.id}>
            {both.length > 1 && <div className="medium"><span className="mono">{d.hostname}</span>{d.redirect ? ` redirects to ${d.redirect.to}` : " serves the app"}</div>}
            {both.length === 1 && d.redirect && <div className="well-note well-note-solo"><Icon name="info" className="icon-sm" />Visitors of {d.hostname} are sent to {d.redirect.to} with a {d.redirect.status}. {d.redirect.to} must be verified too before they arrive.</div>}
            {isWildcard(d.hostname) && <div className="well-note well-note-solo"><Icon name="info" className="icon-sm" />{wildcardNote(d.hostname)}</div>}
            <Dns record={d.record} alternative={d.alternative} />
          </div>
        ))}
      </Dialog>
    );
  }
  const ready = !busy && !!typed && !local && (!redirects || !!to);
  return (
    <Dialog title="Add Domain" onClose={onClose} onSubmit={() => { if (ready) void add(); }}
      lede="The app answers on this name as well as its automatic address, or the name sends its visitors to another of the app's domains. You will point the name at this server next."
      foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit" disabled={!ready}>{busy ? "Adding…" : "Add Domain"}</button></>}>
      <div className="field">
        <label className="label" htmlFor="domain-host">Domain name</label>
        <input className="input mono" id="domain-host" autoComplete="off" spellCheck={false} placeholder="shop.example.com" value={host} onChange={(e) => setHost(e.target.value)} aria-invalid={!!local || undefined} aria-describedby={local ? "domain-host-error" : undefined} />
        {local ? <span className="field-error" id="domain-host-error">{local}</span> : <span className="help">A full name such as <span className="mono">shop.example.com</span>, or a wildcard such as <span className="mono">*.example.com</span>. No IP address.</span>}
      </div>
      {typed && !local && isWildcard(typed) && <div className="well-note well-note-solo"><Icon name="info" className="icon-sm" />{wildcardNote(typed)}</div>}
      {targets.length > 0 && (
        <div className="field">
          <label className="label" htmlFor="domain-does">What it does</label>
          <div className="select"><select id="domain-does" value={redirects ? "redirect" : "serve"} onChange={(e) => setRedirects(e.target.value === "redirect")}>
            <option value="serve">Serves the app</option>
            <option value="redirect">Redirects to another domain of this app</option>
          </select></div>
        </div>
      )}
      {redirects ? <TargetSelect id="domain-to" targets={targets} value={to} onChange={setTo} /> : <BranchSelect id="domain-branch" project={project} app={app} value={branch} onChange={setBranch} />}
      {offerPair && names && (
        <div className="field">
          <label className="label" htmlFor="domain-pair">Also add {names.added === "apex" ? names.www : names.apex}</label>
          <div className="select"><select id="domain-pair" value={pair} onChange={(e) => setPair(e.target.value as typeof pair)}>
            <option value="apex-to-www">Yes, {names.apex} redirects to {names.www}</option>
            <option value="www-to-apex">Yes, {names.www} redirects to {names.apex}</option>
            <option value="both">Yes, the app answers on both</option>
            <option value="none">No, only {typed}</option>
          </select></div>
          <span className="help">Visitors who type either name then reach the app. Each name gets its own DNS record.</span>
        </div>
      )}
      {(redirects || pairRedirects) && <StatusSelect id="domain-status" value={status} onChange={setStatus} />}
      {managed && (
        <div className="field">
          <label className="choice"><input className="check" type="checkbox" checked={makeRecord} onChange={(e) => setMakeRecord(e.target.checked)} /><span className="choice-text"><span className="choice-title">Create the DNS record</span><span className="help"><span className="mono">{managed.name}</span> is managed here at {providerName(managed.provider)}, so Basecamp adds the A record{offerPair && pair !== "none" ? "s" : ""} pointing at this server.</span></span></label>
          {makeRecord && <label className="choice"><input className="check" type="checkbox" checked={replaceRecord} onChange={(e) => setReplaceRecord(e.target.checked)} /><span className="choice-text"><span className="choice-title">Replace what the name already has</span><span className="help">Another A or AAAA record, or a CNAME, at the name is shown and left unless this is ticked.</span></span></label>}
        </div>
      )}
      {problem && <ProblemNote problem={problem} />}
    </Dialog>
  );
}

/** Change what a domain does: serve the app (production or a branch's preview), or redirect to another domain of the same app. */
export function EditRedirectDialog({ project, app, domain, onClose, onSaved }: { project: string; app: string; domain: { id: string; hostname: string; redirect: Domain["redirect"]; branch: string | null }; onClose: () => void; onSaved: () => void }) {
  const [branch, setBranch] = useState(domain.branch ?? "");
  const [redirects, setRedirects] = useState(!!domain.redirect);
  const [to, setTo] = useState(domain.redirect?.to ?? "");
  const [status, setStatus] = useState<Status>(domain.redirect?.status ?? defaultRedirectStatus);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const all = useLoad((signal) => api.domainsList({ params: { project, app }, signal }), [project, app]);
  const rows = all.data?.items.map((d) => ({ hostname: d.hostname, redirectTo: d.redirect?.to ?? null, branch: d.branch })) ?? [];
  const behind = redirectsHere(rows, domain.hostname);
  const targets = (all.data?.items ?? []).filter((d) => !d.redirect && !isWildcard(d.hostname) && d.hostname !== domain.hostname).map((d) => d.hostname);
  const save = async () => {
    setBusy(true);
    setProblem(undefined);
    try {
      const saved = await api.domainsUpdate({ params: { project, app, domain: domain.id }, body: redirects ? { redirectTo: to, redirectStatus: status } : { redirectTo: null, branch: branch || null } });
      toast((redirects ? `${domain.hostname} now redirects to ${to}.` : branch ? `${domain.hostname} serves the ${branch} preview.` : `${domain.hostname} serves the app.`) + (saved.warning ? ` ${saved.warning}` : ""));
      onSaved();
      onClose();
    } catch (e) { setProblem(problemOf(e)); setBusy(false); }
  };
  const ready = !busy && !!all.data && (!redirects || !!to);
  return (
    <Dialog title="Edit Domain" onClose={onClose} onSubmit={() => { if (ready) void save(); }}
      lede={<><span className="mono">{domain.hostname}</span> either serves the app or sends its visitors to another domain of it. A verified domain changes at once.</>}
      foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit" disabled={!ready}>{busy ? "Saving…" : "Save"}</button></>}>
      {all.error && <ProblemNote problem={all.error} />}
      <div className="field">
        <label className="label" htmlFor="redirect-does">What it does</label>
        <div className="select"><select id="redirect-does" value={redirects ? "redirect" : "serve"} onChange={(e) => setRedirects(e.target.value === "redirect")} disabled={behind.length > 0 && !redirects}>
          <option value="serve">Serves the app</option>
          <option value="redirect">Redirects to another domain of this app</option>
        </select></div>
        {behind.length > 0 && !redirects && <span className="help"><span className="mono">{behind.join(", ")}</span> redirect{behind.length === 1 ? "s" : ""} here, so this one keeps serving the app. Point {behind.length === 1 ? "it" : "them"} elsewhere first.</span>}
      </div>
      {redirects ? <TargetSelect id="redirect-to" targets={targets} value={to} onChange={setTo} /> : <BranchSelect id="redirect-branch" project={project} app={app} value={branch} onChange={setBranch} />}
      {redirects && <StatusSelect id="redirect-status" value={status} onChange={setStatus} />}
      {problem && <ProblemNote problem={problem} />}
    </Dialog>
  );
}

interface Check { expected?: string; found: string[]; message: string }

function DomainCard({ d, onVerify, onEdit, onRemove, check: fresh, verifying }: { d: Domain; onVerify: () => void; onEdit: () => void; onRemove: () => void; check?: Check; verifying: boolean }) {
  const pending = d.status !== "verified";
  const invalid = !pending && d.misconfiguredSince !== null;
  // What Verify just found, else what the server's own last check found.
  const check: Check | undefined = fresh ?? (d.check && !d.check.passed ? d.check : undefined);
  return (
    <section className="card" aria-label={d.hostname}>
      <div className="card-head">
        <h2 className="card-title"><span className="mono">{d.hostname}</span><DomainStatus d={d} />{d.branch && <span className="help">Preview of <span className="mono">{d.branch}</span></span>}</h2>
        <div className="card-actions">
          {(pending || invalid) && <button className="btn" type="button" onClick={onVerify} disabled={verifying}><Icon name="refresh-cw" />{verifying ? "Checking…" : pending ? "Verify" : "Check Again"}</button>}
          {!pending && !isWildcard(d.hostname) && <a className="btn" href={d.url} target="_blank" rel="noreferrer">Visit<Icon name="arrow-up-right" className="icon-sm" /></a>}
          <Menu label={`Actions for ${d.hostname}`} items={[{ label: "Edit", icon: "link", onSelect: onEdit }, { label: "Remove", icon: "trash-2", onSelect: onRemove, danger: true }]} />
        </div>
      </div>
      <div className="card-body stack-4">
        {d.dns && <div className="help">DNS is managed here: <span className="mono">{d.dns.zone}</span> at {providerName(d.dns.provider)}{d.dns.records ? `, where Basecamp made ${d.dns.records === 1 ? "its record" : `${d.dns.records} records`} for this domain` : ""}.</div>}
        {d.redirect && <div className="fg-2">Redirects to <span className="mono">{d.redirect.to}</span> with a {d.redirect.status}, to the same path and query. The app is not reached.</div>}
        {pending ? (
          <>
            <div className="fg-2">Create this record at your DNS provider. The server checks on its own and verifies the domain when it finds it; Verify checks now.{isWildcard(d.hostname) && ` ${wildcardNote(d.hostname)}`}</div>
            <Dns record={d.record} alternative={d.alternative} />
            {check && (
              <div className="check-result" role="status">
                <div className="medium">Not pointing at this server yet</div>
                <div>{check.message}</div>
                <dl className="stack-2 mt-2">
                  {check.expected && <div><dt className="fact-label">Expected</dt><dd className="mono">{check.expected}</dd></div>}
                  <div><dt className="fact-label">Found</dt><dd className="mono">{check.found.length ? check.found.join(", ") : "No answer"}</dd></div>
                </dl>
              </div>
            )}
            {d.check && <div className="help">Last checked {agoInline(d.check.at)}.</div>}
          </>
        ) : (
          <>
          {invalid && (
            <div className="note-bad" role="alert">
              <Icon name="circle-alert" />
              <div className="stack-2">
                <div className="note-bad-title">Invalid configuration</div>
                <div>It no longer points at this server, but it keeps serving the app until you change it. {d.check?.message}</div>
                <div className="fg-2">DNS answered: <span className="mono">{d.check?.found.length ? d.check.found.join(", ") : "nothing"}</span></div>
                <div className="fg-2">Change the record to:</div>
                <Dns record={d.record} alternative={d.alternative} />
              </div>
            </div>
          )}
          <div className="fg-2">{d.redirect ? "Answers at" : d.branch ? `Serves the live version of the ${d.branch} branch at` : "Serves the app's live version at"} {isWildcard(d.hostname) ? <span className="mono">{d.url.replace("*.", "any name under ")}</span> : <a className="ulink" href={d.url} target="_blank" rel="noreferrer">{d.url}</a>}. Verified {d.verifiedAt ? agoInline(d.verifiedAt) : ""}.{d.check ? ` Last checked ${agoInline(d.check.at)}.` : ""}</div>
          </>
        )}
      </div>
    </section>
  );
}

export function AppDomains({ projectRef, appRef }: { projectRef: string; appRef: string }) {
  const scope = useAppScope(projectRef, appRef);
  const list = useLoad((signal) => api.domainsList({ params: { project: projectRef, app: appRef }, signal }), [projectRef, appRef]);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Domain | null>(null);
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
      {editing && <EditRedirectDialog project={projectRef} app={appRef} domain={editing} onClose={() => setEditing(null)} onSaved={list.reload} />}
      {removing && <RemoveDomainDialog project={projectRef} app={appRef} domain={removing} onClose={() => setRemoving(null)} onRemoved={() => { setRemoving(null); list.reload(); }} />}
      <div className="page-head">
        <div><h1 className="h1">Domains</h1><p className="lede">Serve the app on your own names. Each one is checked against DNS from this server, then gets its certificate.</p></div>
        <button className="btn btn-primary" type="button" onClick={() => setAdding(true)} disabled={!list.data}><Icon name="plus" />Add Domain</button>
      </div>
      {(scope.error ?? list.error ?? problem) && <ProblemNote problem={(scope.error ?? list.error ?? problem)!} className="mb-4" />}
      {!list.data ? list.loading && <Skeleton rows={3} /> : list.data.items.length === 0 ? (
        <div className="empty">No custom domains. The app answers only at {app?.url ? <a className="ulink" href={app.url} target="_blank" rel="noreferrer">{new URL(app.url).host}</a> : "its automatic address once it is live"}.</div>
      ) : (
        <div className="stack-4">
          {list.data.items.map((d) => <DomainCard key={d.id} d={d} check={checks[d.id]} verifying={verifying === d.id} onVerify={() => void verify(d)} onEdit={() => setEditing(d)} onRemove={() => setRemoving(d)} />)}
        </div>
      )}
    </Shell>
  );
}
