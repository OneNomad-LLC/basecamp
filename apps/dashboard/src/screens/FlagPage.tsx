import { useEffect, useState } from "react";
import type { Evaluation } from "@onenomad/schema/flags/evaluate";
import type { FlagType } from "@onenomad/schema/flags/evaluate";
import { flagLimits, type Flag, type FlagEnvironment } from "@onenomad/schema/entities/flag";
import { environmentKinds, type EnvironmentKind } from "@onenomad/schema/entities/environment";
import { api, useLoad, validationProblem, type Problem } from "../api.ts";
import { parseContext, showVariantValue, splitTotal, splitValues, typeLabels } from "../flag-form.ts";
import { ago } from "../format.ts";
import { projectPath, Shell } from "../shell.tsx";
import { Dialog, Icon, Learn, ProblemNote, Skeleton, toast } from "../ui.tsx";
import { draftOf, draftsOf, envLabel, RolloutEditor, RulesEditor, variantsOf, VariantRows, VariantSelect } from "./flags-parts.tsx";
import { PlanDialog } from "./parts.tsx";

// One flag: its variants, and for each environment the on/off switch, the value served while off, the ordered rules, the rollout split, and a tester
// that asks the server what a context would get. Changes apply to apps within seconds: there is no deploy.

function Tester({ project, flag, kind }: { project: string; flag: Flag; kind: EnvironmentKind }) {
  const [text, setText] = useState('{\n  "userId": "user-1"\n}');
  const [result, setResult] = useState<Evaluation>();
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  const run = async () => {
    const parsed = parseContext(text);
    if (!parsed.ok) { setProblem({ message: parsed.message }); setResult(undefined); return; }
    setBusy(true);
    setProblem(undefined);
    try {
      const r = await api.flagsEvaluate({ body: { project, environment: kind, context: parsed.context, flags: [flag.slug] } });
      setResult(r.results[0] as Evaluation | undefined);
    } catch (e) { setProblem(validationProblem(e)); }
    setBusy(false);
  };
  const why: Record<string, string> = { off: "The flag is off.", rule: "A rule matched.", rollout: "The rollout put this context in this share.", fallthrough: "No rule matched and there is no rollout." };
  return (
    <section className="card" aria-label="Evaluate for a context">
      <div className="card-head"><h2 className="card-title">Evaluate for a Context</h2></div>
      <div className="card-body stack-4">
        <p className="help">What an app would get in {envLabel(kind)} for this context, from the saved settings. Context attributes are flat: text, numbers or true and false.</p>
        <textarea className="textarea mono" rows={4} aria-label="Context" spellCheck={false} value={text} onChange={(e) => setText(e.target.value)} />
        <div><button className="btn" type="button" disabled={busy} onClick={() => void run()}>{busy ? "Evaluating…" : "Evaluate"}</button></div>
        {problem && <ProblemNote problem={problem} />}
        {result && (
          <div className="well-note well-note-solo" role="status" aria-live="polite">
            {result.reason === "error"
              ? <span>{result.error ?? "The flag could not be evaluated."}</span>
              : <span>Serves <b className="mono">{showVariantValue(result.value)}</b> (variant <span className="mono">{result.variant}</span>). {why[result.reason] ?? ""}{result.ruleId ? <> Rule <span className="mono">{result.ruleId}</span>.</> : null}</span>}
          </div>
        )}
      </div>
    </section>
  );
}

function EnvironmentPanel({ project, flag, env, onFlag }: { project: string; flag: Flag; env: FlagEnvironment; onFlag: (f: Flag) => void }) {
  const kind = env.environment;
  const locked = flag.archivedAt !== null;
  const [draft, setDraft] = useState(() => draftOf(env));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const params = { project, flag: flag.slug, environment: kind };
  const dirty = JSON.stringify(draft) !== JSON.stringify(draftOf(env));
  const total = draft.rollout ? splitTotal(draft.rollout.split) : 100;

  // The switch saves at once and leaves unsaved edits to the values, rules and rollout alone; "Save Changes" resets the draft to what was saved.
  const patch = async (body: Parameters<typeof api.flagsEnvironmentUpdate>[0]["body"], done: string, resetDraft = false) => {
    setBusy(true);
    setProblem(undefined);
    try {
      const f = await api.flagsEnvironmentUpdate({ params, body });
      onFlag(f);
      toast(done);
      const e = f.environments.find((x) => x.environment === kind);
      if (e && resetDraft) setDraft(draftOf(e));
    } catch (e) { setProblem(validationProblem(e)); }
    setBusy(false);
  };
  const save = () => patch({
    offVariant: draft.offVariant, fallthrough: draft.fallthrough,
    rules: draft.rules.map((r) => ({ ...(r.id ? { id: r.id } : {}), attribute: r.attribute.trim(), operator: r.operator, values: splitValues(r.values), variant: r.variant })),
    rollout: draft.rollout ? { by: draft.rollout.by.trim() || "userId", split: draft.rollout.split } : null,
  }, `${flag.slug} saved in ${envLabel(kind)}. Apps see it within a few seconds.`, true);

  const names = flag.variants.map((v) => v.name);
  const tag = kind;

  return (
    <div className="stack-6">
      <section className="card" aria-label={`${envLabel(kind)} switch`}>
        <div className="card-body">
          <label className="choice-row" htmlFor={`on-${tag}`}>
            <span className="choice-text">
              <span className="choice-title">{envLabel(kind)}: {env.enabled ? "On" : "Off"}</span>
              <span className="help">{env.enabled ? "The rules and the rollout below decide what each caller gets." : <>Off serves <span className="mono">{env.offVariant}</span> to everyone and ignores the rules and the rollout.</>} Changed {ago(env.updatedAt)}.</span>
            </span>
            <input className="switch" id={`on-${tag}`} type="checkbox" role="switch" checked={env.enabled} disabled={locked || busy} onChange={(e) => void patch({ enabled: e.target.checked }, `${flag.slug} is ${e.target.checked ? "on" : "off"} in ${envLabel(kind)}.`)} />
          </label>
        </div>
      </section>

      <section className="card" aria-label={`${envLabel(kind)} values`}>
        <div className="card-head"><h2 className="card-title">Values</h2></div>
        <div className="card-body stack-4">
          <div className="field">
            <label className="label" htmlFor={`off-${tag}`}>When off, serve</label>
            <VariantSelect id={`off-${tag}`} label="When off, serve" flag={flag} value={draft.offVariant} disabled={locked} onChange={(offVariant) => setDraft((d) => ({ ...d, offVariant }))} />
          </div>
          <div className="field">
            <label className="label" htmlFor={`fall-${tag}`}>Otherwise, serve</label>
            <VariantSelect id={`fall-${tag}`} label="Otherwise, serve" flag={flag} value={draft.fallthrough} disabled={locked} onChange={(fallthrough) => setDraft((d) => ({ ...d, fallthrough }))} />
            <span className="help">When the flag is on and no rule matched (and there is no rollout, or the caller has no rollout key).</span>
          </div>
        </div>
      </section>

      <RulesEditor flag={flag} kind={kind} locked={locked} rules={draft.rules} onChange={(rules) => setDraft((d) => ({ ...d, rules }))} />

      <RolloutEditor kind={kind} names={names} locked={locked} rollout={draft.rollout} onChange={(rollout) => setDraft((d) => ({ ...d, rollout }))} />

      {problem && <ProblemNote problem={problem} />}
      <div className="row gap-2">
        <button className="btn btn-primary" type="button" disabled={locked || busy || !dirty || total !== 100} onClick={() => void save()}>{busy ? "Saving…" : "Save Changes"}</button>
        <button className="btn" type="button" disabled={!dirty || busy} onClick={() => setDraft(draftOf(env))}>Discard</button>
      </div>
      <Tester project={project} flag={flag} kind={kind} />
    </div>
  );
}

function EditDialog({ project, flag, onClose, onSaved }: { project: string; flag: Flag; onClose: () => void; onSaved: (f: Flag) => void }) {
  const [description, setDescription] = useState(flag.description);
  const [rows, setRows] = useState(draftsOf(flag));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const type = flag.type as FlagType;
  const save = async () => {
    const parsed = variantsOf(type, rows);
    if (!parsed.ok) { setProblem({ message: parsed.message }); return; }
    setBusy(true);
    setProblem(undefined);
    try {
      onSaved(await api.flagsUpdate({ params: { project, flag: flag.slug }, body: { description: description.trim(), ...(type === "boolean" ? {} : { variants: parsed.variants }) } }));
      toast(`${flag.slug} saved.`);
    } catch (e) { setProblem(validationProblem(e)); setBusy(false); }
  };
  return (
    <Dialog title="Edit Flag" wide onClose={onClose} onSubmit={() => { if (!busy) void save(); }}
      lede={<><span className="mono">{flag.slug}</span> and its type cannot change. A variant that a rule, a rollout, the off value or the fallthrough uses cannot be removed.</>}
      foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit" disabled={busy}>{busy ? "Saving…" : "Save"}</button></>}>
      <div className="field">
        <label className="label" htmlFor="edit-desc">Description</label>
        <textarea className="textarea" id="edit-desc" rows={2} maxLength={flagLimits.descriptionMax} value={description} onChange={(e) => setDescription(e.target.value)} />
      </div>
      {type !== "boolean" && <div className="field"><span className="label">Variants</span><VariantRows type={type} rows={rows} onChange={setRows} /></div>}
      {problem && <ProblemNote problem={problem} />}
    </Dialog>
  );
}

export function FlagPage({ projectRef, flagRef }: { projectRef: string; flagRef: string }) {
  const projectLoad = useLoad(async (signal) => api.projectsGet({ params: { project: projectRef }, signal }), [projectRef]);
  const flagLoad = useLoad(async (signal) => api.flagsGet({ params: { project: projectRef, flag: flagRef }, signal }), [projectRef, flagRef]);
  const [flag, setFlag] = useState<Flag>();
  useEffect(() => setFlag(flagLoad.data), [flagLoad.data]);
  const [kind, setKind] = useState<EnvironmentKind>("production");
  const [dialog, setDialog] = useState<"edit" | "archive" | "unarchive" | null>(null);
  const project = projectLoad.data;
  const archived = flag?.archivedAt != null;
  const env = flag?.environments.find((e) => e.environment === kind);
  const applied = (f: Flag) => { setFlag(f); setDialog(null); };
  return (
    <Shell nav="Flags" project={project} title={flag?.slug ?? "Flag"} crumbs={project ? [{ label: "Flags", to: `${projectPath(project)}/flags` }, { label: flag?.slug ?? flagRef, mono: true }] : undefined}>
      {(flagLoad.error ?? projectLoad.error) && <ProblemNote problem={(flagLoad.error ?? projectLoad.error)!} className="mb-4" />}
      {!flag || !project ? (flagLoad.loading || projectLoad.loading) && <Skeleton rows={4} /> : (
        <div className="stack-6">
          {dialog === "edit" && <EditDialog project={project.slug} flag={flag} onClose={() => setDialog(null)} onSaved={applied} />}
          {dialog === "archive" && (
            <PlanDialog title="Archive Flag" danger submitLabel="Archive Flag" busyLabel="Archiving…" onClose={() => setDialog(null)}
              lede={<>Apps stop receiving <span className="mono">{flag.slug}</span> within seconds and fall back to the default in their code. It can no longer be changed, and its slug stays taken. You can bring it back.</>}
              plan={(signal) => api.flagsArchive({ params: { project: project.slug, flag: flag.slug }, dryRun: true, signal })}
              run={async () => { applied(await api.flagsArchive({ params: { project: project.slug, flag: flag.slug } })); toast(`${flag.slug} is archived.`); }} />
          )}
          {dialog === "unarchive" && (
            <PlanDialog title="Unarchive Flag" submitLabel="Unarchive Flag" busyLabel="Unarchiving…" onClose={() => setDialog(null)}
              lede={<><span className="mono">{flag.slug}</span> comes back with the settings it had, and apps receive it again.</>}
              plan={(signal) => api.flagsUnarchive({ params: { project: project.slug, flag: flag.slug }, dryRun: true, signal })}
              run={async () => { applied(await api.flagsUnarchive({ params: { project: project.slug, flag: flag.slug } })); toast(`${flag.slug} is back.`); }} />
          )}

          <div className="page-head">
            <div>
              <h1 className="h1 mono">{flag.slug}</h1>
              <p className="lede">{flag.description || "No description."} <span className="badge badge-neutral">{typeLabels[flag.type as FlagType] ?? flag.type}</span>{archived && <> <span className="badge badge-neutral">Archived</span></>} <Learn topic="flags" /></p>
            </div>
            <div className="row gap-2">
              <button className="btn" type="button" disabled={archived} onClick={() => setDialog("edit")}><Icon name="settings" />Edit</button>
              {archived
                ? <button className="btn" type="button" onClick={() => setDialog("unarchive")}>Unarchive</button>
                : <button className="btn" type="button" onClick={() => setDialog("archive")}><Icon name="trash-2" />Archive</button>}
            </div>
          </div>

          <section className="card" aria-label="Variants">
            <div className="card-head"><h2 className="card-title">Variants</h2></div>
            <div>
              {flag.variants.map((v) => (
                <div className="list-row" key={v.name} style={{ gridTemplateColumns: "minmax(0, 1fr) minmax(0, 2fr)" }}>
                  <span className="mono medium">{v.name}</span><span className="mono truncate">{showVariantValue(v.value)}</span>
                </div>
              ))}
            </div>
          </section>

          <div className="seg seg-text" role="group" aria-label="Environment" style={{ justifySelf: "start" }}>
            {environmentKinds.map((k) => <button type="button" key={k} aria-pressed={kind === k} onClick={() => setKind(k)}>{envLabel(k)}</button>)}
          </div>
          {env && <EnvironmentPanel key={kind} project={project.slug} flag={flag} env={env} onFlag={setFlag} />}
        </div>
      )}
    </Shell>
  );
}
