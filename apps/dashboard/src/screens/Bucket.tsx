import { useEffect, useRef, useState } from "react";
import { bucketLimits, bucketPublicWarning, defaultBucketPrefix, type BucketDetail, type BucketObject } from "@onenomad/schema/entities/bucket";
import { api, problemOf, useLoad, type Problem } from "../api.ts";
import { baseName, bytes, crumbsOf, limitLabel, uploadFailure, uploadKey } from "../data.ts";
import { ago } from "../format.ts";
import { Link, navigate } from "../router.tsx";
import { appPath, Shell } from "../shell.tsx";
import { useSession } from "../session.tsx";
import { Icon, Learn, Menu, ProblemNote, Skeleton, toast } from "../ui.tsx";
import { DangerCard } from "./ProjectSettings.tsx";
import { ActionDialog, DataStatus, useWhile, ValueRow } from "./data-parts.tsx";
import { PlanDialog } from "./parts.tsx";
import { ConnectProjectDialog } from "./storage-parts.tsx";

// One bucket of the account: how to reach it, the apps it is connected to, in any project, public and size limit, the file browser (folders by prefix, a page at a time, upload by a signed
// address, download, delete) and delete. Every change that costs something goes through the dry run first.

type Params = { bucket: string };

interface Upload { id: number; file: File; key: string; state: "uploading" | "done" | "failed"; error?: string }

/** Folders and objects of one folder level, a page at a time. */
function Files({ params }: { params: Params }) {
  const [prefix, setPrefix] = useState("");
  const [folders, setFolders] = useState<string[]>([]);
  const [items, setItems] = useState<BucketObject[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState<Problem>();
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [deleting, setDeleting] = useState<BucketObject>();
  const [tick, setTick] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const seq = useRef(0);

  useEffect(() => {
    const ac = new AbortController();
    setLoading(true);
    api.storageBucketsObjectsList({ params, query: { prefix, limit: 100 }, signal: ac.signal }).then(
      (r) => { setFolders(r.folders); setItems(r.items); setCursor(r.nextCursor); setProblem(undefined); setLoading(false); },
      (e: unknown) => { if (!ac.signal.aborted) { setProblem(problemOf(e)); setLoading(false); } },
    );
    return () => ac.abort();
  }, [params.bucket, prefix, tick]);

  const more = async () => {
    if (!cursor) return;
    try { const r = await api.storageBucketsObjectsList({ params, query: { prefix, limit: 100, cursor } }); setItems((cur) => [...cur, ...r.items]); setCursor(r.nextCursor); } catch (e) { setProblem(problemOf(e)); }
  };

  const send = async (u: Upload) => {
    const patch = (p: Partial<Upload>) => setUploads((cur) => cur.map((x) => (x.id === u.id ? { ...x, ...p } : x)));
    patch({ state: "uploading", error: undefined });
    try {
      const signed = await api.storageBucketsObjectsUpload({ params, body: { key: u.key } });
      const host = new URL(signed.url).host;
      let status: number | null = null;
      try { status = (await fetch(signed.url, { method: "PUT", body: u.file })).status; } catch { status = null; }
      if (status !== null && status >= 200 && status < 300) { patch({ state: "done" }); setTick((n) => n + 1); return; }
      patch({ state: "failed", error: uploadFailure(status, host) });
    } catch (e) { patch({ state: "failed", error: problemOf(e).message }); }
  };
  const pick = (files: FileList | null) => {
    if (!files?.length) return;
    const added = [...files].map((file): Upload => ({ id: ++seq.current, file, key: uploadKey(prefix, file.name), state: "uploading" }));
    setUploads((cur) => [...cur.filter((u) => u.state !== "done"), ...added]);
    for (const u of added) void send(u);
    if (input.current) input.current.value = "";
  };
  const download = async (o: BucketObject) => {
    try {
      const d = await api.storageBucketsObjectsDownload({ params, query: { key: o.key } });
      const a = document.createElement("a");
      a.href = d.url; a.target = "_blank"; a.rel = "noreferrer";
      a.click();
    } catch (e) { setProblem(problemOf(e)); }
  };

  const crumbs = crumbsOf(prefix);
  const empty = !loading && folders.length === 0 && items.length === 0;
  return (
    <section className="card" aria-label="Files">
      {deleting && (
        <PlanDialog title="Delete File" danger submitLabel="Delete File" busyLabel="Deleting…" onClose={() => setDeleting(undefined)}
          lede={<>Delete <span className="mono">{deleting.key}</span> from the bucket.</>}
          plan={(signal) => api.storageBucketsObjectsDelete({ params, body: { key: deleting.key }, dryRun: true, signal })}
          run={async () => { await api.storageBucketsObjectsDelete({ params, body: { key: deleting.key } }); toast(`${baseName(deleting.key)} is deleted.`); setDeleting(undefined); setTick((n) => n + 1); }} />
      )}
      <div className="card-head">
        <h2 className="card-title">Files</h2>
        <div className="card-actions">
          <input className="sr-file" ref={input} id="upload-files" type="file" multiple tabIndex={-1} aria-label="Choose files to upload" onChange={(e) => pick(e.target.files)} />
          <button className="btn" type="button" onClick={() => input.current?.click()}><Icon name="upload" />Upload</button>
        </div>
      </div>
      <div className="card-body">
        <nav className="crumbs" aria-label="Folder">
          <button className="link-btn ulink" type="button" onClick={() => setPrefix("")} aria-current={prefix === "" ? "location" : undefined}>{params.bucket}</button>
          {crumbs.map((c) => <span key={c.prefix} className="crumb-wrap"><span className="sep-slash" aria-hidden="true"> / </span><button className="link-btn ulink" type="button" onClick={() => setPrefix(c.prefix)} aria-current={c.prefix === prefix ? "location" : undefined}>{c.label}</button></span>)}
        </nav>
      </div>
      {problem && <div className="card-body"><ProblemNote problem={problem} /></div>}
      {uploads.map((u) => (
        <div className="upload-note" data-s={u.state === "failed" ? "failed" : undefined} key={u.id} role={u.state === "failed" ? "alert" : "status"}>
          <Icon name={u.state === "done" ? "circle-check" : u.state === "failed" ? "circle-alert" : "loader-circle"} className="icon-sm" />
          <span className="truncate"><span className="mono">{u.key}</span> · {u.state === "uploading" ? "Uploading…" : u.state === "done" ? "Uploaded" : `Upload failed. ${u.error ?? ""}`}</span>
          <span className="grow" style={{ flex: 1 }} />
          {u.state === "failed" && <button className="btn" type="button" onClick={() => void send(u)}>Try Again</button>}
          {u.state !== "uploading" && <button className="more" type="button" aria-label={`Dismiss ${u.key}`} onClick={() => setUploads((cur) => cur.filter((x) => x.id !== u.id))}><Icon name="x" /></button>}
        </div>
      ))}
      {loading && folders.length === 0 && items.length === 0 ? <div className="card-body fg-2" aria-busy="true">Loading…</div> : empty ? (
        <div className="card-body fg-2">{prefix ? "This folder is empty." : "This bucket is empty. Upload a file, or let an attached app write to it."}</div>
      ) : (
        <div>
          <div className="list-row obj-row list-head"><div /><div>Name</div><div data-c="size">Size</div><div data-c="when">Modified</div><div /></div>
          {folders.map((f) => (
            <div className="list-row obj-row" key={f}>
              <Icon name="folder" className="icon-sm fg-2" />
              <button className="link-btn row-title truncate" type="button" onClick={() => setPrefix(f)}>{baseName(f)}/</button>
              <div data-c="size" className="fg-3">Folder</div><div data-c="when" /><div />
            </div>
          ))}
          {items.map((o) => (
            <div className="list-row obj-row" key={o.key}>
              <Icon name="file" className="icon-sm fg-2" />
              <span className="truncate" title={o.key}>{baseName(o.key)}</span>
              <div data-c="size" className="num fg-2">{bytes(o.size)}</div>
              <div data-c="when" className="fg-2 nowrap">{o.lastModified ? ago(o.lastModified) : ""}</div>
              <Menu label={`Actions for ${baseName(o.key)}`} items={[
                { label: "Download", icon: "download", onSelect: () => void download(o) },
                { label: "Delete", icon: "trash-2", danger: true, onSelect: () => setDeleting(o) },
              ]} />
            </div>
          ))}
          {cursor && <div className="card-body"><button className="btn load-more" type="button" onClick={() => void more()}>Load More</button></div>}
        </div>
      )}
    </section>
  );
}

function LimitDialog({ params, b, onClose, onDone }: { params: Params; b: BucketDetail; onClose: () => void; onDone: (text: string) => void }) {
  const [v, setV] = useState(b.maxSizeMb === null ? "" : String(b.maxSizeMb));
  const mb = v === "" ? null : Number(v);
  const ok = mb === null || (Number.isInteger(mb) && mb >= 1 && mb <= bucketLimits.maxSizeMbMax);
  return (
    <ActionDialog title="Size Limit" submit="Save" busyLabel="Saving…" onClose={onClose} canSubmit={ok && mb !== b.maxSizeMb}
      lede={<>The most <b>{b.name}</b> may hold. Uploads past it are refused; what is already there stays.</>}
      run={async () => { await api.storageBucketsUpdate({ params, body: { maxSizeMb: mb } }); onDone(mb === null ? "The size limit is removed." : `The size limit is ${limitLabel(mb).replace(" limit", "")}.`); }}>
      <div className="field">
        <label className="label" htmlFor="bk-limit-edit">Size limit (MiB)</label>
        <input className="input mono input-num" id="bk-limit-edit" inputMode="numeric" placeholder="No limit" value={v} onChange={(e) => setV(e.target.value.replace(/\D/g, ""))} aria-invalid={!ok || undefined} />
        <span className="help">Leave it empty for no limit. Now: {limitLabel(b.maxSizeMb)}.</span>
      </div>
    </ActionDialog>
  );
}

type Action = { kind: "attach" } | { kind: "detach"; app: string; appId: string; project: string } | { kind: "public"; enable: boolean } | { kind: "limit" } | { kind: "delete" };

export function BucketPage({ bucketRef }: { bucketRef: string }) {
  const { user } = useSession();
  const data = useLoad(async (signal) => ({ bucket: await api.storageBucketsGet({ params: { bucket: bucketRef }, signal }) }), [bucketRef]);
  const [action, setAction] = useState<Action>();
  const b = data.data?.bucket;
  useWhile(b?.status === "creating", data.reload);
  const params = { bucket: bucketRef };
  const done = (text: string) => { toast(text); setAction(undefined); data.reload(); };
  const running = b?.status === "running";

  return (
    <Shell nav="Storage" title={b?.name ?? "Bucket"} crumbs={[{ label: "Storage", to: "/storage" }, { label: b?.name ?? bucketRef }]}>
      {data.error && <ProblemNote problem={data.error} className="mb-4" />}
      {!b ? data.loading && <Skeleton rows={4} /> : (
        <div className="stack-6">
          {action?.kind === "attach" && <ConnectProjectDialog store={{ type: "bucket", id: b.id, name: b.name, status: b.status }} onClose={() => setAction(undefined)} onDone={() => { setAction(undefined); data.reload(); }} />}
          {action?.kind === "limit" && <LimitDialog params={params} b={b} onClose={() => setAction(undefined)} onDone={done} />}
          {action?.kind === "detach" && (
            <PlanDialog title="Disconnect Bucket" submitLabel="Disconnect" busyLabel="Disconnecting…" onClose={() => setAction(undefined)}
              lede={<><b>{action.app}</b> ({action.project}) loses its access key at once and its storage variables from its next deploy. The files stay in the bucket.</>}
              plan={(signal) => api.storageBucketsDetach({ params: { ...params, app: action.appId }, dryRun: true, signal })}
              run={async () => { const r = await api.storageBucketsDetach({ params: { ...params, app: action.appId } }); done(`${b.name} is disconnected from ${action.app}. ${r.note}`); }} />
          )}
          {action?.kind === "public" && (
            <PlanDialog title={action.enable ? "Make Bucket Public" : "Make Bucket Private"} danger={action.enable} submitLabel={action.enable ? "Make Public" : "Make Private"} busyLabel="Saving…" onClose={() => setAction(undefined)}
              lede={action.enable ? bucketPublicWarning : "Objects are readable only with an access key or a signed address again, from this moment."}
              plan={(signal) => api.storageBucketsUpdate({ params, body: { public: action.enable }, dryRun: true, signal })}
              run={async () => { await api.storageBucketsUpdate({ params, body: { public: action.enable } }); done(action.enable ? `${b.name} is public.` : `${b.name} is private.`); }} />
          )}
          {action?.kind === "delete" && (
            <PlanDialog title="Delete Bucket" danger confirmName={b.name} submitLabel="Delete Bucket" busyLabel="Deleting…" onClose={() => setAction(undefined)}
              lede={<>Delete <b>{b.name}</b> and every file in it.{b.attachments.length > 0 && <> It is connected to {b.attachments.map((a) => `${a.project}/${a.app}`).join(", ")}: they lose their storage.</>}</>}
              plan={(signal) => api.storageBucketsDelete({ params, query: { force: b.attachments.length > 0 }, dryRun: true, signal })}
              run={async () => { await api.storageBucketsDelete({ params, query: { force: b.attachments.length > 0 }, timeoutMs: 300_000 }); toast(`${b.name} is deleted.`); navigate("/storage", { replace: true }); }} />
          )}

          <div className="page-head">
            <div>
              <h1 className="h1">{b.name}</h1>
              <p className="lede">{b.public ? <span className="warn-text">Public</span> : "Private"} · {limitLabel(b.maxSizeMb)} · {b.access.usage ? `${b.access.usage.objects} ${b.access.usage.objects === 1 ? "file" : "files"}, ${bytes(b.access.usage.bytes)}` : "usage not available"} <Learn topic="storage" /></p>
            </div>
            <div className="btn-row"><DataStatus status={b.status} /></div>
          </div>

          {b.status === "creating" && <div className="well-note well-note-solo" role="status"><Icon name="loader-circle" className="icon-sm" />Getting {b.name} ready. The first bucket on a server starts the storage, which takes a little longer.</div>}
          {b.status === "failed" && <ProblemNote problem={{ message: `${b.name} could not be made${b.statusReason ? `: ${b.statusReason}` : "."}`, hint: "Delete it and create it again." }} />}
          {b.public && <div className="well-note well-note-solo"><Icon name="triangle-alert" className="icon-sm" />{bucketPublicWarning}</div>}

          {running && <Files params={params} />}

          <section className="card" aria-label="Access">
            <div className="card-head"><h2 className="card-title">Access</h2></div>
            <div className="card-body">
              {b.access.endpoint ? <ValueRow label="Endpoint" value={b.access.endpoint} /> : <div className="fg-2">The server's address is not one a storage name can be made from, so there is no endpoint yet.</div>}
              <ValueRow label="Region" value={b.access.region} />
              <ValueRow label="Bucket" value={b.access.bucket} />
              {b.access.publicUrl && <ValueRow label="Public address" value={b.access.publicUrl} />}
              {b.credentials?.map((c) => (
                <div key={c.app}>
                  <ValueRow label={`${c.app} key`} value={c.accessKeyId} />
                  <ValueRow label={`${c.app} secret`} value={c.secretAccessKey} secret />
                </div>
              ))}
              <p className="help mt-2">Use path-style addressing: <span className="mono">endpoint/bucket/key</span>. A connected app gets all of this as <span className="mono">S3_*</span> variables. Access keys are shown to the owner and to project admins.</p>
            </div>
          </section>

          <section className="card" aria-label="Connected projects">
            <div className="card-head">
              <h2 className="card-title">Connected Projects</h2>
              <div className="card-actions"><button className="btn" type="button" onClick={() => setAction({ kind: "attach" })} disabled={!running}><Icon name="plus" />Connect Project</button></div>
            </div>
            {b.attachments.length === 0 ? <div className="card-body fg-2">Not connected. Connect it to an app of any project and the app gets <span className="mono">{defaultBucketPrefix}_ENDPOINT</span>, <span className="mono">{defaultBucketPrefix}_BUCKET</span> and its own keys from its next deploy.</div> : (
              <div>
                {b.attachments.map((a) => (
                  <div className="list-row att-row" key={a.appId}>
                    <Link className="row-title truncate" to={appPath({ slug: a.project }, { slug: a.app })}>{a.project} / {a.app}</Link>
                    <span className="mono truncate">{a.prefix}_* · {a.environments.join(" and ")}{a.sensitive ? "" : " · plain"}</span>
                    <Menu label={`Actions for ${a.app}`} items={[{ label: "Disconnect", icon: "x", danger: true, onSelect: () => setAction({ kind: "detach", app: a.app, appId: a.appId, project: a.project }) }]} />
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="card" aria-label="Settings">
            <div className="card-head"><h2 className="card-title">Settings</h2></div>
            <div className="card-body stack-4">
              <div className="list-row" style={{ gridTemplateColumns: "minmax(0,1fr) auto", padding: 0 }}>
                <div><div className="medium">Size limit</div><div className="help">{limitLabel(b.maxSizeMb)}.</div></div>
                <button className="btn" type="button" onClick={() => setAction({ kind: "limit" })} disabled={!running || !user.isOwner}>Change</button>
              </div>
              <label className="choice-row card" htmlFor="bucket-public">
                <span className="choice-text"><span className="choice-title">Public</span><span className="help">Every file readable by anyone at its address. Off by default.</span></span>
                <input className="switch" id="bucket-public" type="checkbox" role="switch" checked={b.public} disabled={!running || !user.isOwner} onChange={(e) => setAction({ kind: "public", enable: e.target.checked })} />
              </label>
            </div>
          </section>

          {user.isOwner && <DangerCard title="Delete Bucket" body="Removes the bucket and every file in it, and the access keys of the apps connected to it." action="Delete Bucket" onClick={() => setAction({ kind: "delete" })} />}
        </div>
      )}
    </Shell>
  );
}
