import { useEffect, useState } from "react";
import { dnsProviderLabel } from "@onenomad/schema/entities/dns";
import type { Domain, DomainAdded, DomainDnsCheckItem, DnsRecord } from "@onenomad/schema/entities/domain";
import { defaultRedirectStatus, domainPairs, domainProblem, isWildcard, redirectsHere, redirectStatuses, wildcardNote, wwwPair } from "@onenomad/schema/entities/domain";
import { api, problemOf, useLoad, type Problem } from "../api.ts";
import { domainDnsAction } from "../domain-dns.ts";
import { agoInline } from "../format.ts";
import { useSession } from "../session.tsx";
import { Shell } from "../shell.tsx";
import { CopyButton, Dialog, Icon, Learn, Menu, ProblemNote, Skeleton, Status, toast } from "../ui.tsx";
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

/** The ask before Basecamp replaces records it did not make: what is at each name now, and the record that would take its place. Unticked until the person says so. */
function ReplaceChoice({ items, checked, onChange }: { items: DomainDnsCheckItem[]; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="choice"><input className="check" type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="choice-text">
        <span className="choice-title">Update {items.length === 1 ? "the existing record" : "the existing records"}</span>
        {items.map((i) => <span className="help" key={i.hostname}><span className="mono">{i.hostname}</span> has <span className="mono">{i.found.join(", ")}</span> at {i.provider ? dnsProviderLabel(i.provider) : "the provider"}. Ticked, {i.found.length === 1 ? "it is" : "they are"} replaced by <span className="mono">{i.record.type} {i.record.value}</span>; unticked, DNS is left as it is.</span>)}
      </span>
    </label>
  );
}

/** For a domain already added: check the connected providers for its zone and make its record there, asking before anything at the name is replaced. */
export function DnsRecordDialog({ project, app, domain, onClose, onDone }: { project: string; app: string; domain: { id: string; hostname: string }; onClose: () => void; onDone: () => void }) {
  const check = useLoad((signal) => api.domainsDnsCheck({ params: { project, app }, query: { hostname: domain.hostname }, signal }), [project, app, domain.hostname]);
  const [replace, setReplace] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const item = check.data?.items[0];
  const can = item?.state === "missing" || (item?.state === "conflict" && replace);
  const go = async () => {
    setBusy(true);
    setProblem(undefined);
    try {
      const r = await api.domainsDnsRecord({ params: { project, app, domain: domain.id }, body: { ...(replace && { replace: true }) } });
      toast(r.dnsRecords.warning ?? `${domain.hostname} has its DNS record at ${dnsProviderLabel(r.dnsRecords.provider)}. It is ${r.domain.status}.`);
      onDone();
    } catch (e) { setProblem(problemOf(e)); setBusy(false); }
  };
  return (
    <Dialog title="Apply DNS Changes" onClose={onClose} onSubmit={() => { if (can && !busy) void go(); }}
      lede={<>What <span className="mono">{domain.hostname}</span> needs at your connected DNS provider, and what Basecamp would change there. Nothing is sent until you apply.</>}
      foot={<><button className="btn" type="button" onClick={onClose}>{can ? "Cancel" : "Close"}</button>{(item?.state === "missing" || item?.state === "conflict") && <button className="btn btn-primary" type="submit" disabled={!can || busy}>{busy ? "Applying…" : item.state === "conflict" ? "Replace and Apply" : "Apply Changes"}</button>}</>}>
      {check.loading && !check.data && <div className="fg-2">Checking your DNS providers…</div>}
      {check.error && <ProblemNote problem={check.error} />}
      {item && (
        <div className="stack-2">
          {item.state === "missing" && <div className="well-note well-note-solo"><Icon name="info" className="icon-sm" /><span><span className="mono">{item.zone}</span> is managed here at {dnsProviderLabel(item.provider!)}. Basecamp creates <span className="mono">{item.record.type} {item.record.name} {item.record.value}</span>.{item.note && ` ${item.note}`}</span></div>}
          {item.state === "right" && <div className="well-note well-note-solo"><Icon name="check" className="icon-sm" /><span><span className="mono">{item.record.type} {item.record.name} {item.record.value}</span> is already in <span className="mono">{item.zone}</span>. The server verifies the domain on its own once DNS has caught up.</span></div>}
          {item.state === "conflict" && <ReplaceChoice items={[item]} checked={replace} onChange={setReplace} />}
          {(item.state === "unmanaged" || item.state === "unreadable") && <div className="well-note well-note-solo"><Icon name={item.state === "unreadable" ? "circle-alert" : "info"} className="icon-sm" />{item.note} Create <span className="mono">&nbsp;{item.record.type} {item.record.name} {item.record.value}&nbsp;</span> where its DNS is served.</div>}
        </div>
      )}
      {problem && <ProblemNote problem={problem} />}
    </Dialog>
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
  const [replacing, setReplacing] = useState<string | null>(null);
  // Only the owner reads the DNS connections, so only the owner is offered the record; for anyone else nothing is checked and the dialog is as it was.
  const { user } = useSession();
  const [makeRecord, setMakeRecord] = useState(true);
  const [replaceRecord, setReplaceRecord] = useState(false);
  const existing = useLoad((signal) => api.domainsList({ params: { project, app }, signal }), [project, app]);
  const typed = host.trim().toLowerCase().replace(/\.$/, "");
  const local = typed ? domainProblem(typed) : null;
  const names = typed && !local ? wwwPair(typed) : null;
  const have = new Set(existing.data?.items.map((d) => d.hostname));
  const targets = (existing.data?.items ?? []).filter((d) => !d.redirect && !isWildcard(d.hostname)).map((d) => d.hostname);
  // The other half is offered only while it is free: one already added is changed from its own menu.
  const offerPair = !!names && !redirects && !have.has(names.added === "apex" ? names.www : names.apex);
  const pairRedirects = offerPair && (pair === "apex-to-www" || pair === "www-to-apex");
  // What the connected providers hold at the name (and its other half), asked once typing pauses. The server reads the providers again when the name is in no zone it knows.
  const withPair = offerPair && pair !== "none";
  const [asked, setAsked] = useState<{ hostname: string; pair: boolean } | null>(null);
  useEffect(() => {
    const t = setTimeout(() => setAsked(user.isOwner && typed && !local ? { hostname: typed, pair: withPair } : null), 400);
    return () => clearTimeout(t);
  }, [user.isOwner, typed, local, withPair]);
  const dnsCheck = useLoad(async (signal) => (asked ? (await api.domainsDnsCheck({ params: { project, app }, query: { hostname: asked.hostname, ...(asked.pair && { pair: true }) }, signal })).items : []), [project, app, asked?.hostname, asked?.pair]);
  const checked = asked?.hostname === typed ? dnsCheck.data ?? [] : [];
  const managed = checked.filter((i) => i.state === "missing" || i.state === "right" || i.state === "conflict");
  const clashing = checked.filter((i) => i.state === "conflict");
  const add = async () => {
    setBusy(true);
    setProblem(undefined);
    const redirect = redirects ? { redirectTo: to, redirectStatus: status } : pairRedirects ? { redirectStatus: status } : {};
    try { setAdded(await api.domainsAdd({ params: { project, app }, body: { hostname: host, ...redirect, ...(!redirects && branch && { branch }), ...(offerPair && pair !== "none" && { pair }), ...(managed.length > 0 && { dnsRecord: makeRecord, ...(makeRecord && replaceRecord && clashing.length > 0 && { replaceDnsRecord: true }) }) } })); onAdded(); } catch (e) { setProblem(problemOf(e)); }
    setBusy(false);
  };
  if (added) {
    const both = [added, ...(added.companion ? [added.companion] : [])];
    // A name that had other records: replacing them now, without removing the domain and adding it again.
    const replaceAfter = async (hostname: string) => {
      const d = both.find((x) => x.hostname === hostname);
      if (!d) return;
      setReplacing(hostname);
      try {
        const r = await api.domainsDnsRecord({ params: { project, app, domain: d.id }, body: { replace: true } });
        const o = added.dnsRecords!;
        setAdded({ ...added, dnsRecords: { ...o, created: [...o.created, ...r.dnsRecords.created], kept: [...o.kept, ...r.dnsRecords.kept], replaced: [...o.replaced, ...r.dnsRecords.replaced], conflicts: o.conflicts.filter((c) => c.name !== hostname), warning: r.dnsRecords.warning ?? o.warning } });
        onAdded();
      } catch (e) { setProblem(problemOf(e)); }
      setReplacing(null);
    };
    // A record Basecamp made, or found right, needs no instructions: only the names without one show the record to create by hand.
    const o = added.dnsRecords;
    const done = (d: Domain) => !!o && [...o.created, ...o.kept].some((r) => r.name === d.hostname);
    const byHand = both.filter((d) => !done(d));
    const names = both.map((d, i) => <span key={d.id}>{i > 0 && " and "}<span className="mono">{d.hostname}</span></span>);
    return (
      <Dialog title={byHand.length ? "Create the DNS Record" : "Domain Added"} wide onClose={onClose} onSubmit={onClose}
        lede={byHand.length
          ? <>{names} {both.length > 1 ? "are" : "is"} added but pending. Create {byHand.length > 1 ? "these records" : "this record"} at your DNS provider, then choose Verify. DNS changes can take a while to spread.</>
          : <>{names} {both.length > 1 ? "are" : "is"} added, and the DNS {both.length > 1 ? "records are" : "record is"} in place at {dnsProviderLabel(o!.provider)}. The server has already checked once and verifies {both.length > 1 ? "them" : "it"} on its own as soon as DNS has caught up.</>}
        foot={<><span /><button className="btn btn-primary" type="submit">Done</button></>}>
        {added.warning && <div className="well-note well-note-solo"><Icon name="circle-alert" className="icon-sm" />{added.warning}</div>}
        {problem && <ProblemNote problem={problem} />}
        {o && (
          <div className="stack-2">
            {o.created.map((r) => <div className="well-note well-note-solo" key={`c${r.name}`}><Icon name="check" className="icon-sm" />Created <span className="mono">{r.type} {r.name} {r.value}</span> in {o.zone}.{o.replaced.find((x) => x.name === r.name) && ` It replaced ${o.replaced.find((x) => x.name === r.name)!.was.join(", ")}.`}</div>)}
            {o.kept.map((r) => <div className="well-note well-note-solo" key={`k${r.name}`}><Icon name="info" className="icon-sm" /><span className="mono">{r.type} {r.name} {r.value}</span> was already in {o.zone}. It is kept, and removing the domain will not remove it.</div>)}
            {o.conflicts.map((r) => <div className="well-note well-note-solo" key={`x${r.name}`}><Icon name="circle-alert" className="icon-sm" /><span><span className="mono">{r.name}</span> already has <span className="mono">{r.found.join(", ")}</span>, so the record was not created. <button className="btn btn-sm" type="button" disabled={replacing !== null} onClick={() => void replaceAfter(r.name)}>{replacing === r.name ? "Replacing…" : `Replace with ${r.type} ${r.value}`}</button></span></div>)}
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
      {asked && dnsCheck.loading && !dnsCheck.data && <div className="help">Checking your DNS providers…</div>}
      {managed.length > 0 && (
        <div className="field">
          <label className="choice"><input className="check" type="checkbox" checked={makeRecord} onChange={(e) => setMakeRecord(e.target.checked)} /><span className="choice-text"><span className="choice-title">Create the DNS record</span><span className="help"><span className="mono">{managed[0]!.zone}</span> is managed here at {dnsProviderLabel(managed[0]!.provider!)}, so Basecamp adds the A record{managed.length > 1 ? "s" : ""} pointing at this server.{managed.filter((i) => i.state === "right").map((i) => <span key={i.hostname}> <span className="mono">{i.hostname}</span> already points here.</span>)}</span></span></label>
          {makeRecord && clashing.length > 0 && <ReplaceChoice items={clashing} checked={replaceRecord} onChange={setReplaceRecord} />}
        </div>
      )}
      {checked.filter((i) => (i.state === "unmanaged" && i.zone) || i.state === "unreadable").map((i) => <div className="well-note well-note-solo" key={i.hostname}><Icon name={i.state === "unreadable" ? "circle-alert" : "info"} className="icon-sm" />{i.note}</div>)}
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

function DomainCard({ d, onVerify, onEdit, onRemove, onDns, check: fresh, verifying }: { d: Domain; onVerify: () => void; onEdit: () => void; onRemove: () => void; onDns?: () => void; check?: Check; verifying: boolean }) {
  const pending = d.status !== "verified";
  const invalid = !pending && d.misconfiguredSince !== null;
  // What Verify just found, else what the server's own last check found.
  const check: Check | undefined = fresh ?? (d.check && !d.check.passed ? d.check : undefined);
  // Only the owner changes DNS (onDns); a managed zone gets the record made from here instead of by hand.
  const dnsAction = onDns ? domainDnsAction(d) : null;
  const where = d.dns ? `${d.dns.zone} at ${dnsProviderLabel(d.dns.provider)}` : "";
  return (
    <section className="card" aria-label={d.hostname}>
      <div className="card-head">
        <h2 className="card-title"><span className="mono">{d.hostname}</span><DomainStatus d={d} />{d.branch && <span className="help">Preview of <span className="mono">{d.branch}</span></span>}</h2>
        <div className="card-actions">
          {dnsAction === "apply" && <button className="btn btn-primary" type="button" onClick={onDns}><Icon name="check" />Apply Changes</button>}
          {(pending || invalid) && <button className="btn" type="button" onClick={onVerify} disabled={verifying}><Icon name="refresh-cw" />{verifying ? "Checking…" : pending ? "Verify" : "Check Again"}</button>}
          {!pending && !isWildcard(d.hostname) && <a className="btn" href={d.url} target="_blank" rel="noreferrer">Visit<Icon name="arrow-up-right" className="icon-sm" /></a>}
          <Menu label={`Actions for ${d.hostname}`} items={[{ label: "Edit", icon: "link", onSelect: onEdit }, ...(onDns && (pending || invalid) ? [{ label: "DNS Record…", icon: "globe", onSelect: onDns }] : []), { label: "Remove", icon: "trash-2", onSelect: onRemove, danger: true }]} />
        </div>
      </div>
      <div className="card-body stack-4">
        {d.dns && <div className="help">DNS is managed here: <span className="mono">{d.dns.zone}</span> at {dnsProviderLabel(d.dns.provider)}{d.dns.records ? `, where Basecamp made ${d.dns.records === 1 ? "its record" : `${d.dns.records} records`} for this domain` : ""}.</div>}
        {d.redirect && <div className="fg-2">Redirects to <span className="mono">{d.redirect.to}</span> with a {d.redirect.status}, to the same path and query. The app is not reached.</div>}
        {pending ? (
          <>
            <div className="fg-2">
              {dnsAction === "apply" ? <>Basecamp manages <span className="mono">{where}</span>: Apply Changes makes this record there, and asks first if other records are at the name.</>
                : dnsAction === "waiting" ? <>Basecamp made this record in <span className="mono">{where}</span>. DNS can take a few minutes to answer with it.</>
                : "Create this record at your DNS provider."}
              {" "}The server checks on its own and verifies the domain when it finds it; Verify checks now.{isWildcard(d.hostname) && ` ${wildcardNote(d.hostname)}`}
            </div>
            <Dns record={d.record} alternative={d.alternative} />
            {check && (
              <div className="check-result" role="status">
                <div className="medium">{dnsAction === "waiting" ? "Waiting for DNS" : "Not pointing at this server yet"}</div>
                <div>{dnsAction === "waiting" ? <>The record is in <span className="mono">{where}</span>, but its nameservers have not answered with it yet. Nothing to do: the domain verifies itself once they do.</> : check.message}</div>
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
                <div className="fg-2">{dnsAction === "apply" ? <>Apply Changes sets it right in <span className="mono">{where}</span>, or change the record to:</> : "Change the record to:"}</div>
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
  const [dnsFor, setDnsFor] = useState<Domain | null>(null);
  const { user } = useSession();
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
      {dnsFor && <DnsRecordDialog project={projectRef} app={appRef} domain={dnsFor} onClose={() => setDnsFor(null)} onDone={() => { setDnsFor(null); list.reload(); }} />}
      {removing && <RemoveDomainDialog project={projectRef} app={appRef} domain={removing} onClose={() => setRemoving(null)} onRemoved={() => { setRemoving(null); list.reload(); }} />}
      <div className="page-head">
        <div><h1 className="h1">Domains</h1><p className="lede">Serve the app on your own names. Each one is checked against DNS from this server, then gets its certificate. <Learn topic="domains" /></p></div>
        <button className="btn btn-primary" type="button" onClick={() => setAdding(true)} disabled={!list.data}><Icon name="plus" />Add Domain</button>
      </div>
      {(scope.error ?? list.error ?? problem) && <ProblemNote problem={(scope.error ?? list.error ?? problem)!} className="mb-4" />}
      {!list.data ? list.loading && <Skeleton rows={3} /> : list.data.items.length === 0 ? (
        <div className="empty">No custom domains. The app answers only at {app?.url ? <a className="ulink" href={app.url} target="_blank" rel="noreferrer">{new URL(app.url).host}</a> : "its automatic address once it is live"}.</div>
      ) : (
        <div className="stack-4">
          {list.data.items.map((d) => <DomainCard key={d.id} d={d} check={checks[d.id]} verifying={verifying === d.id} onVerify={() => void verify(d)} onEdit={() => setEditing(d)} onRemove={() => setRemoving(d)} {...(user.isOwner && { onDns: () => setDnsFor(d) })} />)}
        </div>
      )}
    </Shell>
  );
}
