import { useState } from "react";
import { flagLimits, type Flag } from "@onenomad/schema/entities/flag";
import { environmentKinds, type EnvironmentKind } from "@onenomad/schema/entities/environment";
import { flagTypes, type FlagType } from "@onenomad/schema/flags/evaluate";
import { api, problemOf, useLoad, validationProblem, type Problem } from "../api.ts";
import { parseVariantValue, showVariantValue, typeLabels } from "../flag-form.ts";
import { ago } from "../format.ts";
import { Link, navigate } from "../router.tsx";
import { CopyButton, Dialog, Icon, ProblemNote, Skeleton, toast } from "../ui.tsx";
import { PlanDialog } from "./parts.tsx";

// The parts the account Flags page and the project's Flags tab share: the list with search, and the Create Feature Flag dialog (as Vercel's drawer:
// slug, project, description, type, variants, environments).

export interface FlagProject { id: string; slug: string; name: string }
export const envLabel = (k: EnvironmentKind) => (k === "production" ? "Production" : "Preview");
export const flagPath = (project: { slug: string }, flag: { slug: string }) => `/projects/${encodeURIComponent(project.slug)}/flags/${encodeURIComponent(flag.slug)}`;

export function EnvBadge({ flag, kind }: { flag: Flag; kind: EnvironmentKind }) {
  const on = flag.environments.find((e) => e.environment === kind)?.enabled ?? false;
  return <span className={`badge${on ? "" : " badge-neutral"}`}>{envLabel(kind)} {on ? "on" : "off"}</span>;
}

interface VariantDraft { name: string; value: string }

/** Rows of name and value for a flag that is not boolean: what the flag can serve. */
export function VariantRows({ type, rows, onChange }: { type: FlagType; rows: VariantDraft[]; onChange: (rows: VariantDraft[]) => void }) {
  const set = (i: number, patch: Partial<VariantDraft>) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <div className="stack-2">
      {rows.map((r, i) => (
        <div className="row gap-2" key={i}>
          <input className="input mono" aria-label={`Variant ${i + 1} name`} placeholder="name" autoComplete="off" spellCheck={false} maxLength={40} value={r.name} onChange={(e) => set(i, { name: e.target.value })} style={{ flex: "0 0 38%" }} />
          {type === "json"
            ? <textarea className="textarea mono" aria-label={`Variant ${i + 1} value`} rows={2} placeholder='{"max": 5}' spellCheck={false} value={r.value} onChange={(e) => set(i, { value: e.target.value })} />
            : <input className="input mono" aria-label={`Variant ${i + 1} value`} placeholder={type === "number" ? "10" : "value"} autoComplete="off" spellCheck={false} inputMode={type === "number" ? "decimal" : undefined} value={r.value} onChange={(e) => set(i, { value: e.target.value })} />}
          <button className="more" type="button" aria-label={`Remove variant ${i + 1}`} disabled={rows.length <= 1} onClick={() => onChange(rows.filter((_, j) => j !== i))}><Icon name="trash-2" /></button>
        </div>
      ))}
      <div><button className="btn" type="button" disabled={rows.length >= flagLimits.variants} onClick={() => onChange([...rows, { name: "", value: "" }])}><Icon name="plus" />Add Variant</button></div>
    </div>
  );
}

/** The rows as the API takes them, or the first thing wrong with them. */
export function variantsOf(type: FlagType, rows: VariantDraft[]): { ok: true; variants: { name: string; value: unknown }[] } | { ok: false; message: string } {
  const variants: { name: string; value: unknown }[] = [];
  for (const [i, r] of rows.entries()) {
    const p = parseVariantValue(type, r.value);
    if (!p.ok) return { ok: false, message: `Variant ${i + 1}: ${p.message}` };
    if (!r.name.trim()) return { ok: false, message: `Variant ${i + 1} needs a name.` };
    variants.push({ name: r.name.trim(), value: p.value });
  }
  return { ok: true, variants };
}
export const draftsOf = (flag: Flag): VariantDraft[] => flag.variants.map((v) => ({ name: v.name, value: showVariantValue(v.value) }));

export function CreateFlagDialog({ projects, initialProject, onClose, onCreated }: { projects: FlagProject[]; initialProject: string | null; onClose: () => void; onCreated?: () => void }) {
  const [slug, setSlug] = useState("");
  const [project, setProject] = useState(projects.find((p) => p.slug === initialProject)?.slug ?? projects[0]?.slug ?? "");
  const [description, setDescription] = useState("");
  const [type, setType] = useState<FlagType>("boolean");
  const [rows, setRows] = useState<VariantDraft[]>([{ name: "", value: "" }, { name: "", value: "" }]);
  const [turnOn, setTurnOn] = useState<EnvironmentKind[]>([]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const ready = !busy && slug.trim() !== "" && project !== "";
  const create = async () => {
    const parsed = type === "boolean" ? null : variantsOf(type, rows);
    if (parsed && !parsed.ok) { setProblem({ message: parsed.message }); return; }
    setBusy(true);
    setProblem(undefined);
    try {
      const made = await api.flagsCreate({ params: { project }, body: { slug: slug.trim(), description: description.trim(), type, ...(parsed?.ok ? { variants: parsed.variants } : {}) } });
      // Created off everywhere; the environments ticked here are turned on right after.
      for (const environment of turnOn) await api.flagsEnvironmentUpdate({ params: { project, flag: made.slug, environment }, body: { enabled: true } });
      onCreated?.();
      navigate(flagPath({ slug: project }, made));
    } catch (e) { setProblem(validationProblem(e)); setBusy(false); }
  };
  return (
    <Dialog title="Create Feature Flag" wide onClose={onClose} onSubmit={() => { if (ready) void create(); }}
      lede="A flag is a value your app asks for by name. Change it here and apps see it within seconds, with no deploy."
      foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit" disabled={!ready}>{busy ? "Creating…" : "Create Flag"}</button></>}>
      <div className="field">
        <label className="label" htmlFor="flag-slug">Slug</label>
        <input className="input mono" id="flag-slug" autoComplete="off" spellCheck={false} placeholder="new-checkout" maxLength={flagLimits.slugMax} value={slug} onChange={(e) => setSlug(e.target.value)} />
        <span className="help">What your code asks for. Lowercase letters, digits, dashes and underscores. It cannot change later.</span>
      </div>
      <div className="field">
        <label className="label" htmlFor="flag-project">Project</label>
        <div className="select"><select id="flag-project" value={project} onChange={(e) => setProject(e.target.value)}>
          {projects.map((p) => <option key={p.id} value={p.slug}>{p.name}</option>)}
        </select></div>
      </div>
      <div className="field">
        <label className="label" htmlFor="flag-desc">Description <span className="fg-3">optional</span></label>
        <textarea className="textarea" id="flag-desc" rows={2} maxLength={flagLimits.descriptionMax} value={description} onChange={(e) => setDescription(e.target.value)} />
      </div>
      <div className="field">
        <span className="label" id="flag-type-label">Type</span>
        <div className="seg seg-text" role="group" aria-labelledby="flag-type-label">
          {flagTypes.map((t) => <button type="button" key={t} aria-pressed={type === t} onClick={() => setType(t)}>{typeLabels[t]}</button>)}
        </div>
        <span className="help">{type === "boolean" ? "Two variants, on (true) and off (false)." : "What the flag can serve. Name each variant and give it a value. The first is served while the flag is off, the second when it is on."}</span>
      </div>
      {type !== "boolean" && <VariantRows type={type} rows={rows} onChange={setRows} />}
      <fieldset className="field">
        <legend className="label">Turn On In</legend>
        {environmentKinds.map((k) => (
          <label className="choice" key={k}><input className="check" type="checkbox" checked={turnOn.includes(k)} onChange={() => setTurnOn((s) => (s.includes(k) ? s.filter((x) => x !== k) : [...s, k]))} /><span className="choice-text"><span className="choice-title">{envLabel(k)}</span></span></label>
        ))}
        <span className="help">A new flag is off in both. Rules and rollouts are set on the flag's page.</span>
      </fieldset>
      {problem && <ProblemNote problem={problem} />}
    </Dialog>
  );
}

/** The flags of the given projects (every one, or the one picked), with search and the create dialog. */
export function FlagsList({ projects, slug }: { projects: FlagProject[]; slug: string | null }) {
  const [find, setFind] = useState("");
  const [archived, setArchived] = useState(false);
  const [creating, setCreating] = useState(false);
  const shown = projects.filter((p) => !slug || p.slug === slug);
  const loaded = useLoad(async (signal) => {
    const out: { project: FlagProject; flag: Flag }[] = [];
    let failure: Problem | undefined;
    await Promise.all(shown.map(async (project) => {
      try { for (const flag of (await api.flagsList({ params: { project: project.slug }, query: { archived }, signal })).items) out.push({ project, flag }); } catch (e) { failure = problemOf(e); }
    }));
    if (out.length === 0 && failure) throw new Error(failure.message);
    return out.sort((a, b) => (a.flag.slug < b.flag.slug ? -1 : a.flag.slug > b.flag.slug ? 1 : a.project.slug < b.project.slug ? -1 : 1));
  }, [shown.map((p) => p.id).join(), archived]);
  const q = find.trim().toLowerCase();
  const items = (loaded.data ?? []).filter(({ flag, project }) => !q || flag.slug.includes(q) || flag.description.toLowerCase().includes(q) || project.name.toLowerCase().includes(q));
  const cols = projects.length > 1 ? "minmax(0, 1.6fr) minmax(0, 1fr) 90px 150px 150px 80px" : "minmax(0, 1.8fr) 90px 150px 150px 80px";
  return (
    <>
      {creating && <CreateFlagDialog projects={projects} initialProject={slug} onClose={() => setCreating(false)} onCreated={loaded.reload} />}
      <div className="toolbar">
        <div className="search grow">
          <Icon name="search" />
          <input className="input" type="search" placeholder="Search flags" aria-label="Search flags" value={find} onChange={(e) => setFind(e.target.value)} />
        </div>
        <label className="choice"><input className="check" type="checkbox" checked={archived} onChange={(e) => setArchived(e.target.checked)} /><span className="choice-text"><span className="choice-title">Archived</span></span></label>
        <button className="btn btn-primary" type="button" disabled={projects.length === 0} onClick={() => setCreating(true)}><Icon name="plus" />Create Flag</button>
      </div>
      {loaded.error && <ProblemNote problem={loaded.error} className="mb-4" />}
      {!loaded.data ? loaded.loading && <Skeleton rows={3} /> : loaded.data.length === 0 ? (
        <div className="empty">No {archived ? "archived " : ""}flags{slug ? <> for <span className="mono">{slug}</span></> : ""} yet. Create one and ask for it from your app with <span className="mono">@onenomad/flags</span>.</div>
      ) : items.length === 0 ? <div className="empty">No flag matches “{find}”.</div> : (
        <div className="card">
          <div className="list-row list-head" style={{ gridTemplateColumns: cols }}>
            <span>Flag</span>{projects.length > 1 && <span>Project</span>}<span>Type</span><span>Production</span><span>Preview</span><span>Updated</span>
          </div>
          {items.map(({ flag, project }) => (
            <div className="list-row" key={flag.id} style={{ gridTemplateColumns: cols }}>
              <div className="truncate">
                <Link className="row-title mono truncate block" to={flagPath(project, flag)}>{flag.slug}</Link>
                {flag.description && <span className="help truncate block">{flag.description}</span>}
              </div>
              {projects.length > 1 && <span className="truncate">{project.name}</span>}
              <span><span className="badge badge-neutral">{typeLabels[flag.type as FlagType] ?? flag.type}</span></span>
              <span><EnvBadge flag={flag} kind="production" /></span>
              <span><EnvBadge flag={flag} kind="preview" /></span>
              <span className="fg-2">{ago(flag.updatedAt)}</span>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/** Each app's read-only flags token for an environment: shown to those who may read secrets (recorded in the audit log), rotated with a dry run first. */
export function FlagsTokens({ project }: { project: FlagProject }) {
  const apps = useLoad((signal) => api.appsList({ params: { project: project.slug }, query: { limit: 100 }, signal }).then((r) => r.items), [project.slug]);
  const [kind, setKind] = useState<EnvironmentKind>("production");
  const [shown, setShown] = useState<Record<string, string>>({});
  const [rotating, setRotating] = useState<string | null>(null);
  const [problem, setProblem] = useState<Problem>();
  const key = (app: string) => `${app}:${kind}`;
  const reveal = async (app: string) => {
    setProblem(undefined);
    try { const t = await api.flagsTokenGet({ params: { project: project.slug, app }, query: { environment: kind } }); setShown((s) => ({ ...s, [key(app)]: t.token })); } catch (e) { setProblem(problemOf(e)); }
  };
  if (!apps.data?.length) return null;
  return (
    <section className="card mt-6" aria-label="Flags tokens">
      {rotating && (
        <PlanDialog title="Make a New Flags Token" submitLabel="Make New Token" busyLabel="Making…" onClose={() => setRotating(null)}
          lede={<>The old token for <b>{rotating}</b> in {envLabel(kind)} stops working at once. The running app keeps its last flags until it is deployed again with the new one.</>}
          plan={(signal) => api.flagsTokenRotate({ params: { project: project.slug, app: rotating }, query: { environment: kind }, dryRun: true, signal })}
          run={async () => { const t = await api.flagsTokenRotate({ params: { project: project.slug, app: rotating }, query: { environment: kind } }); setShown((s) => ({ ...s, [key(rotating)]: t.token })); toast("A new flags token is made. Deploy the app so it receives it."); setRotating(null); }} />
      )}
      <div className="card-head">
        <h2 className="card-title">App Tokens</h2>
        <div className="seg seg-text" role="group" aria-label="Environment of the tokens">
          {environmentKinds.map((k) => <button type="button" key={k} aria-pressed={kind === k} onClick={() => setKind(k)}>{envLabel(k)}</button>)}
        </div>
      </div>
      <div className="card-body stack-4">
        <p className="help">Every deploy gives the app <span className="mono">CAMP_FLAGS_URL</span> and its own read-only <span className="mono">CAMP_FLAGS_TOKEN</span> for the environment, so the SDK needs no set-up. A token reads this project's flag definitions and nothing else. Showing one is recorded in the audit log.</p>
        {apps.data.map((a) => (
          <div className="stack-2" key={a.id}>
            <div className="row gap-2">
              <span className="medium grow">{a.name}</span>
              {shown[key(a.slug)] ? <button className="btn" type="button" onClick={() => setShown((s) => { const n = { ...s }; delete n[key(a.slug)]; return n; })}>Hide</button> : <button className="btn" type="button" onClick={() => void reveal(a.slug)}><Icon name="eye" />Reveal</button>}
              <button className="btn" type="button" onClick={() => setRotating(a.slug)}><Icon name="rotate-ccw" />Rotate</button>
            </div>
            {shown[key(a.slug)] && <div className="cmd"><code>{shown[key(a.slug)]}</code><CopyButton text={shown[key(a.slug)]!} /></div>}
          </div>
        ))}
        {problem && <ProblemNote problem={problem} />}
      </div>
    </section>
  );
}
