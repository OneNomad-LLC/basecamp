import { Marked, type Token, type Tokens } from "marked";
import { icons } from "./icons.ts";

// The Docs section's logic, with no React and no bundler: which markdown files are guides, their order and titles, where a link in
// one goes, how markdown becomes safe HTML, and the search. screens/Docs.tsx feeds it the files Vite bundles at build time.

export interface Heading { depth: number; text: string; id: string }
export interface Doc {
  /** Path under docs/, e.g. `guides/getting-started.md`. */
  path: string;
  /** The address segment: `/docs/<slug>`. */
  slug: string;
  title: string;
  section: string;
  summary: string;
  source: string;
  headings: Heading[];
}

/** The order of the guides, by slug (file name for a guide; `<folder>-<file>` for the rest). A file not listed comes after, by title. */
export const docOrder = [
  "getting-started", "projects-and-apps", "environment-variables", "github", "domains", "dns", "deployment-protection", "firewall", "rolling-releases",
  "databases", "storage", "cron", "backups", "flags", "members-and-access", "notifications", "observability", "web-analytics", "speed-insights", "log-drains",
  "server-admin", "troubleshooting", "vercel",
  "agents-install", "agents-mcp",
  "cli-reference", "mcp-reference", "api-errors",
];

const sections = ["Guides", "For agents", "Reference"];

/** GitHub's heading anchor: lower case, punctuation dropped, spaces to hyphens. The guides' own `#anchor` links are written against it. */
export function slugify(text: string): string {
  return text.toLowerCase().replace(/&\w+;/g, "").replace(/[^\p{L}\p{N}\s_-]/gu, "").trim().replace(/\s/g, "-");
}

const plain = (tokens: Token[] | undefined): string => (tokens ?? []).map((t) => ("tokens" in t && t.tokens ? plain(t.tokens) : "text" in t ? String(t.text) : "")).join("");

/** Every heading of a markdown source in order, each with its anchor (a repeat gets `-1`, `-2`, as on GitHub). */
export function headingsOf(source: string): Heading[] {
  const marked = new Marked();
  const seen = new Map<string, number>();
  const out: Heading[] = [];
  marked.walkTokens(marked.lexer(source), (t) => {
    if (t.type !== "heading") return;
    const text = plain((t as Tokens.Heading).tokens).trim();
    out.push({ depth: (t as Tokens.Heading).depth, text, id: uniqueId(slugify(text), seen) });
  });
  return out;
}

function uniqueId(base: string, seen: Map<string, number>): string {
  const n = seen.get(base) ?? 0;
  seen.set(base, n + 1);
  return n === 0 ? base : `${base}-${n}`;
}

function summaryOf(source: string): string {
  const para = new Marked().lexer(source).find((t) => t.type === "paragraph") as Tokens.Paragraph | undefined;
  const text = plain(para?.tokens).replace(/\s+/g, " ").trim();
  return text.length > 150 ? `${text.slice(0, 147).trimEnd()}...` : text;
}

const humanise = (file: string): string => file.replace(/\.md$/, "").replace(/[-_]+/g, " ").replace(/^./, (c) => c.toUpperCase());

/** Names a docs path: the folder decides the section, a guide's slug is its file name. */
export function slugOf(path: string): string {
  const [dir, ...rest] = path.split("/");
  const base = rest.join("-").replace(/\.md$/, "").toLowerCase();
  return dir === "guides" ? base : `${dir}-${base}`;
}

/** The files to documents, in navigation order. `files` maps a path under docs/ to the file's text. The API reference is not one: /docs/api replaces it. */
export function buildDocs(files: Record<string, string>): Doc[] {
  const docs = Object.entries(files).filter(([path]) => path !== "api/reference.md").map(([path, source]): Doc => {
    const headings = headingsOf(source);
    const dir = path.split("/")[0];
    return {
      path, slug: slugOf(path), source, headings, summary: summaryOf(source),
      title: headings.find((h) => h.depth === 1)?.text || humanise(path.split("/").at(-1)!),
      section: dir === "guides" ? "Guides" : dir === "agents" ? "For agents" : "Reference",
    };
  });
  const rank = (d: Doc) => { const i = docOrder.indexOf(d.slug); return i < 0 ? docOrder.length : i; };
  return docs.sort((a, b) => sections.indexOf(a.section) - sections.indexOf(b.section) || rank(a) - rank(b) || a.title.localeCompare(b.title));
}

export const docSections = (docs: Doc[]): { title: string; docs: Doc[] }[] =>
  sections.map((title) => ({ title, docs: docs.filter((d) => d.section === title) })).filter((s) => s.docs.length > 0);

export const apiPath = "/docs/api";

export type Target =
  | { kind: "hash"; hash: string }
  | { kind: "doc"; to: string }
  | { kind: "external"; href: string }
  | { kind: "dead" };

/** `decodeURIComponent` that returns the input when it has a malformed `%` sequence, so a bad link or hash cannot throw. */
export function safeDecode(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

/** Joins a relative path onto a docs path's folder, resolving `..`; null when it leaves docs/. */
export function resolvePath(from: string, rel: string): string | null {
  const parts = from.split("/").slice(0, -1);
  for (const seg of rel.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") { if (parts.pop() === undefined) return null; } else parts.push(seg);
  }
  return parts.join("/");
}

/** Where a link written in the file at `from` goes: another guide inside the dashboard, an anchor on this page, a web address, or nowhere (a source file the dashboard does not hold). */
export function resolveHref(href: string, from: string, docs: Doc[]): Target {
  if (href.startsWith("#")) return { kind: "hash", hash: href.slice(1) };
  if (/^(https?:|mailto:)/i.test(href)) return { kind: "external", href };
  if (/^[a-z][a-z0-9+.-]*:|^\/|^\\/i.test(href)) return { kind: "dead" };
  const [file = "", hash = ""] = href.split("#", 2);
  const path = resolvePath(from, safeDecode(file.split("?")[0]!));
  const suffix = hash ? `#${hash}` : "";
  if (path === "api/reference.md") return { kind: "doc", to: apiPath + suffix };
  const doc = path && docs.find((d) => d.path === path);
  return doc ? { kind: "doc", to: `/docs/${doc.slug}${suffix}` } : { kind: "dead" };
}

export const escapeHtml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const copyIcon = `<svg class="icon icon-sm" viewBox="0 0 24 24" aria-hidden="true">${icons.copy!}</svg>`;

/**
 * A markdown source as HTML for the article. Raw HTML in the source is shown as text (an HTML comment is dropped), a link only goes where
 * `resolveHref` says, and an image only comes from `image` (a bundled file): nothing here reaches another host.
 */
export function renderMarkdown(source: string, from: string, docs: Doc[], image: (src: string, from: string) => string | null = () => null): string {
  const seen = new Map<string, number>();
  const marked = new Marked({
    gfm: true,
    renderer: {
      html({ text }) { return /^\s*<!--[\s\S]*-->\s*$/.test(text) ? "" : escapeHtml(text); },
      heading({ tokens, depth }) {
        const id = uniqueId(slugify(plain(tokens).trim()), seen);
        return `<h${depth} id="${escapeHtml(id)}">${this.parser.parseInline(tokens)}<a class="doc-anchor" href="#${escapeHtml(id)}" aria-label="Link to this section">#</a></h${depth}>\n`;
      },
      code({ text }) {
        return `<div class="doc-code"><button class="btn btn-ghost doc-copy" type="button" data-copy aria-label="Copy code">${copyIcon}<span>Copy</span></button><pre><code>${escapeHtml(text)}</code></pre></div>\n`;
      },
      link({ href, title, tokens }) {
        const inner = this.parser.parseInline(tokens);
        const t = resolveHref(href, from, docs);
        const attr = title ? ` title="${escapeHtml(title)}"` : "";
        if (t.kind === "hash") return `<a href="#${escapeHtml(t.hash)}" data-hash="${escapeHtml(t.hash)}"${attr}>${inner}</a>`;
        if (t.kind === "doc") return `<a href="${escapeHtml(t.to)}" data-doc="${escapeHtml(t.to)}"${attr}>${inner}</a>`;
        if (t.kind === "external") return `<a href="${escapeHtml(t.href)}"${/^https?:/i.test(t.href) ? ' target="_blank" rel="noopener noreferrer"' : ""}${attr}>${inner}</a>`;
        return `<span class="doc-dead" title="A source file: it is in the repository, not in these docs">${inner}</span>`;
      },
      image({ href, text, title }) {
        const src = /^[a-z][a-z0-9+.-]*:|^\//i.test(href) ? null : image(href, from);
        return src ? `<img src="${escapeHtml(src)}" alt="${escapeHtml(text)}"${title ? ` title="${escapeHtml(title)}"` : ""} loading="lazy">` : `<span class="doc-dead">${escapeHtml(text)}</span>`;
      },
    },
  });
  // Tables get a box that scrolls sideways on a phone. Any `<table>` in the output is the renderer's: a typed one in the source was escaped.
  return marked.parse(source, { async: false }).replaceAll("<table>", '<div class="doc-scroll"><table>').replaceAll("</table>", "</table></div>");
}

export interface Hit { doc: Doc; heading?: Heading; to: string }

/** Titles first, then headings, for a query of one or more words (all must match). */
export function searchDocs(docs: Doc[], query: string, limit = 12): Hit[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const all = (text: string) => words.every((w) => text.toLowerCase().includes(w));
  const titles: Hit[] = [];
  const heads: Hit[] = [];
  for (const doc of docs) {
    if (all(doc.title)) titles.push({ doc, to: `/docs/${doc.slug}` });
    for (const h of doc.headings) {
      if (h.depth > 1 && (all(h.text) || (all(`${doc.title} ${h.text}`) && !all(doc.title)))) heads.push({ doc, heading: h, to: `/docs/${doc.slug}#${h.id}` });
    }
  }
  titles.sort((a, b) => Number(!a.doc.title.toLowerCase().startsWith(words[0]!)) - Number(!b.doc.title.toLowerCase().startsWith(words[0]!)));
  return [...titles, ...heads].slice(0, limit);
}
