import { useMemo, useState } from "react";
import { redeployCommand } from "@onenomad/schema/brand";
import { envVarChangeNote, envVarLimits, type EnvVar } from "@onenomad/schema/entities/env-var";
import type { EnvironmentKind } from "@onenomad/schema/entities/environment";
import { api, useLoad, validationProblem, type Problem } from "../api.ts";
import { parseDotenv } from "../dotenv.ts";
import { ago } from "../format.ts";
import { navigate, useLocation } from "../router.tsx";
import { Shell } from "../shell.tsx";
import { ActorMark, Dialog, Icon, Learn, Menu, ProblemNote, Skeleton, toast } from "../ui.tsx";
import { PlanDialog, useAppScope } from "./parts.tsx";

// S9. An app's variables, one list per kind of environment (production, and the one set every preview shares). A secret is
// shown as set and hidden; its value appears only when the API returns it (an owner, a project admin, or a token with
// `secrets:read`), and then only behind a Reveal. A value is never written to a toast, an error or the address. The caller's
// project role is not in the API, so the screen goes by what the API answers: a viewer's list is refused (the refusal is shown
// as the API words it), and a secret whose value came back null is one this person may not change.

type Params = { project: string; app: string; kind: EnvironmentKind };

const kindLabel = (k: EnvironmentKind) => (k === "production" ? "Production" : "Preview");

function VariableDialog({ params, existing, onClose, onSaved }: { params: Params; existing?: EnvVar; onClose: () => void; onSaved: () => void }) {
  const [key, setKey] = useState(existing?.key ?? "");
  const [value, setValue] = useState(existing?.value ?? "");
  const [secret, setSecret] = useState(existing?.secret ?? false);
  const [branch, setBranch] = useState(existing?.branch ?? "");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const save = async () => {
    setBusy(true);
    setProblem(undefined);
    try {
      const res = await api.envSet({ params, body: { key: key.trim(), value, secret, ...(params.kind === "preview" && branch.trim() ? { branch: branch.trim() } : {}) } });
      toast(`${key.trim()} saved. ${res.note}`);
      onSaved();
    } catch (e) { setProblem(validationProblem(e)); setBusy(false); }
  };
  return (
    <Dialog title={existing ? "Edit Variable" : "Add Variable"} onClose={onClose} onSubmit={() => { if (!busy && key.trim()) void save(); }}
      lede={<>For {kindLabel(params.kind).toLowerCase()}. {envVarChangeNote}</>}
      foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit" disabled={busy || !key.trim()}>{busy ? "Saving…" : "Save"}</button></>}>
      <div className="field">
        <label className="label" htmlFor="var-key">Name</label>
        <input className="input mono" id="var-key" autoComplete="off" spellCheck={false} placeholder="DATABASE_URL" maxLength={envVarLimits.keyMaxLength} value={key} disabled={!!existing} onChange={(e) => setKey(e.target.value)} />
      </div>
      {params.kind === "preview" && (
        <div className="field">
          <label className="label" htmlFor="var-branch">Branch <span className="fg-3">(optional)</span></label>
          <input className="input mono" id="var-branch" autoComplete="off" spellCheck={false} placeholder="feature/checkout" maxLength={250} value={branch} disabled={!!existing} onChange={(e) => setBranch(e.target.value)} />
          <span className="help">Leave empty for every preview. With a branch, only the preview of that branch gets this value, in place of the general one of the same name.</span>
        </div>
      )}
      <div className="field">
        <label className="label" htmlFor="var-value">Value</label>
        <textarea className="textarea" id="var-value" rows={4} autoComplete="off" spellCheck={false} placeholder={existing?.secret && existing.value === null ? "Enter a new value" : ""} value={value} onChange={(e) => setValue(e.target.value)} />
        <span className="help">Up to {envVarLimits.valueMaxBytes / 1024} KiB. Line breaks are kept.</span>
      </div>
      <label className="choice-row card" htmlFor="var-secret">
        <span className="choice-text"><span className="choice-title">Secret</span><span className="help">Encrypted at rest and hidden afterwards. Only an owner or a project admin can read or delete it again; anyone who may set variables can replace it.</span></span>
        <input className="switch" id="var-secret" type="checkbox" role="switch" checked={secret} onChange={(e) => setSecret(e.target.checked)} />
      </label>
      {problem && <ProblemNote problem={problem} />}
    </Dialog>
  );
}

function ImportDialog({ params, onClose, onSaved }: { params: Params; onClose: () => void; onSaved: () => void }) {
  const [text, setText] = useState("");
  const [secrets, setSecrets] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const parsed = useMemo(() => parseDotenv(text), [text]);
  const n = parsed.variables.length;
  const tooMany = n > envVarLimits.perAppAndKind;
  const save = async () => {
    setBusy(true);
    setProblem(undefined);
    try {
      const res = await api.envSetMany({ params, body: { variables: parsed.variables.map((v) => ({ key: v.key, value: v.value, ...(secrets ? { secret: true } : {}) })) } });
      toast(`${n} ${n === 1 ? "variable" : "variables"} saved. ${res.note}`);
      onSaved();
    } catch (e) { setProblem(validationProblem(e)); setBusy(false); }
  };
  const ready = n > 0 && !tooMany && parsed.problems.length === 0 && !busy;
  return (
    <Dialog title="Import .env" wide onClose={onClose} onSubmit={() => { if (ready) void save(); }}
      lede={<>Paste the contents of a <span className="mono">.env</span> file into {kindLabel(params.kind).toLowerCase()}. Variables with the same name are replaced; the others are kept. All or none are saved.</>}
      foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit" disabled={!ready}>{busy ? "Importing…" : n > 0 ? `Import ${n} ${n === 1 ? "Variable" : "Variables"}` : "Import"}</button></>}>
      <div className="field">
        <label className="label" htmlFor="env-text">.env contents</label>
        <textarea className="textarea" id="env-text" rows={10} autoComplete="off" spellCheck={false} placeholder={"API_URL=https://api.example.com\nSTRIPE_KEY=..."} value={text} onChange={(e) => setText(e.target.value)} />
      </div>
      <label className="choice"><input className="check" type="checkbox" checked={secrets} onChange={(e) => setSecrets(e.target.checked)} /><span className="choice-text"><span className="choice-title">Store all as secrets</span><span className="help">Hidden after saving. Leave off to keep their current setting (new ones are plain).</span></span></label>
      {text.trim() && (
        <div className="stack-2" aria-live="polite">
          <div className="medium">{n} {n === 1 ? "variable" : "variables"} found</div>
          {tooMany && <div className="field-error">At most {envVarLimits.perAppAndKind} variables can be imported at once.</div>}
          {parsed.repeated.length > 0 && <div className="help">Repeated: the last value of {parsed.repeated.map((k) => <span className="mono" key={k}>{k} </span>)}is used.</div>}
          {parsed.problems.map((p) => <div className="field-error" key={p.line}>Line {p.line}: {p.reason}.</div>)}
        </div>
      )}
      {problem && <ProblemNote problem={problem} />}
    </Dialog>
  );
}

function VarRow({ v, revealed, onReveal, onEdit, onDelete }: { v: EnvVar; revealed: boolean; onReveal: () => void; onEdit: () => void; onDelete: () => void }) {
  const locked = v.secret && v.value === null;
  return (
    <div className="list-row var-row">
      <div className="truncate">
        <span className="row-title mono truncate block">{v.key}</span>
        {v.branch && <span className="badge badge-neutral" title={`Only the preview of ${v.branch} gets this value`}><Icon name="git-branch" className="icon-xs" /><span className="mono">{v.branch}</span></span>}
      </div>
      <div data-c="value">
        {v.secret ? (
          <>
            <span className="badge badge-neutral"><Icon name="lock" className="icon-xs" />Secret</span>
            {v.value !== null && revealed
              ? <span className="mono truncate" title="Only people who may read secrets are shown this">{v.value || "(empty)"}</span>
              : <span className="fg-2 truncate">{v.value === null ? "Set, value hidden" : "Set, hidden"}</span>}
            {v.value !== null && <button className="more" type="button" aria-label={`${revealed ? "Hide" : "Reveal"} the value of ${v.key}`} aria-pressed={revealed} onClick={onReveal}><Icon name="eye" /></button>}
          </>
        ) : <span className="mono truncate">{v.value === "" ? <span className="fg-3">(empty)</span> : v.value}</span>}
      </div>
      <div data-c="who" className="actor fg-2 nowrap"><span>{ago(v.updatedAt)}</span><ActorMark actor={v.updatedBy} /></div>
      <div data-c="more">
        <Menu label={`Actions for ${v.key}`} items={[
          { label: "Edit", icon: "settings", onSelect: onEdit },
          { label: "Delete", icon: "trash-2", onSelect: onDelete, danger: true, disabled: locked },
        ]} />
      </div>
    </div>
  );
}

export function AppVariables({ projectRef, appRef }: { projectRef: string; appRef: string }) {
  const scope = useAppScope(projectRef, appRef);
  const { path, query } = useLocation();
  const kind: EnvironmentKind = query.get("kind") === "preview" ? "preview" : "production";
  const vars = useLoad((signal) => api.envList({ params: { project: projectRef, app: appRef, kind }, signal }), [projectRef, appRef, kind]);
  const [dialog, setDialog] = useState<{ type: "edit"; v?: EnvVar } | { type: "import" } | { type: "delete"; v: EnvVar } | null>(null);
  const [revealed, setRevealed] = useState<Set<string>>(new Set());
  const { project, app } = scope.data ?? {};
  const params: Params = { project: projectRef, app: appRef, kind };
  const done = () => { setDialog(null); vars.reload(); };
  const items = vars.data?.items ?? [];
  const anyLocked = items.some((v) => v.secret && v.value === null);

  const actions = (
    <div className="btn-row">
      <button className="btn" type="button" onClick={() => setDialog({ type: "import" })} disabled={!vars.data}><Icon name="list" />Import .env</button>
      <button className="btn btn-primary" type="button" onClick={() => setDialog({ type: "edit" })} disabled={!vars.data}><Icon name="plus" />Add Variable</button>
    </div>
  );

  return (
    <Shell nav="Variables" project={project} app={app} title="Variables">
      {dialog?.type === "edit" && <VariableDialog params={params} existing={dialog.v} onClose={() => setDialog(null)} onSaved={done} />}
      {dialog?.type === "import" && <ImportDialog params={params} onClose={() => setDialog(null)} onSaved={done} />}
      {dialog?.type === "delete" && (
        <PlanDialog title="Delete Variable" danger submitLabel="Delete Variable" busyLabel="Deleting…" onClose={() => setDialog(null)}
          lede={<>Remove <span className="mono">{dialog.v.key}</span>{dialog.v.branch && <> for the branch <span className="mono">{dialog.v.branch}</span></>} from {kindLabel(kind).toLowerCase()}. It stays in versions that are already running.</>}
          plan={(signal) => api.envDelete({ params: { ...params, key: dialog.v.key }, query: dialog.v.branch ? { branch: dialog.v.branch } : {}, dryRun: true, signal })}
          run={async () => { const r = await api.envDelete({ params: { ...params, key: dialog.v.key }, query: dialog.v.branch ? { branch: dialog.v.branch } : {} }); toast(`${r.key} deleted. ${r.note}`); done(); }} />
      )}
      <div className="page-head">
        <div><h1 className="h1">Variables</h1><p className="lede">{envVarChangeNote} Run <span className="mono">{redeployCommand}</span> to apply them now. <Learn topic="variables" /></p></div>
        {actions}
      </div>
      <div className="toolbar">
        <div className="select">
          <select aria-label="Environment" value={kind} onChange={(e) => navigate(e.target.value === "preview" ? `${path}?kind=preview` : path, { replace: true })}>
            <option value="production">Production</option>
            <option value="preview">Preview (every preview shares these)</option>
          </select>
        </div>
      </div>
      {(scope.error ?? vars.error) && <ProblemNote problem={(scope.error ?? vars.error)!} className="mb-4" />}
      {!vars.data ? vars.loading && <Skeleton rows={4} /> : items.length === 0 ? (
        <div className="empty">No {kindLabel(kind).toLowerCase()} variables yet. Add one, or import a <span className="mono">.env</span> file.</div>
      ) : (
        <div className="list">
          {items.map((v) => (
            <VarRow key={v.id} v={v} revealed={revealed.has(v.id)}
              onReveal={() => setRevealed((s) => { const n = new Set(s); if (!n.delete(v.id)) n.add(v.id); return n; })}
              onEdit={() => setDialog({ type: "edit", v })} onDelete={() => setDialog({ type: "delete", v })} />
          ))}
        </div>
      )}
      {anyLocked && <p className="foot-note"><span><Icon name="lock" className="icon-sm" /> A secret's value is shown only to the owner and project admins, and only they can delete a secret. Developers can add secrets and replace them without seeing the old value.</span></p>}
      {vars.data && <p className="foot-note"><span>{items.length} of {envVarLimits.perAppAndKind} variables. <span className="mono">PORT</span> is set by the server and cannot be changed here.</span></p>}
    </Shell>
  );
}
