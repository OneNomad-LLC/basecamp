import { useState } from "react";
import { brand } from "@onenomad/schema/brand";
import { api, useLoad } from "../api.ts";
import { kindInfo, limitLabel, memory } from "../data.ts";
import { Link } from "../router.tsx";
import { Shell } from "../shell.tsx";
import { Cmd, Icon, Learn, ProblemNote, Skeleton } from "../ui.tsx";
import { DataStatus, useWhile } from "./data-parts.tsx";
import { ConnectProjectDialog, storePath, storesOf, typeLabel } from "./storage-parts.tsx";

// The project's Storage tab: the databases and buckets connected to its apps. They belong to the account (the Storage page makes and deletes them); here an existing
// one is connected to one of this project's apps, and a row opens the store's own page.

export function Storage({ projectRef }: { projectRef: string }) {
  const [connecting, setConnecting] = useState(false);
  const data = useLoad(async (signal) => {
    const [project, services, buckets, all] = await Promise.all([
      api.projectsGet({ params: { project: projectRef }, signal }),
      api.servicesList({ params: { project: projectRef }, signal }),
      api.bucketsList({ params: { project: projectRef }, signal }),
      api.storageList({ signal }),
    ]);
    return { project, services: services.items, buckets: buckets.items, stores: storesOf(all) };
  }, [projectRef]);
  const project = data.data?.project;
  const services = data.data?.services;
  const buckets = data.data?.buckets;
  useWhile(!!services?.some((s) => s.status === "creating") || !!buckets?.some((b) => b.status === "creating"), data.reload);
  const empty = services?.length === 0 && buckets?.length === 0;
  const appsOf = (list: { attachments: { project: string; app: string }[] }) => list.attachments.filter((a) => a.project === project?.slug).map((a) => a.app).join(", ") || "-";
  return (
    <Shell nav="Storage" project={project} title="Storage">
      {connecting && project && <ConnectProjectDialog project={project.slug} stores={data.data?.stores} onClose={() => setConnecting(false)} onDone={() => { setConnecting(false); data.reload(); }} />}
      <div className="page-head">
        <div><h1 className="h1">Storage</h1><p className="lede">Databases and buckets connected to this project's apps. They belong to your account: <Link className="link" to={`/storage?project=${encodeURIComponent(projectRef)}`}>manage them there</Link>. <Learn topic="storage" /></p></div>
        <button className="btn btn-primary" type="button" onClick={() => setConnecting(true)} disabled={!project}><Icon name="plus" />Connect Storage</button>
      </div>
      {data.error && <ProblemNote problem={data.error} className="mb-4" />}
      {!services || !buckets ? data.loading && <Skeleton rows={3} /> : empty ? (
        <div className="card"><div className="card-body stack-4">
          <div><div className="medium">Nothing is connected yet</div><div className="fg-2">Connect a database or a bucket of your account to one of this project's apps, and the app gets its connection from the next deploy.</div></div>
          <Cmd prompt text={`${brand.cliCommand} db attach main --app web --project ${projectRef}`} />
        </div></div>
      ) : (
        <div className="list">
          <div className="list-row data-row list-head"><div>Name</div><div data-c="status">Status</div><div data-c="mem">Size</div><div data-c="apps">Used by</div><div /></div>
          {services.map((s) => (
            <div className="list-row data-row" key={s.id}>
              <div className="two-line"><Link className="row-title truncate" to={storePath(s.id)}>{s.name}</Link><span className="fg-2 text-sm truncate">{typeLabel(s.kind, s.version)}{kindInfo(s.kind).publicAccess && s.publicAccess && <> · <span className="warn-text">public</span></>}</span></div>
              <div data-c="status"><DataStatus status={s.status} /></div>
              <div data-c="mem" className="num fg-2">{memory(s.memoryMb)}</div>
              <div data-c="apps" className="fg-2 truncate">{appsOf(s)}</div>
              <div><Icon name="chevron-right" className="icon-sm fg-3" /></div>
            </div>
          ))}
          {buckets.map((b) => (
            <div className="list-row data-row" key={b.id}>
              <div className="two-line"><Link className="row-title truncate" to={storePath(b.id)}>{b.name}</Link><span className="fg-2 text-sm">Bucket · {b.public ? <span className="warn-text">Public</span> : "Private"}</span></div>
              <div data-c="status"><DataStatus status={b.status} /></div>
              <div data-c="mem" className="fg-2 nowrap">{limitLabel(b.maxSizeMb)}</div>
              <div data-c="apps" className="fg-2 truncate">{appsOf(b)}</div>
              <div><Icon name="chevron-right" className="icon-sm fg-3" /></div>
            </div>
          ))}
        </div>
      )}
    </Shell>
  );
}
