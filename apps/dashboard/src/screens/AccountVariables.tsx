import { useMemo, useState } from "react";
import { envVarChangeNote, envVarLimits, type EnvVar } from "@onenomad/schema/entities/env-var";
import { environmentKinds, type EnvironmentKind } from "@onenomad/schema/entities/environment";
import type { ProjectListItem } from "@onenomad/schema/entities/project";
import type { SharedEnvVar } from "@onenomad/schema/entities/shared-env-var";
import { api, useLoad, validationProblem, type Problem } from "../api.ts";
import { parseDotenv } from "../dotenv.ts";
import { ago } from "../format.ts";
import { projectFilter } from "../project-filter.ts";
import { Link, navigate, useLocation } from "../router.tsx";
import { useSession } from "../session.tsx";
import { appPath } from "../shell.tsx";
import { Dialog, Icon, ProblemNote, Skeleton, toast } from "../ui.tsx";
import { AccountPage } from "./AccountPage.tsx";
import { PlanDialog } from "./parts.tsx";

// The account's Environment Variables page, as Vercel's team page has it: Projects (every app's own variables, grouped by project, filtered by
// environment and type) and Shared (set once, linked to projects; an app's own variable of the same name wins). A secret's value is never
// shown here: the API does not return a shared secret's value at all, and an app's secret only to those who may read it, which this page does not reveal.

const envLabel = (k: EnvironmentKind) => (k === "production" ? "Production" : "Preview");
type Row = { project: ProjectListItem; app: ProjectListItem["apps"][number]; kind: EnvironmentKind; v: EnvVar };

function ProjectsTab({ projects, slug }: { projects: ProjectListItem[]; slug: string | null }) {
  const [env, setEnv] = useState<EnvironmentKind | "">("");
  const [type, setType] = useState<"" | "plain" | "secret">("");
  const shown = projects.filter((p) => !slug || p.slug === slug);
  // One request per app and environment kind. A refusal (a viewer may not list variables) leaves that app out rather than failing the page.
  const loaded = useLoad(async (signal) => {
    const out: Row[] = [];
    await Promise.all(shown.flatMap((project) => project.apps.flatMap((app) => environmentKinds.map(async (kind) => {
      try {
        const l = await api.envList({ params: { project: project.slug, app: app.slug, kind }, signal });
        for (const v of l.items) out.push({ project, app, kind, v });
      } catch { /* not allowed, or gone: nothing to list */ }
    }))));
    return out;
  }, [projects, slug]);
  const rows = (loaded.data ?? []).filter((r) => (!env || r.kind === env) && (!type || (type === "secret") === r.v.secret));
  return (
    <>
      <div className="toolbar">
        <div className="select"><select aria-label="Environment" value={env} onChange={(e) => setEnv(e.target.value as EnvironmentKind | "")}>
          <option value="">All Environments</option>{environmentKinds.map((k) => <option key={k} value={k}>{envLabel(k)}</option>)}
        </select></div>
        <div className="select"><select aria-label="Type" value={type} onChange={(e) => setType(e.target.value as "" | "plain" | "secret")}>
          <option value="">All Types</option><option value="plain">Plain</option><option value="secret">Secret</option>
        </select></div>
      </div>
      {!loaded.data ? <Skeleton rows={4} /> : shown.map((p) => {
        const mine = rows.filter((r) => r.project.id === p.id).sort((a, b) => (a.app.slug + a.v.key + a.kind < b.app.slug + b.v.key + b.kind ? -1 : 1));
        if (!mine.length) return null;
        return (
          <section key={p.id} className="mb-6" aria-label={p.name}>
            <h2 className="eyebrow">{p.name}</h2>
            <div className="list">
              {mine.map((r) => (
                <div className="list-row var-row" key={r.v.id}>
                  <div className="truncate"><span className="row-title mono truncate block">{r.v.key}</span></div>
                  <div data-c="value">
                    {r.v.secret ? <span className="badge badge-neutral"><Icon name="lock" className="icon-xs" />Secret</span> : <span className="mono truncate">{r.v.value === "" ? <span className="fg-3">(empty)</span> : r.v.value}</span>}
                  </div>
                  <div data-c="who" className="fg-2 truncate" title={`${r.app.name} · ${envLabel(r.kind)}`}>{r.app.name} · {envLabel(r.kind)}</div>
                  <div data-c="more"><Link className="more" to={`${appPath(p, r.app)}/variables${r.kind === "preview" ? "?kind=preview" : ""}`} aria-label={`Open the variables of ${r.app.name}`}><Icon name="settings" /></Link></div>
                </div>
              ))}
            </div>
          </section>
        );
      })}
      {loaded.data && rows.length === 0 && <div className="empty">No variables{slug ? <> for <span className="mono">{slug}</span></> : ""} match. An app's variables are added on the app's Variables page.</div>}
    </>
  );
}

function SharedDialog({ projects, existing, onClose, onSaved }: { projects: ProjectListItem[]; existing?: SharedEnvVar; onClose: () => void; onSaved: () => void }) {
  const [key, setKey] = useState(existing?.key ?? "");
  const [value, setValue] = useState(existing && !existing.secret ? existing.value ?? "" : "");
  const [secret, setSecret] = useState(existing?.secret ?? false);
  const [envs, setEnvs] = useState<EnvironmentKind[]>(existing?.environments ?? ["production", "preview"]);
  const [linked, setLinked] = useState<Set<string>>(new Set(existing?.projects.map((p) => p.slug) ?? []));
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const parsed = useMemo(() => parseDotenv(text), [text]);
  const many = text.trim() !== "";
  const n = parsed.variables.length;
  const toggle = <T,>(set: Set<T>, x: T) => { const s = new Set(set); if (!s.delete(x)) s.add(x); return s; };
  const ready = !busy && envs.length > 0 && (many ? n > 0 && n <= envVarLimits.perAppAndKind && parsed.problems.length === 0 : key.trim() !== "" && (existing !== undefined || value !== ""));
  const save = async () => {
    setBusy(true);
    setProblem(undefined);
    const scope = { environments: envs, projects: [...linked] };
    try {
      if (many) {
        const res = await api.envSharedSetMany({ body: { variables: parsed.variables.map((v) => ({ key: v.key, value: v.value, ...(secret ? { secret: true } : {}), ...scope })) } });
        toast(`${n} ${n === 1 ? "variable" : "variables"} saved. ${res.note}`);
      } else {
        const res = await api.envSharedSet({ body: { key: key.trim(), ...(value !== "" ? { value } : {}), secret, ...scope } });
        toast(`${key.trim()} saved. ${res.note}`);
      }
      onSaved();
    } catch (e) { setProblem(validationProblem(e)); setBusy(false); }
  };
  // Pasting a whole .env into the name field fills the paste box instead, as Vercel's form does.
  const onPasteName = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const t = e.clipboardData.getData("text");
    if (/[\r\n]/.test(t.trim()) || t.includes("=")) { e.preventDefault(); setText(t); }
  };
  return (
    <Dialog title={existing ? "Edit Shared Variable" : "Add Shared Variable"} wide onClose={onClose} onSubmit={() => { if (ready) void save(); }}
      lede={<>Set once for the account and given to every app of the projects you link. An app's own variable of the same name wins. {envVarChangeNote}</>}
      foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit" disabled={!ready}>{busy ? "Saving…" : many ? `Save ${n} ${n === 1 ? "Variable" : "Variables"}` : "Save"}</button></>}>
      {!many && (
        <>
          <div className="field">
            <label className="label" htmlFor="sv-key">Name</label>
            <input className="input mono" id="sv-key" autoComplete="off" spellCheck={false} placeholder="DATABASE_URL" maxLength={envVarLimits.keyMaxLength} value={key} disabled={!!existing} onChange={(e) => setKey(e.target.value)} onPaste={existing ? undefined : onPasteName} />
          </div>
          <div className="field">
            <label className="label" htmlFor="sv-value">Value</label>
            <textarea className="textarea" id="sv-value" rows={3} autoComplete="off" spellCheck={false} placeholder={existing?.secret ? "Leave empty to keep the current value" : ""} value={value} onChange={(e) => setValue(e.target.value)} />
          </div>
        </>
      )}
      <label className="choice-row card" htmlFor="sv-secret">
        <span className="choice-text"><span className="choice-title">Secret</span><span className="help">Encrypted at rest and never shown again, to anyone. To change a secret's value, enter a new one.</span></span>
        <input className="switch" id="sv-secret" type="checkbox" role="switch" checked={secret} onChange={(e) => setSecret(e.target.checked)} />
      </label>
      <fieldset className="field">
        <legend className="label">Environments</legend>
        {environmentKinds.map((k) => (
          <label className="choice" key={k}><input className="check" type="checkbox" checked={envs.includes(k)} onChange={() => setEnvs((s) => (s.includes(k) ? s.filter((x) => x !== k) : [...s, k]))} /><span className="choice-text"><span className="choice-title">{envLabel(k)}</span></span></label>
        ))}
      </fieldset>
      <fieldset className="field">
        <legend className="label">Linked Projects</legend>
        {projects.length === 0 && <span className="help">There are no projects yet.</span>}
        {projects.map((p) => (
          <label className="choice" key={p.id}><input className="check" type="checkbox" checked={linked.has(p.slug)} onChange={() => setLinked((s) => toggle(s, p.slug))} /><span className="choice-text"><span className="choice-title">{p.name}</span></span></label>
        ))}
        <span className="help">Every app in a linked project gets the variable.</span>
      </fieldset>
      <div className="field">
        <label className="label" htmlFor="sv-env">Or paste a .env file</label>
        <textarea className="textarea" id="sv-env" rows={many ? 8 : 3} autoComplete="off" spellCheck={false} disabled={!!existing} placeholder={"API_URL=https://api.example.com\nSTRIPE_KEY=..."} value={text} onChange={(e) => setText(e.target.value)} />
        {many && (
          <div className="stack-2" aria-live="polite">
            <div className="medium">{n} {n === 1 ? "variable" : "variables"} found</div>
            {n > envVarLimits.perAppAndKind && <div className="field-error">At most {envVarLimits.perAppAndKind} variables can be saved at once.</div>}
            {parsed.repeated.length > 0 && <div className="help">Repeated: the last value of {parsed.repeated.join(", ")} is used.</div>}
            {parsed.problems.map((p) => <div className="field-error" key={p.line}>Line {p.line}: {p.reason}.</div>)}
          </div>
        )}
      </div>
      {problem && <ProblemNote problem={problem} />}
    </Dialog>
  );
}

function SharedTab({ projects, slug, isOwner }: { projects: ProjectListItem[]; slug: string | null; isOwner: boolean }) {
  const vars = useLoad((signal) => api.envSharedList({ signal }), []);
  const [dialog, setDialog] = useState<{ type: "edit"; v?: SharedEnvVar } | { type: "delete"; v: SharedEnvVar } | null>(null);
  const done = () => { setDialog(null); vars.reload(); };
  const items = (vars.data?.items ?? []).filter((v) => !slug || v.projects.some((p) => p.slug === slug));
  return (
    <>
      {dialog?.type === "edit" && <SharedDialog projects={projects} existing={dialog.v} onClose={() => setDialog(null)} onSaved={done} />}
      {dialog?.type === "delete" && (
        <PlanDialog title="Delete Shared Variable" danger submitLabel="Delete Variable" busyLabel="Deleting…" onClose={() => setDialog(null)}
          lede={<>Remove <span className="mono">{dialog.v.key}</span> from every project it is linked to. Apps keep it until their next deploy.</>}
          plan={(signal) => api.envSharedDelete({ params: { key: dialog.v.key }, dryRun: true, signal })}
          run={async () => { const r = await api.envSharedDelete({ params: { key: dialog.v.key } }); toast(`${r.key} deleted. ${r.note}`); done(); }} />
      )}
      {isOwner && <div className="toolbar"><button className="btn btn-primary" type="button" onClick={() => setDialog({ type: "edit" })} disabled={!vars.data}><Icon name="plus" />Add Variable</button></div>}
      {vars.error && <ProblemNote problem={vars.error} className="mb-4" />}
      {!vars.data ? vars.loading && <Skeleton rows={4} /> : items.length === 0 ? (
        <div className="empty">No shared variables{slug ? <> for <span className="mono">{slug}</span></> : ""} yet.{isOwner ? " Add one and link it to the projects that should get it." : ""}</div>
      ) : (
        <div className="list">
          {items.map((v) => (
            <div className="list-row var-row" key={v.id}>
              <div className="truncate"><span className="row-title mono truncate block">{v.key}</span></div>
              <div data-c="value">
                {v.secret ? <span className="badge badge-neutral"><Icon name="lock" className="icon-xs" />Secret</span> : <span className="mono truncate">{v.value === "" ? <span className="fg-3">(empty)</span> : v.value}</span>}
                <span className="fg-2 truncate">{v.environments.map((k) => envLabel(k)).join(", ")} · {v.projects.length === 0 ? "No projects" : v.projects.map((p) => p.name).join(", ")}</span>
              </div>
              <div data-c="who" className="fg-2 nowrap">{ago(v.updatedAt)}</div>
              <div data-c="more">
                {isOwner && (
                  <>
                    <button className="more" type="button" aria-label={`Edit ${v.key}`} onClick={() => setDialog({ type: "edit", v })}><Icon name="settings" /></button>
                    <button className="more" type="button" aria-label={`Delete ${v.key}`} onClick={() => setDialog({ type: "delete", v })}><Icon name="trash-2" /></button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

export function AccountVariables() {
  const { query, path } = useLocation();
  const { user } = useSession();
  const tab = query.get("tab") === "shared" ? "shared" : "projects";
  const slug = projectFilter(query);
  const projects = useLoad(async (signal) => (await api.projectsList({ query: { limit: 100 }, signal })).items, []);
  const go = (t: "projects" | "shared") => { const q = new URLSearchParams(query); if (t === "shared") q.set("tab", "shared"); else q.delete("tab"); navigate(`${path}${q.size ? `?${q}` : ""}`, { replace: true }); };
  return (
    <AccountPage nav="Environment Variables" title="Environment Variables" lede="Every app's variables in one place, and variables shared across projects." learn="variables">
      <div className="toolbar">
        <div className="seg seg-text" role="group" aria-label="Variables">
          <button type="button" aria-pressed={tab === "projects"} onClick={() => go("projects")}>Projects</button>
          <button type="button" aria-pressed={tab === "shared"} onClick={() => go("shared")}>Shared</button>
        </div>
      </div>
      {projects.error && <ProblemNote problem={projects.error} className="mb-4" />}
      {!projects.data ? <Skeleton rows={4} /> : tab === "projects" ? <ProjectsTab projects={projects.data} slug={slug} /> : <SharedTab projects={projects.data} slug={slug} isOwner={user.isOwner} />}
    </AccountPage>
  );
}
