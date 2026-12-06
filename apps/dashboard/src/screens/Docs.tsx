import { useEffect, useMemo, type MouseEvent } from "react";
import { apiPath, docSections, renderMarkdown, safeDecode } from "../docs-model.ts";
import { Link, navigate } from "../router.tsx";
import { Icon } from "../ui.tsx";
import { DocsFrame, docs, pictureUrl } from "./DocsFrame.tsx";

// Docs: the guides, rendered from the markdown in docs/. The API reference is its own page (DocsApi.tsx).

export function DocsHome() {
  return (
    <DocsFrame current="">
      <h1 className="h1">Docs</h1>
      <p className="lede">Guides for running Basecamp and deploying with it, from the dashboard, the CLI and your agents.</p>
      <div className="docs-home">
        {docSections(docs).map((s) => (
          <section key={s.title} aria-label={s.title}>
            <h2 className="docs-home-title">{s.title}</h2>
            <div className="docs-cards">
              {s.docs.map((d) => (
                <Link key={d.slug} className="docs-card" to={`/docs/${d.slug}`}>
                  <span className="docs-card-title">{d.title}</span>
                  {d.summary && <span className="docs-card-text fg-2">{d.summary}</span>}
                </Link>
              ))}
              {s.title === "Reference" && (
                <Link className="docs-card" to={apiPath}>
                  <span className="docs-card-title">API reference</span>
                  <span className="docs-card-text fg-2">Every route of this server's API: access, parameters, fields, errors, a curl example, and the CLI and MCP equivalents.</span>
                </Link>
              )}
            </div>
          </section>
        ))}
      </div>
    </DocsFrame>
  );
}

const scrollToHash = (hash: string): boolean => {
  const el = hash ? document.getElementById(safeDecode(hash)) : null;
  el?.scrollIntoView();
  return !!el;
};

const goToHash = (hash: string) => { history.pushState(null, "", `${location.pathname}#${hash}`); scrollToHash(hash); };

export function DocPage({ slug }: { slug: string }) {
  const doc = docs.find((d) => d.slug === slug);
  const html = useMemo(() => (doc ? renderMarkdown(doc.source, doc.path, docs, pictureUrl) : ""), [doc]);
  useEffect(() => {
    if (!scrollToHash(location.hash.slice(1))) window.scrollTo(0, 0);
  }, [doc, html]);

  if (!doc) {
    return (
      <DocsFrame current="">
        <div className="first-run"><h1 className="h1">No such guide</h1><p className="lede">There is no guide called <span className="mono">{slug}</span>. <Link className="link" to="/docs">See all the docs</Link>.</p></div>
      </DocsFrame>
    );
  }

  // Links and copy buttons are in the rendered HTML: one handler on the article sorts them out.
  const onClick = (e: MouseEvent<HTMLElement>) => {
    const target = e.target as Element;
    const copy = target.closest<HTMLElement>("[data-copy]");
    if (copy) {
      const code = copy.parentElement?.querySelector("code")?.textContent ?? "";
      navigator.clipboard.writeText(code).then(() => {
        const label = copy.querySelector("span")!;
        label.textContent = "Copied";
        setTimeout(() => { label.textContent = "Copy"; }, 1500);
      }, () => { /* clipboard refused: the code stays selectable */ });
      return;
    }
    const a = target.closest<HTMLAnchorElement>("a[href]");
    if (!a || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const hash = a.dataset["hash"] ?? (a.classList.contains("doc-anchor") ? a.getAttribute("href")!.slice(1) : undefined);
    if (hash !== undefined) { e.preventDefault(); goToHash(hash); }
    else if (a.dataset["doc"]) { e.preventDefault(); navigate(a.dataset["doc"]); }
  };

  const toc = doc.headings.filter((h) => h.depth === 2 || h.depth === 3);
  return (
    <DocsFrame current={doc.slug} title={doc.title}>
      <div className="docs-cols">
        {/* The article's HTML comes from renderMarkdown: raw HTML in a guide is escaped, links go only where resolveHref allows, images only from the bundle. */}
        <article className="doc" onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />
        {toc.length > 0 && (
          <nav className="docs-toc" aria-label="On this page">
            <div className="docs-group-title">On this page</div>
            <ul className="docs-links">
              {toc.map((h) => (
                <li key={h.id} className={h.depth === 3 ? "docs-sub" : undefined}>
                  <a href={`#${h.id}`} onClick={(e) => { e.preventDefault(); goToHash(h.id); }}><span className="truncate">{h.text}</span></a>
                </li>
              ))}
            </ul>
          </nav>
        )}
      </div>
      <p className="docs-foot fg-3"><Icon name="book-open" className="icon-sm" /> From <span className="mono">docs/{doc.path}</span> in the repository.</p>
    </DocsFrame>
  );
}
