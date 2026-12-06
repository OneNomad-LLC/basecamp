import { useEffect, useMemo, useState } from "react";
import { cronLimits, type CronJob, type CronRun, type CronSecret } from "@onenomad/schema/entities/cron";
import { api, problemOf, useLoad, type Problem } from "../api.ts";
import { ago, cronPreview, duration, inZone } from "../format.ts";
import { Shell } from "../shell.tsx";
import { ActorMark, CopyButton, Dialog, Icon, Learn, Menu, ProblemNote, Skeleton, Status, toast } from "../ui.tsx";
import { PlanDialog, useAppScope } from "./parts.tsx";

// An app's cron jobs: the server calls a path of the live production version on a schedule. Each job shows its next run and its
// latest outcome, can be run now, and opens its run history. The schedule input shows the next runs on the chosen zone's clock
// while you type, from the same maths the server uses. The CRON_SECRET is behind a Reveal (and the API's own check: a project
// admin, the owner, or `secrets:read`); a new one reaches the app with its next deploy, and the screen says so.

const ZONES: string[] = typeof Intl.supportedValuesOf === "function" ? ["UTC", ...Intl.supportedValuesOf("timeZone").filter((z) => z !== "UTC")] : ["UTC"];

function JobDialog({ project, app, job, onClose, onSaved }: { project: string; app: string; job?: CronJob; onClose: () => void; onSaved: (note: string | null) => void }) {
  const [schedule, setSchedule] = useState(job?.schedule ?? "");
  const [zone, setZone] = useState(job?.timeZone ?? "UTC");
  const [path, setPath] = useState(job?.path ?? "");
  const [timeout, setTimeoutSeconds] = useState(String(job?.timeoutSeconds ?? cronLimits.timeoutDefaultSeconds));
  const [enabled, setEnabled] = useState(job?.enabled ?? true);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const [from] = useState(() => new Date());
  const preview = useMemo(() => cronPreview(schedule, zone, from), [schedule, zone, from]);
  const seconds = Number(timeout);
  const timeoutBad = !Number.isInteger(seconds) || seconds < 1 || seconds > cronLimits.timeoutMaxSeconds;
  const pathBad = path !== "" && !(path.startsWith("/") && !path.startsWith("//") && !/\s/.test(path));
  const ready = !busy && "runs" in preview && path !== "" && !pathBad && !timeoutBad;
  const save = async () => {
    setBusy(true);
    setProblem(undefined);
    try {
      const params = { project, app };
      const body = { schedule: schedule.trim(), timeZone: zone, path, enabled, timeoutSeconds: seconds };
      const res = job ? await api.cronUpdate({ params: { ...params, job: job.id }, body }) : await api.cronCreate({ params, body });
      onSaved(res.note);
    } catch (e) { setProblem(problemOf(e)); setBusy(false); }
  };
  return (
    <Dialog title={job ? "Edit Cron Job" : "Add Cron Job"} wide onClose={onClose} onSubmit={() => { if (ready) void save(); }}
      lede="The server calls this path on the live production version with GET, and sends the app's CRON_SECRET as a bearer token."
      foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit" disabled={!ready}>{busy ? "Saving…" : job ? "Save" : "Add Job"}</button></>}>
      <div className="field">
        <label className="label" htmlFor="cron-schedule">Schedule</label>
        <input className="input mono" id="cron-schedule" autoComplete="off" spellCheck={false} placeholder="*/15 * * * *" value={schedule} onChange={(e) => setSchedule(e.target.value)} aria-invalid={"error" in preview && !!preview.error || undefined} aria-describedby="cron-preview" />
        <div id="cron-preview" aria-live="polite">
          {"error" in preview
            ? preview.error ? <span className="field-error">{preview.error}</span> : <span className="help">Five fields: minute, hour, day of month, month, day of week. For example <span className="mono">0 9 * * 1-5</span> is 09:00 on weekdays. <span className="mono">@daily</span> and <span className="mono">@hourly</span> work too.</span>
            : <div className="stack-2"><span className="help">Next runs, on the clock of {zone}:</span><ul className="cron-next">{preview.runs.map((r) => <li className="mono" key={r.toISOString()}>{inZone(r, zone)}</li>)}</ul></div>}
        </div>
      </div>
      <div className="field">
        <label className="label" htmlFor="cron-zone">Time zone</label>
        <input className="input mono" id="cron-zone" list="cron-zones" autoComplete="off" spellCheck={false} value={zone} onChange={(e) => setZone(e.target.value)} />
        <datalist id="cron-zones">{ZONES.map((z) => <option key={z} value={z} />)}</datalist>
      </div>
      <div className="field">
        <label className="label" htmlFor="cron-path">Path</label>
        <input className="input mono" id="cron-path" autoComplete="off" spellCheck={false} placeholder="/api/cron/cleanup" value={path} onChange={(e) => setPath(e.target.value)} aria-invalid={pathBad || undefined} aria-describedby={pathBad ? "cron-path-error" : undefined} />
        {pathBad ? <span className="field-error" id="cron-path-error">The path starts with a single / and has no spaces: for example /api/cron/cleanup.</span> : <span className="help">A path of the app, not a full address. A query string is fine.</span>}
      </div>
      <div className="field">
        <label className="label" htmlFor="cron-timeout">Timeout (seconds)</label>
        <input className="input mono" id="cron-timeout" inputMode="numeric" value={timeout} onChange={(e) => setTimeoutSeconds(e.target.value)} aria-invalid={timeoutBad || undefined} />
        {timeoutBad ? <span className="field-error">A whole number from 1 to {cronLimits.timeoutMaxSeconds}.</span> : <span className="help">How long a call may take before it counts as timed out.</span>}
      </div>
      <label className="choice-row card" htmlFor="cron-enabled">
        <span><span className="medium block">Enabled</span><span className="help">Turned off, it does not run on its schedule. Run now still works.</span></span>
        <input className="switch" id="cron-enabled" type="checkbox" role="switch" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
      </label>
      {problem && <ProblemNote problem={problem} />}
    </Dialog>
  );
}

function Runs({ project, app, job, version }: { project: string; app: string; job: CronJob; version: number }) {
  const runs = useLoad((signal) => api.cronRuns({ params: { project, app, job: job.id }, query: { limit: 20 }, signal }), [project, app, job.id, version]);
  if (runs.error) return <ProblemNote problem={runs.error} />;
  if (!runs.data) return <Skeleton rows={2} />;
  if (runs.data.items.length === 0) return <div className="fg-2">No runs yet.</div>;
  return (
    <div className="list">
      <div className="list-row list-head run-row"><span>Started</span><span>Outcome</span><span>Status</span><span>Took</span><span>Note</span></div>
      {runs.data.items.map((r: CronRun) => (
        <div className="list-row run-row" key={r.id}>
          <span title={r.startedAt}>{ago(r.startedAt)}{r.trigger === "manual" && <span className="fg-3"> · run now</span>}</span>
          <Status status={r.outcome} />
          <span className="mono">{r.statusCode ?? "–"}</span>
          <span>{r.durationMs === null ? "–" : r.durationMs < 1000 ? `${r.durationMs} ms` : duration(r.startedAt, r.finishedAt)}</span>
          <span className="fg-2 truncate" title={r.error ?? ""}>{r.error ?? ""}</span>
        </div>
      ))}
      {runs.data.nextCursor && <div className="list-row"><span className="fg-3">Showing the latest 20. Runs are kept for {cronLimits.keepRunsDays} days.</span></div>}
    </div>
  );
}

function JobCard({ job, project, app, open, version, running, onToggle, onRun, onEdit, onEnable, onDelete }: {
  job: CronJob; project: string; app: string; open: boolean; version: number; running: boolean;
  onToggle: () => void; onRun: () => void; onEdit: () => void; onEnable: () => void; onDelete: () => void;
}) {
  const last = job.lastRun;
  return (
    <section className="card" aria-label={`${job.schedule} ${job.path}`}>
      <div className="card-head">
        <h2 className="card-title"><span className="mono">{job.schedule}</span><span className="fg-2 mono truncate">{job.path}</span>{!job.enabled && <span className="badge badge-neutral">Off</span>}{job.source === "vercel.json" && <span className="badge badge-neutral">vercel.json</span>}</h2>
        <div className="card-actions">
          <button className="btn" type="button" onClick={onRun} disabled={running}><Icon name="timer" />{running ? "Running…" : "Run Now"}</button>
          <button className="btn" type="button" onClick={onToggle} aria-expanded={open}><Icon name={open ? "chevron-down" : "chevron-right"} />Runs</button>
          <Menu label={`Actions for ${job.path}`} items={[
            { label: "Edit", icon: "settings", onSelect: onEdit },
            { label: job.enabled ? "Turn off" : "Turn on", icon: "refresh-cw", onSelect: onEnable },
            { label: "Delete", icon: "trash-2", onSelect: onDelete, danger: true },
          ]} />
        </div>
      </div>
      <div className="card-body stack-4">
        <dl className="facts cron-facts">
          <div><dt className="fact-label">Next run</dt><dd className="fact-value">{job.nextRunAt ? <span title={job.nextRunAt}>{inZone(job.nextRunAt, job.timeZone)} <span className="fg-3">{job.timeZone}</span></span> : <span className="fg-2">Off</span>}</dd></div>
          <div><dt className="fact-label">Last run</dt><dd className="fact-value">{last ? <><Status status={last.outcome} /><span className="fg-2">{ago(last.startedAt)}</span></> : <span className="fg-2">Never run</span>}</dd></div>
          <div><dt className="fact-label">Time zone</dt><dd className="fact-value mono">{job.timeZone}</dd></div>
          <div><dt className="fact-label">Changed by</dt><dd className="fact-value actor"><ActorMark actor={job.updatedBy} /><span className="fg-2">{ago(job.updatedAt)}</span></dd></div>
        </dl>
        {last?.error && last.outcome !== "succeeded" && <div className="fg-2">{last.error}</div>}
        {open && <Runs project={project} app={app} job={job} version={version} />}
      </div>
    </section>
  );
}

function SecretCard({ project, app }: { project: string; app: string }) {
  const [secret, setSecret] = useState<CronSecret>();
  const [busy, setBusy] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const reveal = async () => {
    setBusy(true);
    setProblem(undefined);
    try { setSecret(await api.cronSecretGet({ params: { project, app } })); } catch (e) {
      const p = problemOf(e);
      setProblem(p.code === "not_found" ? { message: "This app has no cron secret yet.", hint: "It is made with the app's first cron job." } : p);
    }
    setBusy(false);
  };
  return (
    <section className="card" aria-label="Cron secret">
      {rotating && (
        <PlanDialog title="Make a New Secret" submitLabel="Make New Secret" busyLabel="Making…" onClose={() => setRotating(false)}
          lede="The old secret keeps working until the app is deployed again. Deploy after this so the app and the server agree."
          plan={(signal) => api.cronSecretRotate({ params: { project, app }, dryRun: true, signal })}
          run={async () => { const s = await api.cronSecretRotate({ params: { project, app } }); setSecret(s); toast("A new secret is made. Deploy the app so it receives it."); setRotating(false); }} />
      )}
      <div className="card-head">
        <h2 className="card-title">CRON_SECRET</h2>
        <div className="card-actions">
          {!secret ? <button className="btn" type="button" onClick={() => void reveal()} disabled={busy}><Icon name="eye" />{busy ? "Checking…" : "Reveal"}</button> : <button className="btn" type="button" onClick={() => setSecret(undefined)}>Hide</button>}
          <button className="btn" type="button" onClick={() => setRotating(true)}><Icon name="rotate-ccw" />Rotate</button>
        </div>
      </div>
      <div className="card-body stack-4">
        <div className="fg-2">The server sends this as <span className="mono">Authorization: Bearer …</span> on every call, and the app reads it from <span className="mono">CRON_SECRET</span>. Showing it is recorded in the audit log. A new secret reaches the app with its next deploy, so deploy after rotating.</div>
        {secret && (
          <>
            <div className="cmd"><code>{secret.secret}</code><CopyButton text={secret.secret} /></div>
            <div className={secret.overriddenByVariable ? "well-note well-note-solo" : "fg-2"}>{secret.overriddenByVariable && <Icon name="triangle-alert" className="icon-sm" />}{secret.note}</div>
          </>
        )}
        {problem && <ProblemNote problem={problem} />}
      </div>
    </section>
  );
}

export function AppCron({ projectRef, appRef }: { projectRef: string; appRef: string }) {
  const scope = useAppScope(projectRef, appRef);
  const list = useLoad((signal) => api.cronList({ params: { project: projectRef, app: appRef }, signal }), [projectRef, appRef]);
  const [editing, setEditing] = useState<CronJob | "new" | null>(null);
  const [deleting, setDeleting] = useState<CronJob | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [version, setVersion] = useState(0);
  const [running, setRunning] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [problem, setProblem] = useState<Problem>();
  const { project, app } = scope.data ?? {};
  const params = { project: projectRef, app: appRef };
  const refresh = () => { list.reload(); setVersion((v) => v + 1); };
  // A run that was still going when the page looked is looked at again, once a job has one.
  const anyRunning = list.data?.items.some((j) => j.lastRun?.outcome === "running");
  useEffect(() => { if (!anyRunning) return; const id = setTimeout(refresh, 2500); return () => clearTimeout(id); }, [anyRunning, list.data]);

  const runNow = async (j: CronJob) => {
    setRunning(j.id);
    setProblem(undefined);
    try {
      const r = await api.cronRun({ params: { ...params, job: j.id } });
      toast(r.outcome === "running" ? `${j.path} is running.` : `${j.path}: ${r.outcome}.${r.error ? ` ${r.error}` : ""}`);
      setOpen((s) => new Set(s).add(j.id));
      refresh();
      setTimeout(refresh, 2000);
    } catch (e) { setProblem(problemOf(e)); }
    setRunning(null);
  };
  const setEnabled = async (j: CronJob) => {
    setProblem(undefined);
    try { const r = await api.cronUpdate({ params: { ...params, job: j.id }, body: { enabled: !j.enabled } }); setNote(r.note); list.reload(); } catch (e) { setProblem(problemOf(e)); }
  };

  return (
    <Shell nav="Cron" project={project} app={app} title="Cron">
      {editing && project && app && (
        <JobDialog project={projectRef} app={appRef} job={editing === "new" ? undefined : editing} onClose={() => setEditing(null)}
          onSaved={(n) => { toast(editing === "new" ? "The job is added." : "The job is saved."); setNote(n); setEditing(null); refresh(); }} />
      )}
      {deleting && (
        <PlanDialog title="Delete Cron Job" danger submitLabel="Delete Job" busyLabel="Deleting…" onClose={() => setDeleting(null)}
          lede={<><span className="mono">{deleting.schedule}</span> calling <span className="mono">{deleting.path}</span> is deleted with its run history.{deleting.source === "vercel.json" && " It comes back with the next production deploy unless it is removed from vercel.json."}</>}
          plan={(signal) => api.cronDelete({ params: { ...params, job: deleting.id }, dryRun: true, signal })}
          run={async () => { await api.cronDelete({ params: { ...params, job: deleting.id } }); toast("The job is deleted."); setDeleting(null); refresh(); }} />
      )}
      <div className="page-head">
        <div><h1 className="h1">Cron</h1><p className="lede">Call a path of the live app on a schedule: cleanups, reports, syncs. Jobs in a vercel.json are set up by each production deploy. <Learn topic="cron" /></p></div>
        <button className="btn btn-primary" type="button" onClick={() => setEditing("new")} disabled={!list.data || list.data.items.length >= list.data.limit}><Icon name="plus" />Add Job</button>
      </div>
      {(scope.error ?? list.error ?? problem) && <ProblemNote problem={(scope.error ?? list.error ?? problem)!} className="mb-4" />}
      {note && <div className="well-note well-note-solo mb-4"><Icon name="info" className="icon-sm" />{note}</div>}
      {!list.data ? list.loading && <Skeleton rows={3} /> : (
        <div className="stack-4">
          {list.data.items.length === 0 ? (
            <div className="empty">No cron jobs yet. Add one to call a path of the app on a schedule, for example <span className="mono">*/15 * * * *</span> on <span className="mono">/api/cron/cleanup</span>.</div>
          ) : list.data.items.map((j) => (
            <JobCard key={j.id} job={j} project={projectRef} app={appRef} open={open.has(j.id)} version={version} running={running === j.id}
              onToggle={() => setOpen((s) => { const n = new Set(s); if (!n.delete(j.id)) n.add(j.id); return n; })}
              onRun={() => void runNow(j)} onEdit={() => setEditing(j)} onEnable={() => void setEnabled(j)} onDelete={() => setDeleting(j)} />
          ))}
          {list.data.items.length > 0 && <div className="help">{list.data.items.length} of {list.data.limit} jobs.</div>}
          {list.data.items.length > 0 && <SecretCard project={projectRef} app={appRef} />}
        </div>
      )}
    </Shell>
  );
}
