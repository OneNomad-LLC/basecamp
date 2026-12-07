import { useState } from "react";
import { Link, useLocation } from "../router.tsx";
import { appPath, Shell } from "../shell.tsx";
import { Icon, ProblemNote, Prose, Skeleton } from "../ui.tsx";
import { LogView, useAppScope, useRuntimeLog } from "./parts.tsx";

// S8. What the running app prints (appsLogsStream): its last lines, then live. Nothing running is the API's 409, shown as it
// words it; the stream also ends when the container stops or a new version replaces it, and can be followed again.

export function AppLogs({ projectRef, appRef }: { projectRef: string; appRef: string }) {
  const scope = useAppScope(projectRef, appRef);
  const [attempt, setAttempt] = useState(0);
  // `?since=` (an ISO time) starts the stream there: the Observability page links to the logs at a moment.
  const { query } = useLocation();
  const since = query.get("since");
  const from = since && !Number.isNaN(Date.parse(since)) ? new Date(since).toISOString() : undefined;
  const log = useRuntimeLog(projectRef, appRef, attempt, from);
  const { project, app } = scope.data ?? {};
  const again = <button className="btn" type="button" onClick={() => setAttempt((n) => n + 1)}><Icon name="refresh-cw" />Follow Again</button>;

  return (
    <Shell nav="Logs" project={project} app={app} title="Logs">
      <div className="page-head"><div><h1 className="h1">Logs</h1><p className="lede">What the live version prints, as it prints it.</p></div></div>
      {scope.error && <ProblemNote problem={scope.error} className="mb-4" />}
      {!app ? scope.loading && <Skeleton rows={3} /> : log.state === "unavailable" && log.problem ? (
        <div className="card">
          <div className="card-body stack-4">
            <div><div className="medium"><Prose text={log.problem.message} /></div>{log.problem.hint && <div className="fg-2"><Prose text={log.problem.hint} /></div>}</div>
          </div>
          <div className="card-foot"><span>Logs appear here once a version is live.</span>{again}</div>
        </div>
      ) : (
        <section className="card" aria-label="Runtime logs">
          <div className="card-head card-head-sm">
            <h2 className="card-title">Runtime Logs</h2>
            {log.state === "ended" ? again : <span className="status" data-s={log.state === "following" ? "live" : "queued"}><span className="dot" />{log.state === "following" ? "Following" : log.state === "reconnecting" ? "Reconnecting" : "Connecting"}</span>}
          </div>
          {from && <div className="log-bar">Lines from {new Date(from).toLocaleString()} on. <Link className="ulink" to={`${appPath(project!, app!)}/logs`}>Show the latest instead</Link></div>}
          {log.state === "ended" && <div className="log-bar">The app stopped or a new version replaced it. Follow again to read the version live now.</div>}
          <LogView {...log} label="Runtime logs" />
        </section>
      )}
    </Shell>
  );
}
