import { useState } from "react";
import { brand } from "@onenomad/schema/brand";
import type { Backup } from "@onenomad/schema/entities/backup";
import { serviceAttachNote, serviceLimits, servicePublicWarning, type ServiceAttachment, type ServiceDetail } from "@onenomad/schema/entities/service";
import { api, problemOf, useLoad, type Problem } from "../api.ts";
import { backupStatusLabel, bytes, kindInfo, maskUrl, memory, newestFirst, remoteLabel } from "../data.ts";
import { ago, agoInline } from "../format.ts";
import { Link, navigate } from "../router.tsx";
import { appPath, Shell } from "../shell.tsx";
import { useSession } from "../session.tsx";
import { Icon, Learn, Menu, ProblemNote, Skeleton, toast } from "../ui.tsx";
import { DangerCard } from "./ProjectSettings.tsx";
import { ActionDialog, DataStatus, useWhile, ValueRow } from "./data-parts.tsx";
import { PlanDialog } from "./parts.tsx";
import { ConnectProjectDialog } from "./storage-parts.tsx";

// One database of the account: its connection details (only when the API returns them), the apps it is connected to, in any project, memory, restart, public access (the owner, Postgres),
// its backups (the owner, Postgres) with restore, and delete. Every change that costs something goes through the dry run first.

type Action = { kind: "attach" } | { kind: "detach"; att: ServiceAttachment } | { kind: "memory" } | { kind: "restart" } | { kind: "public"; enable: boolean } | { kind: "delete" } | { kind: "restore"; backup: Backup };

function Connection({ s }: { s: ServiceDetail }) {
  const c = s.connection;
  if (!c) return <div className="fg-2">Connection details are shown to the owner and to project admins.</div>;
  const redis = s.kind === "redis";
  return (
    <div>
      <ValueRow label="Connection string" value={c.url} shown={maskUrl(c.url, c.password)} secret />
      <ValueRow label="Host" value={c.host} />
      <ValueRow label="Port" value={String(c.port)} />
      {!redis && <ValueRow label="Database" value={c.database} />}
      <ValueRow label="User" value={c.user} />
      <ValueRow label="Password" value={c.password} secret />
      {c.publicUrl && <ValueRow label="From outside" value={c.publicUrl} shown={maskUrl(c.publicUrl, c.password)} secret />}
      <p className="help mt-2">The connection string works from apps it is connected to: the host is only on the private network.{c.publicUrl ? " The outside address needs TLS and works from anywhere." : ""}</p>
    </div>
  );
}

function Backups({ s, onRestore }: { s: ServiceDetail; onRestore: (b: Backup) => void }) {
  const list = useLoad((signal) => api.backupsList({ query: { service: s.id, limit: 20 }, signal }).then((r) => r.items), [s.id]);
  const [running, setRunning] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  useWhile(!!list.data?.some((b) => b.status === "running"), list.reload);
  const now = async () => {
    setRunning(true);
    setProblem(undefined);
    try { await api.backupsRun({ body: { target: s.slug } }); toast("Backup started. It runs in the background."); list.reload(); } catch (e) { setProblem(problemOf(e)); }
    setRunning(false);
  };
  const items = newestFirst(list.data ?? []);
  return (
    <section className="card" aria-label="Backups">
      <div className="card-head">
        <h2 className="card-title">Backups</h2>
        <div className="card-actions"><button className="btn" type="button" onClick={() => void now()} disabled={running || s.status !== "running"}><Icon name="database-backup" />{running ? "Starting…" : "Back Up Now"}</button></div>
      </div>
      {(list.error ?? problem) && <div className="card-body"><ProblemNote problem={(list.error ?? problem)!} /></div>}
      {!list.data ? list.loading && <div className="card-body fg-2">Loading…</div> : items.length === 0 ? (
        <div className="card-body fg-2">No backups yet. One is taken every day at the time set in Settings, and you can take one now.</div>
      ) : (
        <div>
          <div className="list-row bak-row list-head"><div>Taken</div><div data-c="size">Size</div><div>Status</div><div data-c="remote">Off-server copy</div><div /></div>
          {items.map((b) => (
            <div className="list-row bak-row" key={b.id}>
              <div className="two-line"><span title={b.startedAt}>{ago(b.startedAt)}</span><span className="fg-2 text-sm">{b.trigger === "manual" ? "Started by hand" : "Scheduled"}</span></div>
              <div data-c="size" className="num fg-2">{bytes(b.sizeBytes)}</div>
              <div className="two-line"><DataStatus status={b.status} label={backupStatusLabel(b.status)} backup />{b.status === "failed" && b.error && <span className="fg-2 text-sm truncate" title={b.error}>{b.error}</span>}</div>
              <div data-c="remote" className="two-line"><span className="fg-2">{remoteLabel(b.remote)}</span>{b.remote.status === "failed" && b.remote.error && <span className="fg-2 text-sm truncate" title={b.remote.error}>{b.remote.error}</span>}</div>
              <div><Menu label={`Actions for the backup of ${ago(b.startedAt)}`} items={b.status === "succeeded" ? [{ label: "Restore", icon: "rotate-ccw", onSelect: () => onRestore(b) }] : []} /></div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export function Database({ serviceRef }: { serviceRef: string }) {
  const { user } = useSession();
  const data = useLoad(async (signal) => ({ service: await api.storageServicesGet({ params: { service: serviceRef }, signal }) }), [serviceRef]);
  const [action, setAction] = useState<Action>();
  const [restoring, setRestoring] = useState<Backup>();
  const s = data.data?.service;
  const info = s ? kindInfo(s.kind) : undefined;
  useWhile(s?.status === "creating" && !restoring, data.reload);
  const params = { service: serviceRef };
  const done = (text: string) => { toast(text); setAction(undefined); data.reload(); };

  return (
    <Shell nav="Storage" title={s?.name ?? "Database"} crumbs={[{ label: "Storage", to: "/storage" }, { label: s?.name ?? serviceRef }]}>
      {data.error && <ProblemNote problem={data.error} className="mb-4" />}
      {!s || !info ? data.loading && <Skeleton rows={4} /> : (
        <div className="stack-6">
          {action?.kind === "attach" && (
            <ConnectProjectDialog store={{ type: s.kind, id: s.id, name: s.name, status: s.status }} onClose={() => setAction(undefined)} onDone={() => { setAction(undefined); data.reload(); }} />
          )}
          {action?.kind === "memory" && <MemoryDialog params={params} s={s} onClose={() => setAction(undefined)} onDone={done} />}
          {action?.kind === "restart" && (
            <PlanDialog title="Restart Database" submitLabel="Restart" busyLabel="Restarting…" onClose={() => setAction(undefined)} lede={<>The container is recreated on the same volume. Connections drop for a few seconds.</>}
              plan={(signal) => api.storageServicesRestart({ params, dryRun: true, signal })}
              run={async () => { await api.storageServicesRestart({ params }); done(`${s.name} is restarting.`); }} />
          )}
          {action?.kind === "public" && (
            <PlanDialog title={action.enable ? "Turn On Public Access" : "Turn Off Public Access"} danger={action.enable} submitLabel={action.enable ? "Turn On" : "Turn Off"} busyLabel="Restarting…" onClose={() => setAction(undefined)}
              lede={action.enable ? servicePublicWarning : "The port is unpublished and the database is reachable only on the private network again. The container restarts."}
              plan={(signal) => api.storageServicesPublicAccess({ params, body: { enabled: action.enable }, dryRun: true, signal })}
              run={async () => { await api.storageServicesPublicAccess({ params, body: { enabled: action.enable } }); done(action.enable ? `${s.name} is open to the internet. Turn it off when you are done.` : `${s.name} is private again.`); }} />
          )}
          {action?.kind === "detach" && (
            <PlanDialog title="Disconnect Database" submitLabel="Disconnect" busyLabel="Disconnecting…" onClose={() => setAction(undefined)} lede={<><span className="mono">{action.att.variable}</span> goes from <b>{action.att.app}</b> ({action.att.project}) at its next deploy. The data stays in {s.name}.</>}
              plan={(signal) => api.storageServicesDetach({ params: { ...params, app: action.att.appId }, dryRun: true, signal })}
              run={async () => { await api.storageServicesDetach({ params: { ...params, app: action.att.appId } }); done(`${s.name} is disconnected from ${action.att.app}. ${serviceAttachNote}`); }} />
          )}
          {action?.kind === "delete" && (
            <PlanDialog title="Delete Database" danger confirmName={s.slug} submitLabel="Delete Database" busyLabel="Deleting…" onClose={() => setAction(undefined)}
              lede={<>Delete <b>{s.name}</b> and all its data. Connected apps lose their connection string at their next deploy.</>}
              plan={(signal) => api.storageServicesDelete({ params, dryRun: true, signal })}
              run={async () => { await api.storageServicesDelete({ params, timeoutMs: 120_000 }); toast(`${s.name} is deleted.`); navigate("/storage", { replace: true }); }} />
          )}
          {action?.kind === "restore" && (
            <PlanDialog title="Restore From Backup" danger confirmName={s.slug} submitLabel="Restore" busyLabel="Restoring…" onClose={() => setAction(undefined)}
              lede={<>Replace what <b>{s.name}</b> holds with the backup taken {agoInline(action.backup.startedAt)}. Anything written since is lost. Apps keep running.</>}
              plan={(signal) => api.storageServicesRestore({ params, body: { backup: action.backup.id }, dryRun: true, signal })}
              run={async () => {
                setRestoring(action.backup);
                try { const r = await api.storageServicesRestore({ params, body: { backup: action.backup.id }, timeoutMs: 600_000 }); done(`${s.name} is restored. ${r.note}`); } finally { setRestoring(undefined); }
              }} />
          )}

          <div className="page-head">
            <div>
              <h1 className="h1">{s.name}</h1>
              <p className="lede"><span className="mono">{info.label} {s.version}</span>{s.extensions.length > 0 && <> · <span className="mono">{s.extensions.map((e) => (e === "vector" ? "pgvector" : e)).join(", ")}</span></>} · host <span className="mono">{s.slug}</span> · {memory(s.memoryMb)} · changed {agoInline(s.updatedAt)} <Learn topic="databases" /></p>
            </div>
            <div className="btn-row"><DataStatus status={s.status} label={restoring ? "Restoring" : undefined} /></div>
          </div>

          {s.status === "creating" && !restoring && <div className="well-note well-note-solo" role="status"><Icon name="loader-circle" className="icon-sm" />Getting {s.name} ready. This takes a few seconds, and longer the first time a version is used on this server.</div>}
          {restoring && <div className="well-note well-note-solo" role="status"><Icon name="loader-circle" className="icon-sm" />Restoring from the backup taken {agoInline(restoring.startedAt)}. Apps keep running; this page updates when it is done.</div>}
          {s.status === "failed" && <ProblemNote problem={{ message: `${s.name} could not be started${s.statusReason ? `: ${s.statusReason}` : "."}`, hint: "Restart it to try again, or delete it and create it again." }} />}
          {s.publicAccess && <div className="well-note well-note-solo"><Icon name="triangle-alert" className="icon-sm" />{servicePublicWarning}</div>}

          <section className="card" aria-label="Connection">
            <div className="card-head"><h2 className="card-title">Connection</h2></div>
            <div className="card-body"><Connection s={s} /></div>
          </section>

          <section className="card" aria-label="Connected projects">
            <div className="card-head">
              <h2 className="card-title">Connected Projects</h2>
              <div className="card-actions"><button className="btn" type="button" onClick={() => setAction({ kind: "attach" })}><Icon name="plus" />Connect Project</button></div>
            </div>
            {s.attachments.length === 0 ? (
              <div className="card-body fg-2">Not connected. Connect it to an app of any project and <span className="mono">{info.variable}</span> is added from the app's next deploy. A preview uses the same database as production.</div>
            ) : (
              <div>
                {s.attachments.map((a) => (
                  <div className="list-row att-row" key={a.appId}>
                    <Link className="row-title truncate" to={appPath({ slug: a.project }, { slug: a.app })}>{a.project} / {a.app}</Link>
                    <span className="mono truncate">{a.variable} · {a.environments.join(" and ")}{a.sensitive ? "" : " · plain"}</span>
                    <Menu label={`Actions for ${a.app}`} items={[{ label: "Disconnect", icon: "x", danger: true, onSelect: () => setAction({ kind: "detach", att: a }) }]} />
                  </div>
                ))}
              </div>
            )}
          </section>

          {info.backups && user.isOwner && <Backups s={s} onRestore={(b) => setAction({ kind: "restore", backup: b })} />}
          {info.backups && !user.isOwner && <p className="help">Backups of this database are listed to the owner. A project admin can restore one by its id: <span className="mono">{brand.cliCommand} db restore {s.slug} --backup bak_…</span>.</p>}

          <section className="card" aria-label="Settings">
            <div className="card-head"><h2 className="card-title">Settings</h2></div>
            <div className="card-body stack-4">
              <div className="list-row" style={{ gridTemplateColumns: "minmax(0,1fr) auto", padding: 0 }}>
                <div><div className="medium">Memory</div><div className="help">{memory(s.memoryMb)}. Changing it restarts the database.</div></div>
                <button className="btn" type="button" onClick={() => setAction({ kind: "memory" })} disabled={s.status === "creating" || !user.isOwner}>Change</button>
              </div>
              <div className="list-row" style={{ gridTemplateColumns: "minmax(0,1fr) auto", padding: 0 }}>
                <div><div className="medium">Restart</div><div className="help">Recreate the container on the same volume. Connections drop for a few seconds.</div></div>
                <button className="btn" type="button" onClick={() => setAction({ kind: "restart" })} disabled={s.status === "creating" || !user.isOwner}><Icon name="refresh-cw" />Restart</button>
              </div>
              {info.publicAccess && (
                <label className="choice-row card" htmlFor="public-access">
                  <span className="choice-text"><span className="choice-title">Public access</span><span className="help">{user.isOwner ? "Open this database's port to the internet, with TLS and the password. Off by default." : "Only the owner can turn this on or off."}</span></span>
                  <input className="switch" id="public-access" type="checkbox" role="switch" checked={s.publicAccess} disabled={!user.isOwner || s.status === "creating"} onChange={(e) => setAction({ kind: "public", enable: e.target.checked })} />
                </label>
              )}
            </div>
          </section>

          {user.isOwner && <DangerCard title="Delete Database" body="Removes its container and volume, and every row in it. Take a backup first if you may want the data." action="Delete Database" onClick={() => setAction({ kind: "delete" })} />}
        </div>
      )}
    </Shell>
  );
}

function MemoryDialog({ params, s, onClose, onDone }: { params: { service: string }; s: ServiceDetail; onClose: () => void; onDone: (text: string) => void }) {
  const [v, setV] = useState(String(s.memoryMb));
  const mb = Number(v);
  const ok = Number.isInteger(mb) && mb >= serviceLimits.memoryMinMb && mb <= serviceLimits.memoryMaxMb && mb !== s.memoryMb;
  return (
    <ActionDialog title="Change Memory" submit="Change Memory" busyLabel="Restarting…" onClose={onClose} canSubmit={ok}
      lede={<>The container is recreated on its volume, so <b>{s.name}</b> restarts and connections drop for a few seconds.</>}
      run={async () => { await api.storageServicesUpdate({ params, body: { memoryMb: mb } }); onDone(`${s.name} is restarting with ${memory(mb)}.`); }}>
      <div className="field">
        <label className="label" htmlFor="svc-memory">Memory (MiB)</label>
        <input className="input mono input-num" id="svc-memory" inputMode="numeric" value={v} onChange={(e) => setV(e.target.value.replace(/\D/g, ""))} aria-invalid={!ok || undefined} />
        <span className="help">{serviceLimits.memoryMinMb} to {serviceLimits.memoryMaxMb} MiB. Now {memory(s.memoryMb)}.</span>
      </div>
    </ActionDialog>
  );
}
