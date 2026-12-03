import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { brand } from "@nomad-deploy/schema/brand";
import type { App } from "@nomad-deploy/schema/entities/app";
import type { Deployment } from "@nomad-deploy/schema/entities/deployment";
import type { Project } from "@nomad-deploy/schema/entities/project";
import type { DryRunPlan } from "@nomad-deploy/schema/routes/define";
import type { LogLine } from "@nomad-deploy/schema/routes/logs";
import { isNomadApiError } from "@nomad-deploy/sdk/errors";
import { api, problemOf, useLoad, type Problem } from "../api.ts";
import { ago, clock, duration, inProgress, stepLabel } from "../format.ts";
import { Link, navigate } from "../router.tsx";
import { appPath } from "../shell.tsx";
import { ActorMark, Dialog, EnvPill, Icon, Menu, ProblemNote, Status, toast, type MenuItem } from "../ui.tsx";

/** The project and app named in the path, for every screen inside an app. */
export function useAppScope(projectRef: string, appRef: string) {
  return useLoad(async (signal) => {
    const [project, app] = await Promise.all([
      api.projectsGet({ params: { project: projectRef }, signal }),
      api.appsGet({ params: { project: projectRef, app: appRef }, signal }),
    ]);
    return { project, app };
  }, [projectRef, appRef]);
}

export const deploymentPath = (p: Project, a: App, id: string) => `${appPath(p, a)}/deployments/${id}`;

/** Where a deployment's code came from. Phase 1 deploys folders (ref is the upload's id); a git source arrives in phase 2. */
export function Source({ d }: { d: Deployment }) {
  if (d.ref.startsWith("upl_")) return <span className="gitref fg-2"><Icon name="terminal" className="icon-sm" /><span>Folder</span></span>;
  return <span className="gitref"><Icon name="git-commit-horizontal" className="icon-sm" /><span className="mono truncate">{d.ref.slice(0, 7)}</span></span>;
}

export function DepRow({ d, project, app, onRollback, onCancel }: {
  d: Deployment; project: Project; app: App; onRollback?: (d: Deployment) => void; onCancel?: (d: Deployment) => void;
}) {
  const items: MenuItem[] = [{ label: "Copy ID", icon: "copy", onSelect: () => void navigator.clipboard.writeText(d.id).catch(() => {}) }];
  if (d.status === "superseded" && onRollback) items.push({ label: "Roll back to this", icon: "rotate-ccw", onSelect: () => onRollback(d) });
  if (inProgress.has(d.status) && onCancel) items.push({ label: "Cancel", icon: "x", onSelect: () => onCancel(d), danger: true });
  return (
    <div className="list-row dep-row">
      <div data-c="msg" className="truncate"><Link className="row-title mono truncate block" to={deploymentPath(project, app, d.id)}>{d.id}</Link></div>
      <div data-c="status" className="actor"><Status status={d.status} /><span className="fg-2 num">{duration(d.startedAt, d.finishedAt) ?? ""}</span></div>
      <div data-c="env"><EnvPill kind={d.environmentKind} current={d.status === "live"} /></div>
      <div data-c="sha"><Source d={d} /></div>
      <div data-c="branch" className="gitref fg-2">
        {d.rolledBackFrom
          ? <><Icon name="rotate-ccw" className="icon-sm" /><span className="truncate">Rollback of <span className="mono">{d.rolledBackFrom}</span></span></>
          : <span className="truncate">{d.ref.startsWith("upl_") ? `Uploaded with ${brand.cliCommand} deploy` : d.ref}</span>}
      </div>
      <div data-c="when"><span className="fg-2 nowrap">{ago(d.createdAt)}</span><ActorMark actor={d.createdBy} /></div>
      <div data-c="more"><Menu label={`Actions for ${d.id}`} items={items} /></div>
    </div>
  );
}

const stepTone = (s: string) => ({ succeeded: "ok", failed: "failed", running: "running", skipped: "skipped" })[s] ?? "waiting";
const stepIcon = (tone: string) => ({ ok: "check", failed: "x", running: "loader-circle", skipped: "minus" })[tone] ?? "circle-dashed";

/** The four steps. The API's log lines do not say which step wrote them, so the whole log opens under the running step, and a failed step shows the failure's own tail. */
export function Steps({ d, log }: { d: Deployment; log?: ReactNode }) {
  const live = inProgress.has(d.status);
  const [open, setOpen] = useState<string | null>(null);
  const defaultOpen = d.steps.find((s) => s.status === "running")?.name ?? d.steps.find((s) => s.status === "failed")?.name ?? null;
  const isOpen = (name: string) => (open ?? defaultOpen) === name;
  return (
    <section className="card" aria-label="Steps">
      {d.steps.map((s) => {
        const tone = stepTone(s.status);
        const time = tone === "waiting" ? "Waiting" : tone === "skipped" ? "Skipped" : `${duration(s.startedAt, s.finishedAt) ?? ""}${s.finishedAt ? "" : " so far"}`;
        const panel = tone === "running" ? log : tone === "failed" && d.failure?.step === s.name ? <FailureTail d={d} /> : null;
        return (
          <div className="step" data-s={tone} data-open={isOpen(s.name) && panel ? "" : undefined} key={s.name}>
            <button className="step-head" type="button" aria-expanded={!!panel && isOpen(s.name)} disabled={!panel} onClick={() => setOpen(isOpen(s.name) ? "" : s.name)}>
              <Icon name="chevron-right" /><span className="step-name">{stepLabel(s.name)}</span><span className="step-time num">{time}</span>
              <span className="step-state"><Icon name={stepIcon(tone)} className={tone === "ok" || tone === "failed" ? "icon-xs" : ""} /></span>
            </button>
            {panel && isOpen(s.name) && <div className="step-panel">{tone === "running" && live && <div className="progress" role="progressbar" aria-label={`${stepLabel(s.name)} in progress`} />}{panel}</div>}
          </div>
        );
      })}
    </section>
  );
}

function FailureTail({ d }: { d: Deployment }) {
  const f = d.failure!;
  if (f.logsHidden) return <div className="log-bar">This token may not read logs, so the failing step's output is hidden.</div>;
  if (f.lastLines.length === 0) return <div className="log-bar">The step printed nothing before it failed.</div>;
  return (
    <>
      <div className="log-bar"><span className="num">Last {f.lastLines.length} lines of {stepLabel(f.step)}</span></div>
      <pre className="log" tabIndex={0} aria-label={`${stepLabel(f.step)} output`}>{f.lastLines.join("\n")}</pre>
    </>
  );
}

/**
 * A deployment's log over the SDK's typed stream. The stream sends the whole log, then follows it, then ends with `end`; for a
 * finished deployment it sends everything and ends at once. A dropped connection is resumed from the last line's timestamp,
 * which is inclusive, so the repeated lines are dropped.
 */
export function useDeploymentLog(deploymentId: string | null, onEnd: () => void) {
  const [lines, setLines] = useState<LogLine[]>([]);
  const [state, setState] = useState<"following" | "ended" | "reconnecting" | "removed">("following");
  const [problem, setProblem] = useState<Problem>();
  const endRef = useRef(onEnd);
  endRef.current = onEnd;
  useEffect(() => {
    if (!deploymentId) return;
    const ac = new AbortController();
    const all: LogLine[] = [];
    let pending = false;
    const flush = () => { pending = false; setLines(all.slice()); };
    (async () => {
      for (let attempt = 0; !ac.signal.aborted; attempt++) {
        const since = all.at(-1)?.timestamp;
        const seen = new Set(all.filter((l) => l.timestamp === since).map((l) => `${l.stream}|${l.line}`));
        try {
          for await (const e of api.deploymentsLogsStream({ params: { deployment: deploymentId as `dep_${string}` }, query: since ? { since } : {}, signal: ac.signal })) {
            if (e.event === "log") {
              if (e.data.timestamp === since && seen.delete(`${e.data.stream}|${e.data.line}`)) continue;
              all.push(e.data);
              if (!pending) { pending = true; requestAnimationFrame(flush); }
            } else if (e.event === "end") {
              flush(); setState("ended"); endRef.current(); return;
            }
          }
          return; // aborted
        } catch (err) {
          if (ac.signal.aborted) return;
          if (isNomadApiError(err) && (err.code === "log_removed" || err.status === 404 || err.status === 403)) {
            setState(err.code === "log_removed" ? "removed" : "ended"); setProblem(problemOf(err)); return;
          }
          setState("reconnecting");
          await new Promise((r) => setTimeout(r, Math.min(1000 * 2 ** attempt, 10_000)));
          setState("following");
        }
      }
    })();
    return () => ac.abort();
  }, [deploymentId]);
  return { lines, state, problem };
}

export function LogView({ lines, state, problem, label }: ReturnType<typeof useDeploymentLog> & { label: string }) {
  const [find, setFind] = useState("");
  const pre = useRef<HTMLPreElement>(null);
  const stick = useRef(true);
  const shown = useMemo(() => (find ? lines.filter((l) => l.line.toLowerCase().includes(find.toLowerCase())) : lines), [lines, find]);
  useEffect(() => { if (stick.current && pre.current) pre.current.scrollTop = pre.current.scrollHeight; }, [shown]);
  const onScroll = () => { const el = pre.current; if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24; };
  const copy = () => void navigator.clipboard.writeText(shown.map((l) => l.line).join("\n")).catch(() => {});
  const status = state === "following" ? "following" : state === "reconnecting" ? "connection lost, reconnecting" : null;
  return (
    <>
      <div className="log-bar">
        <button className="more" type="button" aria-label="Copy these lines" onClick={copy}><Icon name="copy" /></button>
        <span className="num" aria-live="polite">{find ? `${shown.length} of ${lines.length} lines` : `${lines.length} lines`}{status ? `, ${status}` : ""}</span>
        <div className="search">
          <Icon name="search" />
          <input className="input input-sm" type="search" placeholder="Find in logs" aria-label="Find in logs" value={find} onChange={(e) => setFind(e.target.value)} />
        </div>
      </div>
      {problem && <div className="log-bar">{problem.message}</div>}
      <pre className="log log-scroll" ref={pre} onScroll={onScroll} tabIndex={0} aria-label={label}>
        {shown.length === 0 ? <span className="t">{state === "following" ? "Waiting for output…" : "No output."}</span> : shown.map((l, i) => (
          <span key={i} className={l.stream === "stderr" ? "err" : l.stream === "system" ? "sys" : undefined}><span className="t">{clock(l.timestamp)}  </span>{l.line}{"\n"}</span>
        ))}
      </pre>
    </>
  );
}

/**
 * Rollback, with the API's dry run as the confirmation: what it would do and any warnings, then the real call. The real call
 * waits for the old version to pass its health check (normally under a second, at most 90 seconds).
 */
export function RollbackDialog({ project, app, target, onClose, onDone }: {
  project: Project; app: App; target?: Deployment; onClose: () => void; onDone: (d: Deployment, note: string | null) => void;
}) {
  const params = { project: project.id, app: app.id };
  const body = target ? { deploymentId: target.id } : {};
  const plan = useLoad<DryRunPlan>((signal) => api.appsRollback({ params, body, dryRun: true, signal }), [project.id, app.id, target?.id]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const go = async () => {
    setBusy(true);
    setProblem(undefined);
    try {
      const d = await api.appsRollback({ params, body, timeoutMs: 120_000 });
      onDone(d, d.note);
    } catch (e) { setProblem(problemOf(e)); setBusy(false); }
  };
  const blocked = plan.error ?? problem;
  return (
    <Dialog title="Roll Back" lede={target ? <>Make <span className="mono">{target.id}</span> live again, without rebuilding.</> : "Make the version that was live before this one live again, without rebuilding."}
      onClose={onClose} onSubmit={go} wide
      foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit" disabled={busy || !plan.data}>{busy ? "Rolling back…" : "Roll Back"}</button></>}>
      {plan.loading && !plan.data && !plan.error && <div className="fg-2">Checking what a rollback would do…</div>}
      {plan.data && (
        <div className="plan">
          <div className="medium">{plan.data.summary}</div>
          {plan.data.wouldDo.length > 0 && (
            <ol className="plan-steps">{plan.data.wouldDo.map((w, i) => <li key={i}><span className="plan-n num">{i + 1}</span><span>{w.action.charAt(0).toUpperCase() + w.action.slice(1)} <span className="mono">{w.target}</span></span></li>)}</ol>
          )}
          {plan.data.warnings.map((w, i) => <div className="well-note well-note-solo" key={i}><Icon name="triangle-alert" className="icon-sm" />{w}</div>)}
        </div>
      )}
      {blocked && <ProblemNote problem={blocked} />}
    </Dialog>
  );
}

/** The new live deployment after a rollback, with the API's note when the app's saved settings differ from that version's. */
export function afterRollback(project: Project, app: App, d: Deployment, note: string | null) {
  toast(note ? `Rolled back to ${d.rolledBackFrom ?? d.id}. ${note}` : `Rolled back. ${d.rolledBackFrom ?? d.id} is live again.`);
  navigate(deploymentPath(project, app, d.id));
}
