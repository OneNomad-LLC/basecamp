import { useEffect, useState } from "react";
import { deploymentStatuses, type Deployment, type DeploymentStatus } from "@onenomad/schema/entities/deployment";
import { api, problemOf, type Problem } from "../api.ts";
import { statusLabel } from "../format.ts";
import { navigate, useLocation } from "../router.tsx";
import { Shell } from "../shell.tsx";
import { ProblemNote, Skeleton, toast } from "../ui.tsx";
import { branchOf, DepRow, RedeployDialog, RollbackDialog, useAppScope, useEnvironments } from "./parts.tsx";

// The app's deployments, newest first, 20 at a time, with the API's status filter (kept in the address so it survives a reload).

export function Deployments({ projectRef, appRef }: { projectRef: string; appRef: string }) {
  const scope = useAppScope(projectRef, appRef);
  const { path, query } = useLocation();
  const status = (deploymentStatuses as readonly string[]).includes(query.get("status") ?? "") ? query.get("status") as DeploymentStatus : undefined;
  const [items, setItems] = useState<Deployment[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState(false);
  const [rollback, setRollback] = useState<Deployment | null>(null);
  const [redeploy, setRedeploy] = useState<Deployment | null>(null);
  const [tick, setTick] = useState(0);
  const envs = useEnvironments(projectRef, appRef);

  const page = async (after: string | null, signal?: AbortSignal) => {
    const res = await api.deploymentsList({ params: { project: projectRef, app: appRef }, query: { limit: 20, status, cursor: after ?? undefined }, signal });
    setCursor(res.nextCursor);
    return res.items;
  };
  useEffect(() => {
    const ac = new AbortController();
    setItems(null);
    page(null, ac.signal).then((r) => setItems(r), (e: unknown) => { if (!ac.signal.aborted) setProblem(problemOf(e)); });
    return () => ac.abort();
  }, [projectRef, appRef, status, tick]);

  const more = async () => {
    setBusy(true);
    try { const next = await page(cursor); setItems((cur) => [...(cur ?? []), ...next]); } catch (e) { setProblem(problemOf(e)); }
    setBusy(false);
  };
  const cancel = async (d: Deployment) => {
    try { await api.deploymentsCancel({ params: { deployment: d.id } }); toast(`Cancelled ${d.id}. Traffic stays on the current version.`); setTick((t) => t + 1); } catch (e) { setProblem(problemOf(e)); }
  };
  const { project, app } = scope.data ?? {};

  return (
    <Shell nav="Deployments" project={project} app={app} title="Deployments">
      {rollback && project && app && <RollbackDialog project={project} app={app} target={rollback} onClose={() => setRollback(null)} />}
      {redeploy && project && app && <RedeployDialog project={project} app={app} from={redeploy} onClose={() => setRedeploy(null)} />}
      <div className="page-head"><h1 className="h1">Deployments</h1></div>
      <div className="toolbar">
        <div className="select">
          <select aria-label="Status" value={status ?? ""} onChange={(e) => navigate(e.target.value ? `${path}?status=${e.target.value}` : path, { replace: true })}>
            <option value="">Any status</option>
            {deploymentStatuses.map((s) => <option key={s} value={s}>{statusLabel(s)}</option>)}
          </select>
        </div>
      </div>
      {(scope.error ?? problem) && <ProblemNote problem={(scope.error ?? problem)!} className="mb-4" />}
      {!items || !project || !app ? <Skeleton rows={6} /> : items.length === 0 ? (
        <div className="empty">{status ? `No ${statusLabel(status).toLowerCase()} deployments.` : "No deployments yet. Deploy the app's folder and it appears here at once."}</div>
      ) : (
        <>
          <div className="list">{items.map((d) => <DepRow key={d.id} d={d} project={project} app={app} branch={branchOf(envs.data, d)} onRollback={setRollback} onCancel={cancel} onRedeploy={setRedeploy} />)}</div>
          {cursor && <button className="btn load-more" type="button" onClick={more} disabled={busy}>{busy ? "Loading…" : "Load More"}</button>}
        </>
      )}
      {app && <p className="foot-note"><span>The {app.rollbackVersionsKept} most recent versions that were live are kept ready for rollback. Older images are removed to save disk space.</span></p>}
    </Shell>
  );
}
