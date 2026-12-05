import { useState } from "react";
import type { AccountDomain } from "@onenomad/schema/entities/domain";
import { isWildcard } from "@onenomad/schema/entities/domain";
import type { ProjectListItem } from "@onenomad/schema/entities/project";
import { api, problemOf, useLoad, type Problem } from "../api.ts";
import { ago } from "../format.ts";
import { projectFilter } from "../project-filter.ts";
import { useLocation } from "../router.tsx";
import { Dialog, Icon, Menu, ProblemNote, Skeleton, toast } from "../ui.tsx";
import { AccountPage } from "./AccountPage.tsx";
import { AddDomainDialog, DomainStatus, EditRedirectDialog } from "./AppDomains.tsx";
import { PlanDialog } from "./parts.tsx";

// S10, account level: every domain on the projects the caller can see. A domain still belongs to one app, so adding one
// asks for the project and app first, then goes through the same dialog and routes as the app's Domains page.

const certificateLabel = { none: "None (plain http)", pending: "Waiting for DNS", managed: "Automatic" } as const;

function PickAppDialog({ initialProject, onClose, onPicked }: { initialProject: string | null; onClose: () => void; onPicked: (project: string, app: string) => void }) {
  const projects = useLoad<ProjectListItem[]>(async (signal) => (await api.projectsList({ query: { limit: 100 }, signal })).items, []);
  const [chosen, setChosen] = useState(initialProject ?? "");
  const [app, setApp] = useState("");
  const apps = projects.data?.find((p) => p.slug === chosen)?.apps ?? [];
  return (
    <Dialog title="Add Domain" onClose={onClose} onSubmit={() => { if (chosen && app) onPicked(chosen, app); }}
      lede="A domain serves one app. Choose the project and the app it belongs to."
      foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit" disabled={!chosen || !app}>Continue</button></>}>
      {projects.error && <ProblemNote problem={projects.error} />}
      <div className="field">
        <label className="label" htmlFor="domain-project">Project</label>
        <div className="select"><select id="domain-project" value={chosen} onChange={(e) => { setChosen(e.target.value); setApp(""); }}>
          <option value="">Choose a project</option>
          {projects.data?.map((p) => <option key={p.id} value={p.slug}>{p.name}</option>)}
        </select></div>
      </div>
      <div className="field">
        <label className="label" htmlFor="domain-app">App</label>
        <div className="select"><select id="domain-app" value={app} disabled={!chosen} onChange={(e) => setApp(e.target.value)}>
          <option value="">{chosen && apps.length === 0 ? "This project has no apps" : "Choose an app"}</option>
          {apps.map((a) => <option key={a.id} value={a.slug}>{a.name}</option>)}
        </select></div>
      </div>
    </Dialog>
  );
}

export function AccountDomains() {
  const { query } = useLocation();
  const slug = projectFilter(query);
  const list = useLoad((signal) => api.domainsListAll({ ...(slug && { query: { project: slug } }), signal }), [slug]);
  const [find, setFind] = useState("");
  const [picking, setPicking] = useState(false);
  const [target, setTarget] = useState<{ project: string; app: string } | null>(null);
  const [editing, setEditing] = useState<AccountDomain | null>(null);
  const [removing, setRemoving] = useState<AccountDomain | null>(null);
  const [verifying, setVerifying] = useState<string | null>(null);
  const [problem, setProblem] = useState<Problem>();

  const needle = find.trim().toLowerCase();
  const items = (list.data?.items ?? []).filter((d) => !needle || [d.hostname, d.project.slug, d.project.name, d.app.slug, d.app.name].some((s) => s.toLowerCase().includes(needle)));
  const at = (d: AccountDomain) => ({ project: d.project.slug, app: d.app.slug });

  const verify = async (d: AccountDomain) => {
    setVerifying(d.id);
    setProblem(undefined);
    try {
      const r = await api.domainsVerify({ params: { ...at(d), domain: d.id } });
      toast(r.check.passed ? `${d.hostname} is verified. ${r.check.message}` : `${d.hostname} is not pointing at this server yet. ${r.check.message}`);
      list.reload();
    } catch (e) { setProblem(problemOf(e)); }
    setVerifying(null);
  };

  return (
    <AccountPage nav="Domains" title="Domains" lede="Every domain on your apps, across projects."
      action={<button className="btn btn-primary" type="button" onClick={() => setPicking(true)}><Icon name="plus" />Add Domain</button>}>
      {picking && <PickAppDialog initialProject={slug} onClose={() => setPicking(false)} onPicked={(project, app) => { setPicking(false); setTarget({ project, app }); }} />}
      {target && <AddDomainDialog project={target.project} app={target.app} onClose={() => { setTarget(null); list.reload(); }} onAdded={list.reload} />}
      {editing && <EditRedirectDialog {...at(editing)} domain={editing} onClose={() => setEditing(null)} onSaved={list.reload} />}
      {removing && (
        <PlanDialog title="Remove Domain" danger submitLabel="Remove Domain" busyLabel="Removing…" onClose={() => setRemoving(null)}
          lede={<><span className="mono">{removing.hostname}</span> stops answering at once. The app's automatic address is not affected.</>}
          plan={(signal) => api.domainsRemove({ params: { ...at(removing), domain: removing.id }, dryRun: true, signal })}
          run={async () => { await api.domainsRemove({ params: { ...at(removing), domain: removing.id } }); toast(`${removing.hostname} is removed.`); setRemoving(null); list.reload(); }} />
      )}
      {(list.error ?? problem) && <ProblemNote problem={(list.error ?? problem)!} className="mb-4" />}
      {!list.data ? list.loading && <Skeleton rows={3} /> : list.data.items.length === 0 ? (
        <div className="empty">No custom domains{slug ? <> for <span className="mono">{slug}</span></> : ""} yet. Add one to serve an app on your own name.</div>
      ) : (
        <>
          <div className="toolbar">
            <div className="search grow">
              <Icon name="search" />
              <input className="input" type="search" placeholder="Search domains" aria-label="Search domains" value={find} onChange={(e) => setFind(e.target.value)} />
            </div>
          </div>
          {items.length === 0 ? <div className="empty mt-4">No domain matches “{find}”.</div> : (
            <div className="card mt-4">
              <div className="list-row list-head" style={{ gridTemplateColumns: "minmax(0, 1.4fr) minmax(0, 1fr) 140px 150px 90px 28px" }}><span>Domain</span><span>Project / App</span><span>Environment</span><span>DNS / Certificate</span><span>Added</span><span /></div>
              {items.map((d) => (
                <div className="list-row" key={d.id} style={{ gridTemplateColumns: "minmax(0, 1.4fr) minmax(0, 1fr) 140px 150px 90px 28px" }}>
                  <span><span className="mono">{d.hostname}</span>{d.redirect && <span className="help"> Redirects to <span className="mono">{d.redirect.to}</span> ({d.redirect.status})</span>}{d.misconfiguredSince && <span className="help"><br />DNS no longer points here; it keeps serving. {d.check?.message}</span>}</span>
                  <span>{d.project.name} / {d.app.name}</span>
                  <span>{d.branch ? <>Preview of <span className="mono">{d.branch}</span></> : "Production"}</span>
                  <span><DomainStatus d={d} /><span className="help"> {certificateLabel[d.certificate]}</span></span>
                  <span className="fg-2">{ago(d.createdAt)}</span>
                  <Menu label={`Actions for ${d.hostname}`} items={[
                    ...(d.status !== "verified" || d.misconfiguredSince ? [{ label: verifying === d.id ? "Checking…" : "Verify", icon: "refresh-cw" as const, onSelect: () => void verify(d) }] : isWildcard(d.hostname) ? [] : [{ label: "Visit", icon: "arrow-up-right" as const, onSelect: () => { window.open(d.url, "_blank", "noreferrer"); } }]),
                    { label: "Edit", icon: "link" as const, onSelect: () => setEditing(d) },
                    { label: "Remove", icon: "trash-2" as const, onSelect: () => setRemoving(d), danger: true },
                  ]} />
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </AccountPage>
  );
}
