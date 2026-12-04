import { useState } from "react";
import { brand } from "@onenomad/schema/brand";
import type { Service } from "@onenomad/schema/entities/service";
import { serviceKinds, serviceLimits } from "@onenomad/schema/entities/service";
import { api, useLoad } from "../api.ts";
import { kindInfo, memory } from "../data.ts";
import { navigate, Link } from "../router.tsx";
import { projectPath, Shell } from "../shell.tsx";
import { Cmd, Icon, ProblemNote, Skeleton } from "../ui.tsx";
import { ActionDialog, DataStatus, useWhile } from "./data-parts.tsx";

// Databases: a project's Postgres and Redis (Valkey) instances. Each row says what it is, whether it is up (a `failed` one says why), how much memory it
// has and which apps it is attached to. The connection details are on the database's own page.

export const databasePath = (project: { slug: string }, s: { slug: string }) => `${projectPath(project)}/databases/${encodeURIComponent(s.slug)}`;

function CreateDatabaseDialog({ project, onClose }: { project: { slug: string; name: string }; onClose: () => void }) {
  const [kind, setKind] = useState<string>("postgres");
  const [name, setName] = useState("");
  const [version, setVersion] = useState(kindInfo("postgres").defaultVersion);
  const [mem, setMem] = useState(String(kindInfo("postgres").defaultMemoryMb));
  const info = kindInfo(kind);
  const pick = (k: string) => { setKind(k); setVersion(kindInfo(k).defaultVersion); setMem(String(kindInfo(k).defaultMemoryMb)); };
  const mb = Number(mem);
  const memoryOk = Number.isInteger(mb) && mb >= serviceLimits.memoryMinMb && mb <= serviceLimits.memoryMaxMb;
  return (
    <ActionDialog title="New Database" submit="Create Database" busyLabel="Creating…" onClose={onClose} canSubmit={!!name.trim() && memoryOk}
      lede={<>In <b>{project.name}</b>. It runs in its own container on a private network, with a generated password, and is not reachable from the internet.</>}
      run={async () => { const s = await api.servicesCreate({ params: { project: project.slug }, body: { kind: kind as "postgres", name: name.trim(), version, memoryMb: mb } }); navigate(databasePath(project, s)); }}>
      <div className="field">
        <label className="label" htmlFor="db-kind">Kind</label>
        <div className="select select-block"><select id="db-kind" value={kind} onChange={(e) => pick(e.target.value)}>{serviceKinds.map((k) => <option key={k} value={k}>{kindInfo(k).label}</option>)}</select></div>
        {kind === "redis" && <span className="help">Redis runs as Valkey 9, its open-source fork, which speaks the same protocol. It is a cache and a queue, kept on disk, and is not backed up.</span>}
      </div>
      <div className="field">
        <label className="label" htmlFor="db-name">Name</label>
        <input className="input" id="db-name" autoComplete="off" placeholder={kind === "redis" ? "cache" : "main"} maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />
        <span className="help">Apps reach it on the private network by this name, made into a slug.</span>
      </div>
      <div className="field-grid">
        <div className="field">
          <label className="label" htmlFor="db-version">Version</label>
          <div className="select select-block"><select id="db-version" value={version} onChange={(e) => setVersion(e.target.value)}>{info.versions.map((v) => <option key={v} value={v}>{v}</option>)}</select></div>
          <span className="help">The major version. It never changes by itself.</span>
        </div>
        <div className="field">
          <label className="label" htmlFor="db-memory">Memory (MiB)</label>
          <input className="input mono input-num" id="db-memory" inputMode="numeric" value={mem} onChange={(e) => setMem(e.target.value.replace(/\D/g, ""))} aria-invalid={!memoryOk || undefined} />
          <span className={memoryOk ? "help" : "field-error"}>{serviceLimits.memoryMinMb} to {serviceLimits.memoryMaxMb} MiB. {memoryOk ? `That is ${memory(mb)}.` : ""}</span>
        </div>
      </div>
    </ActionDialog>
  );
}

function Row({ project, s }: { project: { slug: string }; s: Service }) {
  const info = kindInfo(s.kind);
  return (
    <div className="list-row data-row">
      <div className="two-line">
        <Link className="row-title truncate" to={databasePath(project, s)}>{s.name}</Link>
        <span className="fg-2 text-sm truncate">{info.label} {s.version}{s.publicAccess && <> · <span className="warn-text">public</span></>}</span>
      </div>
      <div data-c="status" className="two-line">
        <DataStatus status={s.status} />
        {s.status === "failed" && s.statusReason && <span className="fg-2 text-sm truncate" title={s.statusReason}>{s.statusReason}</span>}
      </div>
      <div data-c="mem" className="num fg-2">{memory(s.memoryMb)}</div>
      <div data-c="apps" className="fg-2 truncate">{s.attachments.length ? s.attachments.map((a) => a.app).join(", ") : "Not attached"}</div>
      <div><Icon name="chevron-right" className="icon-sm fg-3" /></div>
    </div>
  );
}

export function Databases({ projectRef }: { projectRef: string }) {
  const [creating, setCreating] = useState(false);
  const data = useLoad(async (signal) => ({ project: await api.projectsGet({ params: { project: projectRef }, signal }), items: (await api.servicesList({ params: { project: projectRef }, signal })).items }), [projectRef]);
  const project = data.data?.project;
  const items = data.data?.items;
  useWhile(!!items?.some((s) => s.status === "creating"), data.reload);
  return (
    <Shell nav="Storage" project={project} title="Databases" subtabs={project ? [{ label: "Buckets", to: `${projectPath(project)}/storage` }, { label: "Databases", to: `${projectPath(project)}/databases` }] : undefined}>
      {creating && project && <CreateDatabaseDialog project={project} onClose={() => setCreating(false)} />}
      <div className="page-head">
        <div><h1 className="h1">Databases</h1><p className="lede">Postgres and Redis for this project's apps, on a private network.</p></div>
        <button className="btn btn-primary" type="button" onClick={() => setCreating(true)} disabled={!project}><Icon name="plus" />New Database</button>
      </div>
      {data.error && <ProblemNote problem={data.error} className="mb-4" />}
      {!items ? data.loading && <Skeleton rows={3} /> : items.length === 0 ? (
        <div className="card"><div className="card-body stack-4">
          <div><div className="medium">No databases yet</div><div className="fg-2">Create one here, or with a command. Attach it to an app and the connection string arrives as <span className="mono">DATABASE_URL</span> or <span className="mono">REDIS_URL</span> from the app's next deploy.</div></div>
          <Cmd prompt text={`${brand.cliCommand} db create main --project ${projectRef}`} />
        </div></div>
      ) : (
        <div className="list">
          <div className="list-row data-row list-head"><div>Database</div><div data-c="status">Status</div><div data-c="mem">Memory</div><div data-c="apps">Attached to</div><div /></div>
          {items.map((s) => <Row key={s.id} project={data.data!.project} s={s} />)}
        </div>
      )}
    </Shell>
  );
}
