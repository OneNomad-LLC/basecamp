import { useEffect, useMemo, useState, type ReactNode } from "react";
import { buildDocs, docSections, resolvePath, searchDocs, apiPath, type Doc } from "../docs-model.ts";
import { Link, navigate, useLocation } from "../router.tsx";
import { Shell } from "../shell.tsx";
import { Icon } from "../ui.tsx";
import "../docs.css";

// The guides are the markdown files in the repository's docs/ folder, read at build time: a new file in docs/guides/ shows up here with no change to the code.
// No guide is fetched at run time (the API page alone fetches /v1/openapi.json, from this server).
const files = import.meta.glob(
  ["../../../../docs/guides/**/*.md", "../../../../docs/agents/*.md", "../../../../docs/cli/reference.md", "../../../../docs/mcp/reference.md", "../../../../docs/api/errors.md"],
  { query: "?raw", import: "default", eager: true },
) as Record<string, string>;
const pictures = import.meta.glob("../../../../docs/{guides,agents,cli,mcp,api,images}/**/*.{png,jpg,jpeg,gif,svg,webp}", { query: "?url", import: "default", eager: true }) as Record<string, string>;

const underDocs = (key: string) => key.replace(/^.*\/docs\//, "");
export const docs: Doc[] = buildDocs(Object.fromEntries(Object.entries(files).map(([k, v]) => [underDocs(k), v])));
const urls = Object.fromEntries(Object.entries(pictures).map(([k, v]) => [underDocs(k), v]));

/** The address of a picture a guide refers to (`![x](../images/a.png)`), or null when the repository has no such file. */
export const pictureUrl = (src: string, from: string): string | null => {
  const path = resolvePath(from, src.split("?")[0]!);
  return (path && urls[path]) || null;
};

function Nav({ current, onGo }: { current: string; onGo: () => void }) {
  const [query, setQuery] = useState("");
  const hits = useMemo(() => searchDocs(docs, query), [query]);
  const go = (to: string) => { setQuery(""); onGo(); navigate(to); };
  return (
    <>
      <div className="docs-search">
        <Icon name="search" className="icon-sm" />
        <input className="input input-sm" type="search" placeholder="Search the docs" aria-label="Search titles and headings" value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && hits[0]) go(hits[0].to); else if (e.key === "Escape") setQuery(""); }} />
      </div>
      {query.trim() ? (
        <ul className="docs-links" aria-label="Search results">
          {hits.length === 0 && <li className="docs-none">Nothing matches "{query.trim()}".</li>}
          {hits.map((h) => (
            <li key={h.to}>
              <Link to={h.to} onClick={() => { setQuery(""); onGo(); }}>
                <span className="truncate">{h.heading ? h.heading.text : h.doc.title}</span>
                {h.heading && <span className="docs-in truncate">{h.doc.title}</span>}
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <nav aria-label="Docs">
          {docSections(docs).map((s) => (
            <div key={s.title} className="docs-group">
              <div className="docs-group-title">{s.title}</div>
              <ul className="docs-links">
                {s.docs.map((d) => <li key={d.slug}><Link to={`/docs/${d.slug}`} aria-current={d.slug === current ? "page" : undefined} onClick={onGo}><span className="truncate">{d.title}</span></Link></li>)}
                {s.title === "Reference" && <li><Link to={apiPath} aria-current={current === "api" ? "page" : undefined} onClick={onGo}><span className="truncate">API reference</span></Link></li>}
              </ul>
            </div>
          ))}
        </nav>
      )}
    </>
  );
}

/** The Docs layout: the section's own navigation and search on the left (a button on a phone), the page on the right. `current` is the open doc's slug, or `api`. */
export function DocsFrame({ current, title, children }: { current: string; title?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const { path } = useLocation();
  useEffect(() => setOpen(false), [path]);
  return (
    <Shell nav="Docs" crumbs={title ? [{ label: "Docs", to: "/docs" }, { label: title }] : undefined} title="Docs">
      <div className="docs">
        <aside className="docs-side">
          <button className="btn docs-toggle" type="button" aria-expanded={open} aria-controls="docs-nav" onClick={() => setOpen(!open)}>
            <Icon name="menu" />{open ? "Hide the contents" : "Contents and search"}
          </button>
          <div id="docs-nav" className={`docs-nav${open ? " open" : ""}`}><Nav current={current} onGo={() => setOpen(false)} /></div>
        </aside>
        <div className="docs-main">{children}</div>
      </div>
    </Shell>
  );
}
