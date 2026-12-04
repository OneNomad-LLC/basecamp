import { useEffect, useState } from "react";
import type { AuditEvent } from "@onenomad/schema/entities/audit-event";
import { api, problemOf, useLoad, type Problem } from "../api.ts";
import { ago, auditGroups, auditPhrase } from "../format.ts";
import { Shell } from "../shell.tsx";
import { Actor, Icon, ProblemNote, Skeleton } from "../ui.tsx";

// The audit log (auditList): who did what, newest first. The owner sees everything, a project admin their projects; anyone else
// gets the API's refusal, shown as worded. `projectRef` pins it to one project (the project's Activity page).

const HOUR = 3_600_000;
const ranges: [string, string, number | null][] = [["any", "Any time", null], ["1h", "Past hour", HOUR], ["24h", "Past day", 24 * HOUR], ["7d", "Past 7 days", 168 * HOUR], ["30d", "Past 30 days", 720 * HOUR]];
const actorTypes: [string, string][] = [["", "Anyone"], ["user", "People"], ["token", "Tokens"], ["server", "The server"]];

function Pick({ label, value, onChange, options }: { label: string; value: string; onChange: (v: string) => void; options: [string, string][] }) {
  return (
    <div className="select">
      <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>{options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
    </div>
  );
}

function EventRow({ e, showProject }: { e: AuditEvent; showProject: boolean }) {
  const [open, setOpen] = useState(false);
  const detail = JSON.stringify({ ...e.detail, ...(e.ip ? { ip: e.ip } : {}) }, null, 2);
  return (
    <div className="audit-item">
      <button className="list-row audit-row" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span data-c="when" className="fg-2 nowrap" title={new Date(e.createdAt).toLocaleString()}>{ago(e.createdAt)}</span>
        <Actor actor={e.actor} />
        <span className="two-line">
          <span className="medium truncate" title={e.action}>{auditPhrase(e.action)}</span>
          {e.target && <span className="fg-2 truncate text-sm">{e.target.type} <span className="mono">{e.target.label ?? e.target.id}</span></span>}
        </span>
        <span data-c="project" className="fg-2 truncate mono">{showProject && e.project ? e.project.slug ?? "deleted project" : ""}</span>
        <Icon name="chevron-down" className={`icon-sm audit-chev${open ? " open" : ""}`} />
      </button>
      {open && (
        <div className="audit-detail">
          <dl className="audit-meta">
            <dt>Action</dt><dd className="mono">{e.action}</dd>
            <dt>When</dt><dd>{new Date(e.createdAt).toLocaleString()}</dd>
            {e.target && <><dt>Target</dt><dd className="mono">{e.target.type} {e.target.id}</dd></>}
            {e.origin !== "api" && <><dt>From</dt><dd>{e.origin}</dd></>}
          </dl>
          <pre className="mono audit-json">{detail}</pre>
        </div>
      )}
    </div>
  );
}

export function Activity({ projectRef }: { projectRef?: string }) {
  const scoped = useLoad((signal) => projectRef ? api.projectsGet({ params: { project: projectRef }, signal }) : Promise.resolve(undefined), [projectRef]);
  const projects = useLoad((signal) => projectRef ? Promise.resolve([]) : api.projectsList({ query: { limit: 100 }, signal }).then((r) => r.items), [projectRef]);
  const [project, setProject] = useState("");
  const [actorType, setActorType] = useState("");
  const [group, setGroup] = useState("");
  const [range, setRange] = useState("any");
  const [items, setItems] = useState<AuditEvent[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [problem, setProblem] = useState<Problem>();
  const [more, setMore] = useState(false);

  const page = (after: string | null, signal?: AbortSignal) => {
    const ms = ranges.find((r) => r[0] === range)?.[2];
    return api.auditList({ query: {
      limit: 50, cursor: after ?? undefined, project: projectRef ?? (project || undefined), actorType: (actorType || undefined) as "user" | undefined,
      action: group || undefined, since: ms ? new Date(Date.now() - ms).toISOString() : undefined,
    }, signal }).then((r) => { setCursor(r.nextCursor); return r.items; });
  };
  useEffect(() => {
    const ac = new AbortController();
    setItems(null);
    setProblem(undefined);
    page(null, ac.signal).then(setItems, (e: unknown) => { if (!ac.signal.aborted) { setProblem(problemOf(e)); setItems([]); } });
    return () => ac.abort();
  }, [projectRef, project, actorType, group, range]);

  const loadMore = async () => {
    setMore(true);
    try { const next = await page(cursor); setItems((cur) => [...(cur ?? []), ...next]); } catch (e) { setProblem(problemOf(e)); }
    setMore(false);
  };
  const filtered = !!(project || actorType || group || range !== "any");

  return (
    <Shell nav="Activity" project={scoped.data} title="Activity">
      <div className="page-head"><div><h1 className="h1">Activity</h1><p className="lede">Who changed what, and when{scoped.data ? <> in <b>{scoped.data.name}</b></> : ""}. Newest first.</p></div></div>
      <div className="toolbar">
        {!projectRef && <Pick label="Project" value={project} onChange={setProject} options={[["", "All projects"], ...(projects.data ?? []).map((p): [string, string] => [p.slug, p.name])]} />}
        <Pick label="Who" value={actorType} onChange={setActorType} options={actorTypes} />
        <Pick label="What" value={group} onChange={setGroup} options={[["", "Everything"], ...auditGroups.map((g): [string, string] => [g.prefix, g.label])]} />
        <Pick label="When" value={range} onChange={setRange} options={ranges.map(([v, l]): [string, string] => [v, l])} />
      </div>
      {scoped.error && <ProblemNote problem={scoped.error} className="mb-4" />}
      {problem && <ProblemNote problem={problem} className="mb-4" />}
      {!items ? <Skeleton rows={6} /> : items.length === 0 ? (problem ? null : <div className="empty">{filtered ? "Nothing matches these filters." : "Nothing has been recorded yet."}</div>) : (
        <>
          <div className="list">
            {items.map((e) => <EventRow key={e.id} e={e} showProject={!projectRef} />)}
          </div>
          {cursor && <button className="btn load-more" type="button" disabled={more} onClick={loadMore}>{more ? "Loading…" : "Load More"}</button>}
        </>
      )}
    </Shell>
  );
}
