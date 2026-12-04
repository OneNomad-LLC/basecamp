import { useEffect, useState, type ReactNode } from "react";
import type { Deployment } from "@onenomad/schema/entities/deployment";
import { api, problemOf, useLoad, type Problem } from "../api.ts";
import { ago, duration, failureTitle, inProgress } from "../format.ts";
import { Link } from "../router.tsx";
import { useSession } from "../session.tsx";
import { appPath, Shell } from "../shell.tsx";
import { Actor, actorName, Avatar, Cmd, Icon, ProblemNote, Prose, Skeleton, Status, toast } from "../ui.tsx";
import { branchOf, canRedeploy, deploymentPath, LogView, RedeployDialog, RollbackDialog, Source, Steps, useAppScope, useDeploymentStream, useEnvironments } from "./parts.tsx";

// S7, the defining screen: status, steps, the live log and, for a failure, the diagnosis first: why, whether production is
// safe, and the command that fixes it. The deployment comes from deploymentsGet once; after that the log stream's `step` and
// `status` events keep it current, and it is read again only when the stream ends (for the failure, the address).

/** A failure stored before task 1.53 repeats the command at the end of nextAction; drop it there, since it sits beside it. */
function fixLabel(nextAction: string, command: string | null): string {
  if (!command) return nextAction;
  const tail = `: \`${command}\`.`;
  return nextAction.endsWith(tail) ? nextAction.slice(0, -tail.length) : nextAction;
}

function TriggeredBy({ d }: { d: Deployment }) {
  const { user } = useSession();
  const a = actorName(d.createdBy);
  if (d.createdBy.type === "token") {
    // The token's label is its name; the person it acts for is named only when that is you.
    return <>Token <span className="mono">{a.name}</span>{a.userId === user.id && <>, acting for<span className="actor"><Avatar id={user.id} /><span className="truncate">{user.email}</span></span></>}</>;
  }
  if (d.createdBy.type === "user") return <>Signed in as<Actor actor={d.createdBy} /></>;
  return <span className="mono">{a.name}</span>;
}

export function DeploymentDetail({ projectRef, appRef, deploymentId, tab }: { projectRef: string; appRef: string; deploymentId: string; tab: "deployment" | "logs" }) {
  const scope = useAppScope(projectRef, appRef);
  const dep = useLoad((signal) => api.deploymentsGet({ params: { deployment: deploymentId as `dep_${string}` }, signal }), [deploymentId]);
  const envs = useEnvironments(projectRef, appRef);
  const stream = useDeploymentStream(deploymentId, dep.reload);
  const [dialog, setDialog] = useState<{ kind: "rollback"; target?: Deployment } | { kind: "redeploy" } | null>(null);
  const [problem, setProblem] = useState<Problem>();

  // The deployment as last read, with what the stream has said since.
  const d: Deployment | undefined = dep.data && {
    ...dep.data,
    status: stream.status?.status ?? dep.data.status,
    finishedAt: stream.status ? stream.status.finishedAt : dep.data.finishedAt,
    steps: [...dep.data.steps.map((s) => stream.steps[s.name] ?? s), ...Object.values(stream.steps).filter((s) => !dep.data!.steps.some((k) => k.name === s.name))],
  };
  const running = !!d && inProgress.has(d.status);

  // Without the stream (a token that may not read logs) an unfinished deployment is re-read instead.
  useEffect(() => {
    if (!running || stream.log.state !== "unavailable") return;
    const t = setInterval(dep.reload, 3000);
    return () => clearInterval(t);
  }, [running, stream.log.state, dep.reload]);
  const log = stream.log;
  // "so far" durations move on their own, also while the stream is quiet (a health check that waits).
  const [, tick] = useState(0);
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [running]);

  const { project, app } = scope.data ?? {};
  const base = project && app ? deploymentPath(project, app, deploymentId) : "";
  const cancel = async () => {
    try { await api.deploymentsCancel({ params: { deployment: deploymentId as `dep_${string}` } }); toast("Cancelled. Traffic stays on the current version."); dep.reload(); } catch (e) { setProblem(problemOf(e)); }
  };

  let actions: ReactNode = null;
  if (d && project && app) {
    const logsBtn = tab === "deployment" && <Link className="btn" to={`${base}/logs`}><Icon name="scroll-text" />Logs</Link>;
    const redeploy = canRedeploy(d) && <button className={`btn${d.status === "failed" || d.status === "cancelled" ? " btn-primary" : ""}`} type="button" onClick={() => setDialog({ kind: "redeploy" })}><Icon name="refresh-cw" />Redeploy</button>;
    if (running) actions = <>{logsBtn}<button className="btn btn-danger" type="button" onClick={cancel}>Cancel</button></>;
    else if (d.status === "live") actions = <>{logsBtn}{redeploy}<button className="btn" type="button" onClick={() => setDialog({ kind: "rollback" })}><Icon name="rotate-ccw" />Roll Back</button>{d.url && <a className="btn btn-primary" href={d.url} target="_blank" rel="noreferrer">Visit<Icon name="arrow-up-right" className="icon-sm" /></a>}</>;
    else if (d.status === "superseded") actions = <>{logsBtn}{redeploy}<button className="btn" type="button" onClick={() => setDialog({ kind: "rollback", target: d })}><Icon name="rotate-ccw" />Roll Back to This</button></>;
    else actions = <>{logsBtn}{redeploy}</>;
  }

  const f = d?.failure;
  const domains = !d ? null : d.url
    ? <a className="ulink actor" href={d.url} target="_blank" rel="noreferrer">{new URL(d.url).host}<Icon name="arrow-up-right" className="icon-sm" /></a>
    : <span className="fg-2">{d.status === "failed" || d.status === "cancelled" ? "None. This version never received traffic." : running ? "Assigned when the health check passes." : d.status === "superseded" ? "None now. A newer version took its place." : "None"}</span>;

  return (
    <Shell nav="Deployments" project={project} app={app}
      crumbs={[{ label: "Deployments", to: project && app ? `${appPath(project, app)}/deployments` : undefined }, { label: deploymentId, mono: true }]}
      subtabs={project && app ? [{ label: "Deployment", to: base }, { label: "Logs", to: `${base}/logs` }] : undefined}>
      {dialog?.kind === "rollback" && project && app && <RollbackDialog project={project} app={app} target={dialog.target} onClose={() => setDialog(null)} />}
      {dialog?.kind === "redeploy" && project && app && d && <RedeployDialog project={project} app={app} from={d} onClose={() => setDialog(null)} />}
      {(scope.error ?? dep.error ?? problem) && <ProblemNote problem={(scope.error ?? dep.error ?? problem)!} className="mb-4" />}
      {!d || !project || !app ? (dep.loading || scope.loading) && <Skeleton rows={5} /> : tab === "logs" ? (
        <section className="card" aria-label="Build and deploy log"><div className="card-head card-head-sm"><h1 className="card-title">Build and Deploy Log</h1><Status status={d.status} /></div><LogView {...log} label="Build and deploy log" /></section>
      ) : (
        <div className="stack-2">
          <section className="card" aria-labelledby="details-title">
            <div className="card-head">
              <h1 className="card-title" id="details-title">Deployment Details</h1>
              <div className="card-actions">{actions}</div>
            </div>
            <div className="card-body">
              <dl className="facts">
                <div><dt className="fact-label">Created</dt><dd className="fact-value"><Actor actor={d.createdBy} /><span className="fg-2">{ago(d.createdAt)}</span></dd></div>
                <div><dt className="fact-label">Status</dt><dd className="fact-value"><Status status={d.status} /></dd></div>
                <div><dt className="fact-label">Duration</dt><dd className="fact-value num"><Icon name="timer" className="icon-sm" />{duration(d.startedAt, d.finishedAt) ?? "Not started"}{d.startedAt && !d.finishedAt ? " so far" : ""}</dd></div>
                <div><dt className="fact-label">Environment</dt><dd className="fact-value"><Icon name="circle-arrow-up" className="icon-sm" />{d.environmentKind === "production" ? "Production" : envs.data ? `Preview ${branchOf(envs.data, d) ?? ""}`.trim() : d.environmentKind}{d.status === "live" && <span className="badge">Current</span>}</dd></div>
                <div className="fact-span-2"><dt className="fact-label">Triggered by</dt><dd className="fact-value"><TriggeredBy d={d} /></dd></div>
                <div className="fact-span-2"><dt className="fact-label">Domains</dt><dd className="fact-value">{domains}</dd></div>
                <div className="fact-span-2">
                  <dt className="fact-label">Source</dt>
                  <dd className="fact-lines">
                    <Source d={d} />
                    {d.rolledBackFrom
                      ? <span className="gitref"><Icon name="rotate-ccw" className="icon-sm" /><span className="fg-2">Rollback of</span><Link className="mono ulink" to={deploymentPath(project, app, d.rolledBackFrom)}>{d.rolledBackFrom}</Link></span>
                      : d.commit
                        ? <span className="gitref fg-2"><span className="truncate">{d.commit.message}</span>{d.commit.author && <span className="nowrap">by {d.commit.author}</span>}<span className="mono truncate">{d.commit.repository}</span></span>
                        : <span className="gitref fg-2"><span className="mono truncate">{d.ref}</span></span>}
                  </dd>
                </div>
              </dl>
            </div>
          </section>

          {f && d.status === "failed" && (
            <section className="diag" aria-labelledby="diag-title">
              <div className="diag-main">
                <Icon name="circle-x" />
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
          )}

          {f && d.status === "cancelled" && (
            <div className="alert-card"><Icon name="circle-x" /><div><span className="medium">Cancelled.</span> <span className="fg-2"><Prose text={f.reason} /></span></div></div>
          )}

          {d.status === "live" && (
            <div className="banner-ok" role="status"><Icon name="circle-check" />
              <span>Live{d.url && <> at <a className="ulink" href={d.url} target="_blank" rel="noreferrer">{new URL(d.url).host}</a></>}{d.finishedAt && <> since {new Date(d.finishedAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false })}</>}. Traffic switched to this version once its health check passed.</span>
            </div>
          )}

          <Steps d={d} log={log} />
        </div>
      )}
    </Shell>
  );
}
