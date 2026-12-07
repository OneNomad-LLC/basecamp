import { useEffect, useState } from "react";
import { isActiveRollout, rolloutLimits, type Rollout, type RolloutStage } from "@onenomad/schema/entities/rollout";
import { api, problemOf, useLoad, type Problem } from "../api.ts";
import { ago } from "../format.ts";
import { Icon, Learn, ProblemNote, toast } from "../ui.tsx";
import { useWhile } from "./data-parts.tsx";
import { PlanDialog } from "./parts.tsx";

// Rolling releases (task 10.5): the release's progress on the deployment page, and the app's settings for them. While a release runs both versions serve and each
// visitor stays on one; the card shows the share, the stage, the new version's 5xx count, and hold, promote and abort. A failed action is a red exclamation (ProblemNote).

type Scope = { project: string; app: string };
const statusText = (r: Rollout): string => ({ progressing: "In progress", held: "Held", completed: "Completed", aborted: "Aborted", rolled_back: "Rolled back" })[r.status];
const rate = (r: Rollout): string => r.errorRate === null ? `${r.errors} of ${r.requests} requests were 5xx (a rollback needs at least ${rolloutLimits.minRequests})` : `${(r.errorRate * 100).toFixed(1)}% of ${r.requests} requests were 5xx (rolls back over ${rolloutLimits.maxErrorRate * 100}%)`;

/** The release this deployment is the new version of, or the old version of. Nothing is shown for a deployment no release touched. */
export function RolloutCard({ scope, deploymentId }: { scope: Scope; deploymentId: string }) {
  const list = useLoad((signal) => api.rolloutsList({ params: scope, signal }), [scope.project, scope.app, deploymentId]);
  const r = list.data?.items.find((x) => x.deploymentId === deploymentId || x.previousDeploymentId === deploymentId);
  const active = !!r && isActiveRollout(r.status);
  useWhile(active, list.reload, 3000);
  const [problem, setProblem] = useState<Problem>();
  const [dialog, setDialog] = useState<"promote" | "abort" | null>(null);
  if (!r) return list.error ? <ProblemNote problem={list.error} /> : null;
  const params = { ...scope, rollout: r.id };
  const act = async (call: () => Promise<unknown>) => { setProblem(undefined); try { await call(); list.reload(); } catch (e) { setProblem(problemOf(e)); } };
  const isNew = r.deploymentId === deploymentId;
  return (
    <section className="card" aria-labelledby="rollout-title">
      <div className="card-head">
        <div className="row gap-2"><h2 className="card-title" id="rollout-title">Rolling Release</h2><Learn topic="rollouts" /></div>
        {active && (
          <div className="card-actions">
            {r.status === "held"
              ? <button className="btn" type="button" onClick={() => void act(() => api.rolloutsResume({ params }))}><Icon name="refresh-cw" />Resume</button>
              : <button className="btn" type="button" onClick={() => void act(() => api.rolloutsHold({ params }))}>Hold</button>}
            <button className="btn btn-primary" type="button" onClick={() => setDialog("promote")}>Promote</button>
            <button className="btn btn-danger" type="button" onClick={() => setDialog("abort")}>Abort</button>
          </div>
        )}
      </div>
      <div className="card-body stack-4">
        <div className="meter">
          <div className="meter-top"><span>{isNew ? "Visitors on this version" : "Visitors on the new version"}</span><span className="num">{r.percent}%</span></div>
          <div className="meter-bar" role="progressbar" aria-valuenow={r.percent} aria-valuemin={0} aria-valuemax={100} aria-label="Share of visitors on the new version"><span style={{ width: `${r.percent}%` }} /></div>
        </div>
        <dl className="facts">
          <div><dt className="fact-label">Status</dt><dd className="fact-value">{statusText(r)}</dd></div>
          <div><dt className="fact-label">Stage</dt><dd className="fact-value num">{active ? `${r.stageIndex + 1} of ${r.stages.length}` : `${r.stages.length} stages`}</dd></div>
          <div className="fact-span-2"><dt className="fact-label">This stage</dt><dd className="fact-value">{rate(r)}</dd></div>
          <div className="fact-span-2"><dt className="fact-label">Next</dt><dd className="fact-value">{r.nextAdvanceAt ? `The next stage starts at ${new Date(r.nextAdvanceAt).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false })}.` : r.status === "held" ? "Held: nothing moves until you resume." : active ? "Waiting for you to promote it." : `Ended ${r.finishedAt ? ago(r.finishedAt) : ""}.`}</dd></div>
          <div className="fact-span-2"><dt className="fact-label">Versions</dt><dd className="fact-value mono">new {r.deploymentId}, old {r.previousDeploymentId}</dd></div>
        </dl>
        {r.reason && <div className="alert-card"><Icon name="circle-alert" /><div className="fg-2">{r.reason}</div></div>}
        {problem && <ProblemNote problem={problem} />}
      </div>
      {dialog === "promote" && (
        <PlanDialog title="Promote Release" submitLabel="Promote" busyLabel="Promoting…" onClose={() => setDialog(null)}
          lede="Move to the next stage now. On the last stage this ends the release and the old version stops."
          plan={(signal) => api.rolloutsPromote({ params, body: {}, dryRun: true, signal })}
          run={async () => { await api.rolloutsPromote({ params, body: {} }); toast("Promoted."); setDialog(null); list.reload(); }} />
      )}
      {dialog === "abort" && (
        <PlanDialog title="Abort Release" danger submitLabel="Abort Release" busyLabel="Aborting…" onClose={() => setDialog(null)}
          lede="Everyone goes back to the old version and the new one stops."
          plan={(signal) => api.rolloutsAbort({ params, dryRun: true, signal })}
          run={async () => { await api.rolloutsAbort({ params }); toast("Aborted. Traffic is back on the old version."); setDialog(null); list.reload(); }} />
      )}
    </section>
  );
}

type Row = { percent: string; waitMinutes: string };
const toRows = (s: RolloutStage[]): Row[] => s.map((x) => ({ percent: String(x.percent), waitMinutes: String(x.waitMinutes) }));

/** The app's rolling release settings: on or off, advance by itself or by hand, and the stages. Saved on its own, like the other groups. */
export function RolloutSettingsCard({ scope }: { scope: Scope }) {
  const loaded = useLoad((signal) => api.rolloutsSettingsGet({ params: scope, signal }), [scope.project, scope.app]);
  const [enabled, setEnabled] = useState(false);
  const [auto, setAuto] = useState(true);
  const [rows, setRows] = useState<Row[]>([]);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const saved = loaded.data;
  useEffect(() => { if (saved) { setEnabled(saved.enabled); setAuto(saved.autoAdvance); setRows(toRows(saved.stages)); } }, [saved]);
  if (!saved) return loaded.error ? <ProblemNote problem={loaded.error} /> : null;

  const stages = rows.map((x) => ({ percent: Number(x.percent), waitMinutes: Number(x.waitMinutes) }));
  const bad = rows.length < 1 || rows.length > rolloutLimits.maxStages
    || stages.some((s, i) => !Number.isInteger(s.percent) || s.percent < 1 || s.percent > 99 || !Number.isInteger(s.waitMinutes) || s.waitMinutes < 0 || s.waitMinutes > rolloutLimits.maxWaitMinutes || (i > 0 && s.percent <= stages[i - 1]!.percent));
  const dirty = enabled !== saved.enabled || auto !== saved.autoAdvance || JSON.stringify(stages) !== JSON.stringify(saved.stages);
  const edit = (i: number, k: keyof Row, v: string) => setRows((all) => all.map((x, j) => (j === i ? { ...x, [k]: v } : x)));
  const save = async () => {
    setSaving(true); setProblem(undefined);
    try { await api.rolloutsSettingsUpdate({ params: scope, body: { enabled, autoAdvance: auto, stages } }); toast("Rolling release settings saved. They apply to the next production deploy."); loaded.reload(); } catch (e) { setProblem(problemOf(e)); }
    setSaving(false);
  };
  return (
    <form className="card" aria-labelledby="rolling-title" onSubmit={(e) => { e.preventDefault(); if (!bad) void save(); }}>
      <div className="card-body stack-4">
        <label className="choice-row" htmlFor="rolling-on">
          <span className="choice-text">
            <span className="settings-title" id="rolling-title">Rolling releases</span>
            <span className="help">A production deploy goes out in stages: the new version gets a share of the visitors (each visitor stays on one version) while the old one keeps running and serves the rest. If the new version's 5xx rate goes over 5% with at least 20 requests in a stage, it rolls back by itself. This needs request metrics on. Applies to the next production deploy.</span>
          </span>
          <input className="switch" id="rolling-on" type="checkbox" role="switch" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        </label>
        {enabled && (
          <>
            <label className="choice-row" htmlFor="rolling-auto">
              <span className="choice-text"><span className="label">Advance by itself</span><span className="help">Off: a release waits at its first stage until someone promotes it.</span></span>
              <input className="switch" id="rolling-auto" type="checkbox" role="switch" checked={auto} onChange={(e) => setAuto(e.target.checked)} />
            </label>
            <fieldset className="stack-2">
              <legend className="label">Stages</legend>
              {rows.map((x, i) => (
                <div className="field-grid" key={i}>
                  <input className="input mono" aria-label={`Stage ${i + 1} share of visitors (percent)`} inputMode="numeric" value={x.percent} onChange={(e) => edit(i, "percent", e.target.value)} />
                  <div className="actor">
                    <input className="input mono" aria-label={`Stage ${i + 1} wait (minutes)`} inputMode="numeric" value={x.waitMinutes} onChange={(e) => edit(i, "waitMinutes", e.target.value)} />
                    <button className="btn btn-ghost" type="button" aria-label={`Remove stage ${i + 1}`} disabled={rows.length < 2} onClick={() => setRows((all) => all.filter((_, j) => j !== i))}><Icon name="x" /></button>
                  </div>
                </div>
              ))}
              <span className="help">Each row is the share of visitors on the new version (1 to 99, rising) and the minutes to stay there. After the last wait, everyone moves to the new version.</span>
              {bad && <span className="field-error"><Icon name="circle-alert" className="icon-sm" /> Give 1 to {rolloutLimits.maxStages} stages, each a whole percent from 1 to 99 above the one before, and a wait of 0 to {rolloutLimits.maxWaitMinutes} minutes.</span>}
              <div><button className="btn" type="button" disabled={rows.length >= rolloutLimits.maxStages} onClick={() => setRows((all) => [...all, { percent: String(Math.min(99, (Number(all.at(-1)?.percent) || 0) + 20)), waitMinutes: "5" }])}><Icon name="plus" />Add Stage</button></div>
            </fieldset>
          </>
        )}
        {problem && <ProblemNote problem={problem} />}
      </div>
      <div className="card-foot">
        <span>{dirty ? "Unsaved changes" : "Saved"}</span>
        <div className="card-actions">
          {dirty && <button className="btn" type="button" onClick={() => { setEnabled(saved.enabled); setAuto(saved.autoAdvance); setRows(toRows(saved.stages)); }}>Reset</button>}
          <button className="btn btn-primary" type="submit" disabled={!dirty || bad || saving}>{saving ? "Saving…" : "Save"}</button>
        </div>
      </div>
    </form>
  );
}
