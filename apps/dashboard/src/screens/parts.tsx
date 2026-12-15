import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { brand } from "@onenomad/schema/brand";
import type { App } from "@onenomad/schema/entities/app";
import type { Deployment, DeploymentStep } from "@onenomad/schema/entities/deployment";
import type { EnvironmentView } from "@onenomad/schema/entities/environment";
import type { Project } from "@onenomad/schema/entities/project";
import type { DryRunPlan } from "@onenomad/schema/routes/define";
import type { LogLine } from "@onenomad/schema/routes/logs";
import { isNomadApiError } from "@onenomad/sdk/errors";
import { api, problemOf, useLoad, type Problem } from "../api.ts";
import { ago, agoInline, duration, failureTitle, inProgress, logTime, stepLabel } from "../format.ts";
import { Link, navigate } from "../router.tsx";
import { appPath } from "../shell.tsx";
import { ActorMark, Cmd, Dialog, EnvPill, Icon, Menu, ProblemNote, Prose, Status, toast, type MenuItem } from "../ui.tsx";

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

/** An app's environments (production and one preview per branch), so a deployment can say which one it belongs to. */
export function useEnvironments(projectRef: string, appRef: string) {
  return useLoad((signal) => api.environmentsList({ params: { project: projectRef, app: appRef }, signal }).then((r) => r.items), [projectRef, appRef]);
}

/** The branch of the preview a deployment went to; null for production, or when the list is not there (the screens then show the kind). */
export const branchOf = (envs: EnvironmentView[] | undefined, d: Deployment): string | null =>
  d.environmentKind === "production" ? null : envs?.find((e) => e.id === d.environmentId)?.branch ?? null;

export const deploymentPath = (p: Project, a: App, id: string) => `${appPath(p, a)}/deployments/${id}`;

/** The live deployment's status, or Down and since when: a deployment stays `live` while the app has stopped answering its health check. */
export function LiveStatus({ app, live }: { app: App; live: Deployment }) {
  if (!app.downSince) return <Status status={live.status} />;
  return <><Status status="down" /><span className="fg-2" title={new Date(app.downSince).toLocaleString()}>Stopped answering its health check {agoInline(app.downSince)}</span></>;
}

/** Where a deployment's code came from: a folder (ref is the upload's id), or a commit of the GitHub repository. */
export function Source({ d }: { d: Deployment }) {
  if (d.commit) return <span className="gitref"><Icon name="git-commit-horizontal" className="icon-sm" /><span className="mono truncate" title={d.commit.sha}>{d.commit.sha.slice(0, 7)}</span></span>;
  if (d.ref.startsWith("upl_")) return <span className="gitref fg-2"><Icon name="terminal" className="icon-sm" /><span>Folder</span></span>;
  return <span className="gitref"><Icon name="git-commit-horizontal" className="icon-sm" /><span className="mono truncate">{d.ref.slice(0, 7)}</span></span>;
}

export function DepRow({ d, project, app, branch, onRollback, onCancel, onRedeploy }: {
  d: Deployment; project: Project; app: App; branch?: string | null; onRollback?: (d: Deployment) => void; onCancel?: (d: Deployment) => void; onRedeploy?: (d: Deployment) => void;
}) {
  const items: MenuItem[] = [{ label: "Copy ID", icon: "copy", onSelect: () => void navigator.clipboard.writeText(d.id).catch(() => {}) }];
  if (canRedeploy(d) && onRedeploy) items.push({ label: "Redeploy", icon: "refresh-cw", onSelect: () => onRedeploy(d) });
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
          : <>
            {branch && <><Icon name="git-branch" className="icon-sm" /><span className="mono truncate">{branch}</span></>}
            {d.commit
              ? <span className="truncate" title={d.commit.author ? `${d.commit.message} (${d.commit.author})` : d.commit.message}>{d.commit.message}{d.commit.author && <span className="fg-3"> · {d.commit.author}</span>}</span>
              : <span className="truncate">{d.ref.startsWith("upl_") ? `Uploaded with ${brand.cliCommand} deploy` : d.ref}</span>}
          </>}
      </div>
      <div data-c="when"><span className="fg-2 nowrap">{ago(d.createdAt)}</span><ActorMark actor={d.createdBy} /></div>
      <div data-c="more"><Menu label={`Actions for ${d.id}`} items={items} /></div>
    </div>
  );
}

/** A finished deployment that has a source of its own (a rollback reuses another's image and has none). The server decides. */
export const canRedeploy = (d: Deployment) => !inProgress.has(d.status) && !d.rolledBackFrom;

const stepTone = (s: string) => ({ succeeded: "ok", failed: "failed", running: "running", skipped: "skipped" })[s] ?? "waiting";
const stepIcon = (tone: string) => ({ ok: "check", failed: "exclamation", running: "loader-circle", skipped: "minus" })[tone] ?? "circle-dashed";

/** The steps, each opening onto its own log lines (`LogLine.step`). The running step is open, else the failed one. */
export function Steps({ d, log }: { d: Deployment; log: LogState }) {
  const live = inProgress.has(d.status);
  const [open, setOpen] = useState<string | null>(null);
  const defaultOpen = d.steps.find((s) => s.status === "running")?.name ?? d.steps.find((s) => s.status === "failed")?.name ?? null;
  const isOpen = (name: string) => (open ?? defaultOpen) === name;
  return (
    <section className="card" aria-label="Steps">
      {d.steps.map((s) => {
        const tone = stepTone(s.status);
        const time = tone === "waiting" ? "Waiting" : tone === "skipped" ? "Skipped" : `${duration(s.startedAt, s.finishedAt) ?? ""}${s.finishedAt ? "" : " so far"}`;
        const own = log.lines.filter((l) => l.step === s.name);
        // A failure from before steps were recorded on lines, or with its log removed, still has the failure's own tail.
        const panel = own.length || tone === "running"
          ? <LogView {...log} lines={own} label={`${stepLabel(s.name)} output`} />
          : tone === "failed" && d.failure?.step === s.name ? <FailureTail d={d} /> : null;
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

export interface LogState {
  lines: LogLine[];
  state: "connecting" | "following" | "ended" | "reconnecting" | "unavailable";
  problem?: Problem;
}

type StreamEventOf = { event: string; data: unknown };

/**
 * Lines (and, for a deployment, its steps and status) from one of the API's log streams, through the SDK's typed stream. The
 * stream replays what there is, follows, and ends with `end`. A dropped connection is resumed from the last line's timestamp,
 * which is inclusive, so the repeated lines are dropped. A refusal (no logs, nothing running, no access) is final.
 */
function useLogStream(key: string | null, open: (since: string | undefined, signal: AbortSignal) => AsyncIterable<StreamEventOf>, onEvent?: (e: StreamEventOf) => void, onEnd?: () => void): LogState {
  const [lines, setLines] = useState<LogLine[]>([]);
  const [state, setState] = useState<LogState["state"]>("connecting");
  const [problem, setProblem] = useState<Problem>();
  const fns = useRef({ open, onEvent, onEnd });
  fns.current = { open, onEvent, onEnd };
  useEffect(() => {
    if (!key) return;
    const ac = new AbortController();
    const all: LogLine[] = [];
    let pending = false;
    const flush = () => { pending = false; setLines(all.slice()); };
    setLines([]); setState("connecting"); setProblem(undefined);
    (async () => {
      for (let attempt = 0; !ac.signal.aborted; attempt++) {
        const since = all.at(-1)?.timestamp;
        const seen = new Set(all.filter((l) => l.timestamp === since).map((l) => `${l.stream}|${l.line}`));
        try {
          for await (const e of fns.current.open(since, ac.signal)) {
            setState("following");
            if (e.event === "log") {
              const l = e.data as LogLine;
              if (l.timestamp === since && seen.delete(`${l.stream}|${l.line}`)) continue;
              all.push(l);
              if (!pending) { pending = true; requestAnimationFrame(flush); }
            } else if (e.event === "end") {
              flush(); setState("ended"); fns.current.onEnd?.(); return;
            } else fns.current.onEvent?.(e);
          }
          return; // aborted
        } catch (err) {
          if (ac.signal.aborted) return;
          if (isNomadApiError(err) && err.status >= 400 && err.status < 500) { setState("unavailable"); setProblem(problemOf(err)); return; }
          setState("reconnecting");
          await new Promise((r) => setTimeout(r, Math.min(1000 * 2 ** attempt, 10_000)));
        }
      }
    })();
    return () => ac.abort();
  }, [key]);
  return { lines, state, problem };
}

/** A deployment's log, plus its steps and status as the stream reports them (one of each on connect, then each change). */
export function useDeploymentStream(deploymentId: string, onEnd: () => void) {
  const [steps, setSteps] = useState<Record<string, DeploymentStep>>({});
  const [status, setStatus] = useState<{ status: string; finishedAt: string | null } | null>(null);
  useEffect(() => { setSteps({}); setStatus(null); }, [deploymentId]);
  const log = useLogStream(deploymentId,
    (since, signal) => api.deploymentsLogsStream({ params: { deployment: deploymentId as `dep_${string}` }, query: since ? { since } : {}, signal }),
    (e) => {
      if (e.event === "step") { const s = e.data as DeploymentStep; setSteps((cur) => ({ ...cur, [s.name]: s })); }
      else if (e.event === "status") setStatus(e.data as { status: string; finishedAt: string | null });
    },
    onEnd);
  return { log, steps, status };
}

/**
 * A deployment as the screens that follow one show it: read once, then kept current by the log stream's `step` and `status`
 * events (read again when the stream ends, for the failure and the address). Without the stream (a token that may not read
 * logs) an unfinished deployment is re-read instead, and "so far" durations tick on their own.
 */
export function useLiveDeployment(deploymentId: string) {
  const dep = useLoad((signal) => api.deploymentsGet({ params: { deployment: deploymentId as `dep_${string}` }, signal }), [deploymentId]);
  const stream = useDeploymentStream(deploymentId, dep.reload);
  const d: Deployment | undefined = dep.data && {
    ...dep.data,
    status: stream.status?.status ?? dep.data.status,
    finishedAt: stream.status ? stream.status.finishedAt : dep.data.finishedAt,
    steps: [...dep.data.steps.map((s) => stream.steps[s.name] ?? s), ...Object.values(stream.steps).filter((s) => !dep.data!.steps.some((k) => k.name === s.name))],
  };
  const running = !!d && inProgress.has(d.status);
  useEffect(() => {
    if (!running || stream.log.state !== "unavailable") return;
    const t = setInterval(dep.reload, 3000);
    return () => clearInterval(t);
  }, [running, stream.log.state, dep.reload]);
  const [, tick] = useState(0);
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [running]);
  return { dep, d, running, log: stream.log };
}

/** A failure stored before task 1.53 repeats the command at the end of nextAction; drop it there, since it sits beside it. */
function fixLabel(nextAction: string, command: string | null): string {
  if (!command) return nextAction;
  const tail = `: \`${command}\`.`;
  return nextAction.endsWith(tail) ? nextAction.slice(0, -tail.length) : nextAction;
}

/** The diagnosis of a failed deployment, first: why, whether production is safe, and the command that fixes it. */
export function FailureDiagnosis({ d, project, app }: { d: Deployment; project: Project; app: App }) {
  const f = d.failure;
  if (!f || d.status !== "failed") return null;
  return (
    <section className="diag" aria-labelledby="diag-title">
      <div className="diag-main">
        <Icon name="circle-alert" />
        <div>
          <h2 className="diag-title" id="diag-title">{failureTitle(f.kind, f.step)}</h2>
          <p><Prose text={f.reason} link={(id) => deploymentPath(project, app, id)} /></p>
          {f.servingDeploymentId && !f.reason.includes(f.servingDeploymentId) && (
            <p>Production is unaffected. <Link className="mono ulink" to={deploymentPath(project, app, f.servingDeploymentId)}>{f.servingDeploymentId}</Link> is still serving traffic.</p>
          )}
          {!f.servingDeploymentId && <p>No earlier version is live, so the app is not serving traffic.</p>}
        </div>
      </div>
      <div className="diag-fix">
        <span className="fix-label"><Prose text={fixLabel(f.nextAction, f.command)} /></span>
        {f.command && <Cmd prompt text={f.command} />}
      </div>
    </section>
  );
}

/** The running app's own output (appsLogsStream): the last lines, then what it prints. */
/** `from` is where the stream starts (the Observability page links to a moment); once lines arrive, a reconnect resumes from the last one. */
export function useRuntimeLog(project: string, app: string, attempt: number, from?: string) {
  return useLogStream(`${project}/${app}/${attempt}/${from ?? ""}`, (since, signal) => {
    const at = since ?? from;
    return api.appsLogsStream({ params: { project, app }, query: at ? { since: at } : {}, signal });
  });
}

export function LogView({ lines, state, problem, label }: LogState & { label: string }) {
  const [find, setFind] = useState("");
  const pre = useRef<HTMLPreElement>(null);
  const stick = useRef(true);
  const shown = useMemo(() => (find ? lines.filter((l) => l.line.toLowerCase().includes(find.toLowerCase())) : lines), [lines, find]);
  useEffect(() => { if (stick.current && pre.current) pre.current.scrollTop = pre.current.scrollHeight; }, [shown]);
  const onScroll = () => { const el = pre.current; if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24; };
  const copy = () => void navigator.clipboard.writeText(shown.map((l) => l.line).join("\n")).catch(() => {});
  const status = state === "following" ? "following" : state === "reconnecting" ? "connection lost, reconnecting" : state === "connecting" ? "connecting" : null;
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
        {shown.length === 0 ? <span className="t">{state === "following" || state === "connecting" ? "Waiting for output…" : "No output."}</span> : shown.map((l, i) => (
          <span key={i} className={l.stream === "stderr" ? "err" : l.stream === "system" ? "sys" : undefined}><span className="t">{logTime(l.timestamp)}  </span>{l.line}{"\n"}</span>
        ))}
      </pre>
    </>
  );
}

/**
 * A change confirmed by the API's own dry run: its summary, what it would do and its warnings, then the real call. A refusal
 * at the dry run (a rollback with no usable target, a redeploy whose source is gone) shows as the API words it. With
 * `confirmName` the person types that name first, for changes that cannot be undone.
 */
export function PlanDialog({ title, lede, plan, run, submitLabel, busyLabel, cancelLabel = "Cancel", danger = false, confirmName, deps = [], onClose }: {
  title: string; lede: ReactNode; plan: (signal: AbortSignal) => Promise<DryRunPlan>; run: () => Promise<void>;
  /** What the plan depends on: it is asked for again when one of these changes. */
  deps?: unknown[];
  submitLabel: string; busyLabel: string; cancelLabel?: string; danger?: boolean; confirmName?: string; onClose: () => void;
}) {
  const loaded = useLoad(plan, deps);
  const [busy, setBusy] = useState(false);
  const [typed, setTyped] = useState("");
  const [problem, setProblem] = useState<Problem>();
  const go = async () => {
    setBusy(true);
    setProblem(undefined);
    try { await run(); } catch (e) { setProblem(problemOf(e)); setBusy(false); }
  };
  const blocked = loaded.error ?? problem;
  const ready = !!loaded.data && !busy && (!confirmName || typed === confirmName);
  return (
    <Dialog title={title} lede={lede} onClose={onClose} onSubmit={() => { if (ready) void go(); }} wide
      foot={<><button className="btn" type="button" onClick={onClose}>{cancelLabel}</button><button className={`btn ${danger ? "btn-danger-solid" : "btn-primary"}`} type="submit" disabled={!ready}>{busy ? busyLabel : submitLabel}</button></>}>
      {loaded.loading && !loaded.data && !loaded.error && <div className="fg-2">Checking what this would do…</div>}
      {loaded.data && (
        <div className="plan">
          <div className="medium">{loaded.data.summary}</div>
          {loaded.data.wouldDo.length > 0 && (
            <ol className="plan-steps">{loaded.data.wouldDo.map((w, i) => <li key={i}><span className="plan-n num">{i + 1}</span><span>{w.action.charAt(0).toUpperCase() + w.action.slice(1)} <span className="mono">{w.target}</span></span></li>)}</ol>
          )}
          {loaded.data.warnings.map((w, i) => <div className="well-note well-note-solo" key={i}><Icon name="triangle-alert" className="icon-sm" />{w}</div>)}
        </div>
      )}
      {confirmName && loaded.data && (
        <div className="field">
          <label className="label" htmlFor="confirm-name">Type <span className="mono">{confirmName}</span> to confirm</label>
          <input className="input mono" id="confirm-name" autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} />
        </div>
      )}
      {blocked && <ProblemNote problem={blocked} />}
    </Dialog>
  );
}

/** Rollback: the real call waits for the old version to pass its health check (normally under a second, at most 90 seconds). */
export function RollbackDialog({ project, app, target, onClose }: { project: Project; app: App; target?: Deployment; onClose: () => void }) {
  const params = { project: project.id, app: app.id };
  const body = target ? { deploymentId: target.id } : {};
  return (
    <PlanDialog title="Roll Back" submitLabel="Roll Back" busyLabel="Rolling back…" onClose={onClose}
      lede={target ? <>Make <span className="mono">{target.id}</span> live again, without rebuilding.</> : "Make the version that was live before this one live again, without rebuilding."}
      plan={(signal) => api.appsRollback({ params, body, dryRun: true, signal })}
      run={async () => {
        const d = await api.appsRollback({ params, body, timeoutMs: 120_000 });
        toast(d.note ? `Rolled back to ${d.rolledBackFrom ?? d.id}. ${d.note}` : `Rolled back. ${d.rolledBackFrom ?? d.id} is live again.`);
        navigate(deploymentPath(project, app, d.id));
      }} />
  );
}

/** Redeploy: the kept source of an earlier deployment, built again with the app's settings as they are now. */
export function RedeployDialog({ project, app, from, onClose }: { project: Project; app: App; from: Deployment; onClose: () => void }) {
  const params = { project: project.id, app: app.id };
  const body = { fromDeploymentId: from.id };
  return (
    <PlanDialog title="Redeploy" submitLabel="Redeploy" busyLabel="Starting…" onClose={onClose}
      lede={<>Build the source of <span className="mono">{from.id}</span> again with the app's current settings. Traffic stays on the live version until the new one passes its health check.</>}
      plan={(signal) => api.deploymentsCreate({ params, body, dryRun: true, signal })}
      run={async () => {
        const d = await api.deploymentsCreate({ params, body });
        navigate(deploymentPath(project, app, d.id));
      }} />
  );
}
