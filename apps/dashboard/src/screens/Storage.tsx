import { useState } from "react";
import { brand } from "@onenomad/schema/brand";
import { bucketLimits, bucketPublicWarning, type Bucket } from "@onenomad/schema/entities/bucket";
import { api, useLoad } from "../api.ts";
import { Link, navigate } from "../router.tsx";
import { projectPath, Shell } from "../shell.tsx";
import { Cmd, Icon, ProblemNote, Skeleton } from "../ui.tsx";
import { ActionDialog, DataStatus, useWhile } from "./data-parts.tsx";

// Storage: a project's buckets (S3-compatible object storage). Each row says whether it is public, how large it may grow and which apps use it. The file
// browser and the access details are on the bucket's own page.

export const bucketPagePath = (project: { slug: string }, b: { name: string }) => `${projectPath(project)}/storage/${encodeURIComponent(b.name)}`;

function CreateBucketDialog({ project, onClose }: { project: { slug: string; name: string }; onClose: () => void }) {
  const [name, setName] = useState("");
  const [isPublic, setPublic] = useState(false);
  const [limit, setLimit] = useState("");
  const mb = limit === "" ? null : Number(limit);
  const limitOk = mb === null || (Number.isInteger(mb) && mb >= 1 && mb <= bucketLimits.maxSizeMbMax);
  const nameOk = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(name) && name.length <= 40;
  return (
    <ActionDialog title="New Bucket" submit="Create Bucket" busyLabel="Creating…" onClose={onClose} canSubmit={nameOk && limitOk}
      lede={<>In <b>{project.name}</b>. Private by default: reachable with an app's access keys or a signed address. The first bucket on a server also starts the storage, which takes a little longer.</>}
      run={async () => { const b = await api.bucketsCreate({ params: { project: project.slug }, body: { name, public: isPublic, ...(mb === null ? {} : { maxSizeMb: mb }) } }); navigate(bucketPagePath(project, b)); }}>
      <div className="field">
        <label className="label" htmlFor="bk-name">Name</label>
        <input className="input mono" id="bk-name" autoComplete="off" spellCheck={false} placeholder="uploads" maxLength={40} value={name} onChange={(e) => setName(e.target.value)} aria-invalid={(!!name && !nameOk) || undefined} />
        <span className={name && !nameOk ? "field-error" : "help"}>Lowercase letters, digits and dashes. Unique in the project.</span>
      </div>
      <div className="field">
        <label className="label" htmlFor="bk-limit">Size limit (MiB) <span className="fg-3">optional</span></label>
        <input className="input mono input-num" id="bk-limit" inputMode="numeric" placeholder="No limit" value={limit} onChange={(e) => setLimit(e.target.value.replace(/\D/g, ""))} aria-invalid={!limitOk || undefined} />
        <span className="help">Uploads past it are refused.</span>
      </div>
      <label className="choice-row card" htmlFor="bk-public">
        <span className="choice-text"><span className="choice-title">Public</span><span className="help">{bucketPublicWarning}</span></span>
        <input className="switch" id="bk-public" type="checkbox" role="switch" checked={isPublic} onChange={(e) => setPublic(e.target.checked)} />
      </label>
    </ActionDialog>
  );
}

export const limitLabel = (mb: number | null) => (mb === null ? "No limit" : mb >= 1024 ? `${Math.round((mb / 1024) * 10) / 10} GiB limit` : `${mb} MiB limit`);

function Row({ project, b }: { project: { slug: string }; b: Bucket }) {
  return (
    <div className="list-row data-row">
      <div className="two-line">
        <Link className="row-title truncate" to={bucketPagePath(project, b)}>{b.name}</Link>
        <span className="fg-2 text-sm">{b.public ? <span className="warn-text">Public</span> : "Private"}</span>
      </div>
      <div data-c="status" className="two-line">
        <DataStatus status={b.status} />
        {b.status === "failed" && b.statusReason && <span className="fg-2 text-sm truncate" title={b.statusReason}>{b.statusReason}</span>}
      </div>
      <div data-c="mem" className="fg-2 nowrap">{limitLabel(b.maxSizeMb)}</div>
      <div data-c="apps" className="fg-2 truncate">{b.attachments.length ? b.attachments.map((a) => a.app).join(", ") : "Not attached"}</div>
      <div><Icon name="chevron-right" className="icon-sm fg-3" /></div>
    </div>
  );
}

export function Storage({ projectRef }: { projectRef: string }) {
  const [creating, setCreating] = useState(false);
  const data = useLoad(async (signal) => ({ project: await api.projectsGet({ params: { project: projectRef }, signal }), items: (await api.bucketsList({ params: { project: projectRef }, signal })).items }), [projectRef]);
  const project = data.data?.project;
  const items = data.data?.items;
  useWhile(!!items?.some((b) => b.status === "creating"), data.reload);
  return (
    <Shell nav="Storage" project={project} title="Storage" subtabs={project ? [{ label: "Buckets", to: `${projectPath(project)}/storage` }, { label: "Databases", to: `${projectPath(project)}/databases` }] : undefined}>
      {creating && project && <CreateBucketDialog project={project} onClose={() => setCreating(false)} />}
      <div className="page-head">
        <div><h1 className="h1">Storage</h1><p className="lede">S3-compatible buckets for this project's files, on this server.</p></div>
        <button className="btn btn-primary" type="button" onClick={() => setCreating(true)} disabled={!project}><Icon name="plus" />New Bucket</button>
      </div>
      {data.error && <ProblemNote problem={data.error} className="mb-4" />}
      {!items ? data.loading && <Skeleton rows={3} /> : items.length === 0 ? (
        <div className="card"><div className="card-body stack-4">
          <div><div className="medium">No buckets yet</div><div className="fg-2">Create one, attach it to an app, and the app gets <span className="mono">S3_ENDPOINT</span>, <span className="mono">S3_BUCKET</span> and its own access keys from its next deploy.</div></div>
          <Cmd prompt text={`${brand.cliCommand} buckets create uploads --project ${projectRef}`} />
        </div></div>
      ) : (
        <div className="list">
          <div className="list-row data-row list-head"><div>Bucket</div><div data-c="status">Status</div><div data-c="mem">Size limit</div><div data-c="apps">Attached to</div><div /></div>
          {items.map((b) => <Row key={b.id} project={data.data!.project} b={b} />)}
        </div>
      )}
    </Shell>
  );
}
