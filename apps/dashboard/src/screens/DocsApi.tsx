import { useEffect, useMemo, useState } from "react";
import { api, useLoad } from "../api.ts";
import { filterOperations, parseApi, roleText, type Field, type Operation } from "../docs-api.ts";
import { Cmd, Icon, ProblemNote, Prose, Skeleton } from "../ui.tsx";
import { DocsFrame } from "./DocsFrame.tsx";

// The API reference, rendered from this server's own GET /v1/openapi.json, so it is always the API this server speaks.

function Fields({ fields, shape }: { fields: Field[]; shape: string }) {
  if (fields.length === 0) return <p className="fg-2">{shape || "No fields."}</p>;
  return (
    <ul className="api-fields">
      {fields.map((f) => (
        <li key={f.name} style={{ paddingLeft: `${f.depth * 16}px` }}>
          <span className="mono">{f.name}</span> <span className="fg-3">{f.type}{f.required ? ", required" : ""}</span>
          {f.description && <div className="fg-2"><Prose text={f.description} /></div>}
        </li>
      ))}
    </ul>
  );
}

function Detail({ op }: { op: Operation }) {
  return (
    <div className="api-detail">
      {op.description && <p className="fg-2"><Prose text={op.description} /></p>}
      <dl className="api-facts">
        <dt>Access</dt><dd>{op.access}</dd>
        {op.access !== "No sign-in needed." && <><dt>Role</dt><dd>{roleText(op.role)}</dd></>}
        <dt>Dry run</dt><dd>{op.dryRun ? <>Takes <span className="mono">?dryRun=true</span>: the answer is a plan of what would happen, and nothing changes.</> : "Does not change anything, so there is nothing to preview."}</dd>
        <dt>Operation id</dt><dd className="mono">{op.id}</dd>
      </dl>

      {op.parameters.length > 0 && (
        <section>
          <h4 className="api-h">Parameters</h4>
          <ul className="api-fields">
            {op.parameters.map((p) => (
              <li key={`${p.in}-${p.name}`}>
                <span className="mono">{p.name}</span> <span className="fg-3">{p.in}, {p.type}{p.required ? ", required" : ""}</span>
                {p.description && <div className="fg-2"><Prose text={p.description} /></div>}
              </li>
            ))}
          </ul>
        </section>
      )}

      {op.body && (
        <section>
          <h4 className="api-h">Body</h4>
          {op.body.kind === "upload" ? <p className="fg-2"><span className="mono">multipart/form-data</span> with one file in the field <span className="mono">{op.body.field}</span>.</p> : <Fields fields={op.body.fields} shape={op.body.shape} />}
        </section>
      )}

      {op.response && (
        <section>
          <h4 className="api-h">Response {op.response.status}{op.response.stream ? ", a stream of server-sent events" : ""}</h4>
          <Fields fields={op.response.fields} shape={op.response.shape} />
        </section>
      )}

      {op.errors.length > 0 && (
        <section>
          <h4 className="api-h">Errors</h4>
          <ul className="api-errors">
            {op.errors.map((e) => <li key={e.status}><span className="mono">{e.status}</span>{e.codes.map((c) => <span key={c} className="badge badge-neutral mono">{c}</span>)}</li>)}
          </ul>
        </section>
      )}

      <section>
        <h4 className="api-h">Example</h4>
        <Cmd text={op.curl} multi />
      </section>

      <section className="api-equiv">
        <div><h4 className="api-h">CLI</h4>{op.cli.length ? op.cli.map((c) => <span key={c} className="badge badge-neutral mono">{c}</span>) : <span className="fg-3">None</span>}</div>
        <div><h4 className="api-h">MCP tool</h4>{op.mcp.length ? op.mcp.map((c) => <span key={c} className="badge badge-neutral mono">{c}</span>) : <span className="fg-3">None</span>}</div>
      </section>
    </div>
  );
}

function Row({ op, open, toggle }: { op: Operation; open: boolean; toggle: () => void }) {
  return (
    <div className="api-op" id={op.id}>
      <button className="api-row" type="button" aria-expanded={open} onClick={toggle}>
        <span className="api-method mono" data-m={op.method}>{op.method}</span>
        <span className="api-path mono">{op.path}</span>
        <span className="api-sum fg-2"><Prose text={op.summary} /></span>
        <Icon name={open ? "chevron-down" : "chevron-right"} className="icon-sm fg-3" />
      </button>
      {open && <Detail op={op} />}
    </div>
  );
}

export function DocsApi() {
  const doc = useLoad((signal) => api.openapiGet({ signal }), []);
  const parsed = useMemo(() => (doc.data ? parseApi(doc.data) : undefined), [doc.data]);
  const [filter, setFilter] = useState("");
  const [area, setArea] = useState("");
  const [opened, setOpened] = useState<Set<string>>(() => new Set(location.hash ? [decodeURIComponent(location.hash.slice(1))] : []));

  const shown = useMemo(() => {
    if (!parsed) return [];
    return parsed.areas
      .filter((a) => !area || a.title === area)
      .map((a) => ({ title: a.title, operations: filterOperations(a.operations, filter) }))
      .filter((a) => a.operations.length > 0);
  }, [parsed, filter, area]);
  const count = shown.reduce((n, a) => n + a.operations.length, 0);

  // A link to one route (`#appsCreate`) opens it and scrolls to it.
  useEffect(() => {
    if (!parsed || !location.hash) return;
    document.getElementById(decodeURIComponent(location.hash.slice(1)))?.scrollIntoView();
  }, [parsed]);

  const toggle = (id: string) => setOpened((s) => { const n = new Set(s); if (!n.delete(id)) n.add(id); return n; });

  return (
    <DocsFrame current="api" title="API reference">
      <h1 className="h1">API reference</h1>
      <p className="lede">
        Every route of this server's API{parsed ? `, ${parsed.operations.length} in all, version ${parsed.version}` : ""}. It is read from <span className="mono">/v1/openapi.json</span>, which every server serves with no sign-in.
      </p>
      {doc.error && <ProblemNote className="api-gap" problem={doc.error} />}
      {doc.loading && !parsed && <div className="api-gap"><Skeleton rows={6} /></div>}
      {parsed && (
        <>
          <div className="api-bar">
            <div className="docs-search api-filter">
              <Icon name="search" className="icon-sm" />
              <input className="input" type="search" placeholder="Filter by path, name, command or tool" aria-label="Filter routes" value={filter} onChange={(e) => setFilter(e.target.value)} />
            </div>
            <div className="select">
              <select aria-label="Area" value={area} onChange={(e) => setArea(e.target.value)}>
                <option value="">All areas</option>
                {parsed.areas.map((a) => <option key={a.title} value={a.title}>{a.title} ({a.operations.length})</option>)}
              </select>
            </div>
          </div>
          <p className="fg-2 api-count" role="status">{count === parsed.operations.length ? `${count} routes` : `${count} of ${parsed.operations.length} routes`}</p>
          {count === 0 && <div className="empty">No route matches. Try a word from its path, such as <span className="mono">apps</span>.</div>}
          {shown.map((a) => (
            <section key={a.title} className="api-area" aria-label={a.title}>
              <h2 className="api-area-title">{a.title} <span className="fg-3">{a.operations.length}</span></h2>
              <div className="list">
                {a.operations.map((op) => <Row key={op.id} op={op} open={opened.has(op.id)} toggle={() => toggle(op.id)} />)}
              </div>
            </section>
          ))}
        </>
      )}
    </DocsFrame>
  );
}
