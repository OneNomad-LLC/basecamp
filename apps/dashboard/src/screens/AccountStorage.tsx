import { useState } from "react";
import type { Bucket } from "@onenomad/schema/entities/bucket";
import type { Service } from "@onenomad/schema/entities/service";
import { api, useLoad } from "../api.ts";
import { ago } from "../format.ts";
import { projectFilter } from "../project-filter.ts";
import { Link, useLocation } from "../router.tsx";
import { useSession } from "../session.tsx";
import { Icon, ProblemNote, Skeleton } from "../ui.tsx";
import { AccountPage } from "./AccountPage.tsx";
import { DataStatus, useWhile } from "./data-parts.tsx";
import { ConnectProjectDialog, CreateStoragePanel, openStore, storePath, typeLabel, type Store } from "./storage-parts.tsx";

// S12, account level: the databases (Postgres, Valkey) and buckets of the account, and the projects each is connected to through an app. The owner makes and deletes
// them; a member sees those connected to a project of theirs. The `?project=` filter narrows the list to one project's stores.

type Row = { store: Store; kind: string; projects: { id: string; slug: string; name: string }[]; createdAt: string; failure: string | null };

const rowOfService = (s: Service): Row => ({ store: { type: s.kind, id: s.id, name: s.name, status: s.status }, kind: `${typeLabel(s.kind, s.version)}${s.publicAccess ? " · Public" : " · Private"}`, projects: s.projects, createdAt: s.createdAt, failure: s.status === "failed" ? s.statusReason : null });
const rowOfBucket = (b: Bucket): Row => ({ store: { type: "bucket", id: b.id, name: b.name, status: b.status }, kind: `Bucket · ${b.public ? "Public" : "Private"}`, projects: b.projects, createdAt: b.createdAt, failure: b.status === "failed" ? b.statusReason : null });

function Projects({ row, onConnect }: { row: Row; onConnect: () => void }) {
  if (row.projects.length === 0) return <button className="btn" type="button" onClick={onConnect}><Icon name="plus" />Connect Project</button>;
  if (row.projects.length > 2) return <span className="fg-2" title={row.projects.map((p) => p.name).join(", ")}>{row.projects.length} Projects</span>;
  return <span className="chips">{row.projects.map((p) => <Link key={p.id} className="pill" to={`/projects/${encodeURIComponent(p.slug)}/storage`}>{p.name}</Link>)}</span>;
}

export function AccountStorage() {
  const { query } = useLocation();
  const slug = projectFilter(query);
  const { user } = useSession();
  const list = useLoad((signal) => api.storageList({ ...(slug && { query: { project: slug } }), signal }), [slug]);
  const [find, setFind] = useState("");
  const [creating, setCreating] = useState(false);
  const [connecting, setConnecting] = useState<Store>();
  const rows = list.data ? [...list.data.services.map(rowOfService), ...list.data.buckets.map(rowOfBucket)] : undefined;
  useWhile(!!rows?.some((r) => r.store.status === "creating"), list.reload);

  const needle = find.trim().toLowerCase();
  const shown = (rows ?? []).filter((r) => !needle || [r.store.name, r.kind, ...r.projects.map((p) => p.name)].some((s) => s.toLowerCase().includes(needle)));

  return (
    <AccountPage nav="Storage" title="Storage" lede="Databases and buckets, and the projects they are connected to." learn="storage"
      action={user.isOwner ? <button className="btn btn-primary" type="button" onClick={() => setCreating(true)}><Icon name="plus" />Create Storage</button> : undefined}>
      {creating && <CreateStoragePanel onClose={() => setCreating(false)} onCreated={(store) => { setCreating(false); list.reload(); setConnecting(store); }} />}
      {connecting && <ConnectProjectDialog store={connecting} onClose={() => { setConnecting(undefined); list.reload(); }} onDone={() => { setConnecting(undefined); list.reload(); }} />}
      {list.error && <ProblemNote problem={list.error} className="mb-4" />}
      {!rows ? list.loading && <Skeleton rows={3} /> : rows.length === 0 ? (
        <div className="empty">{slug ? <>No storage is connected to <span className="mono">{slug}</span> yet.</> : user.isOwner ? "No storage yet. Create a database or a bucket, then connect it to a project." : "No storage is connected to your projects yet."}</div>
      ) : (
        <>
          <div className="toolbar">
            <div className="search grow">
              <Icon name="search" />
              <input className="input" type="search" placeholder="Search storage" aria-label="Search storage" value={find} onChange={(e) => setFind(e.target.value)} />
            </div>
          </div>
          {shown.length === 0 ? <div className="empty mt-4">Nothing matches “{find}”.</div> : (
            <div className="list mt-4">
              <div className="list-row store-row list-head"><div>Name</div><div data-c="projects">Connected Projects</div><div>Status</div><div data-c="browse" /><div data-c="created">Created</div></div>
              {shown.map((r) => (
                <div className="list-row store-row" key={r.store.id}>
                  <div className="two-line">
                    <Link className="row-title truncate" to={storePath(r.store.id)}>{r.store.name}</Link>
                    <span className="fg-2 text-sm truncate">{r.kind}</span>
                  </div>
                  <div data-c="projects"><Projects row={r} onConnect={() => setConnecting(r.store)} /></div>
                  <div className="two-line">
                    <DataStatus status={r.store.status} label={r.store.status === "running" ? "Available" : undefined} />
                    {r.failure && <span className="fg-2 text-sm truncate" title={r.failure}>{r.failure}</span>}
                  </div>
                  <div data-c="browse"><button className="btn" type="button" onClick={() => openStore(r.store.id)}>Browse data</button></div>
                  <div data-c="created" className="fg-2">{ago(r.createdAt)}</div>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </AccountPage>
  );
}
