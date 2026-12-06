import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Marked, type Token } from "marked";
import { describe, expect, it } from "vitest";
import { buildDocs, docOrder, headingsOf } from "./docs-model.ts";
import { learn, learnPath } from "./learn.ts";

const docsRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../docs");
const markdownIn = (dir: string): string[] => {
  const full = join(docsRoot, dir);
  return existsSync(full) ? readdirSync(full, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".md")).map((f) => `${dir}/${f.replaceAll("\\", "/")}`) : [];
};
// What the Docs page bundles (screens/DocsFrame.tsx), plus the generated API reference that /docs/api replaces.
const bundled = [...markdownIn("guides"), ...markdownIn("agents"), "cli/reference.md", "mcp/reference.md", "api/errors.md"];
const scanned = [...bundled, "api/reference.md"].filter((p) => existsSync(join(docsRoot, p)));
const read = (path: string) => readFileSync(join(docsRoot, path), "utf8");
const docs = buildDocs(Object.fromEntries(bundled.map((p) => [p, read(p)])));

describe("Learn more links", () => {
  it.each(Object.keys(learn) as (keyof typeof learn)[])("%s names a bundled guide and a heading in it", (topic) => {
    const [slug, anchor] = learn[topic];
    const doc = docs.find((d) => d.slug === slug);
    expect(doc, `no guide called ${slug}`).toBeDefined();
    expect(doc!.headings.map((h) => h.id), `${learnPath(topic)}`).toContain(anchor);
  });
});

describe("the Docs navigation order", () => {
  it("lists every guide in docs/guides and nothing that is not a guide or reference", () => {
    const slugs = docs.map((d) => d.slug);
    expect(markdownIn("guides").map((p) => docs.find((d) => d.path === p)!.slug).filter((s) => !docOrder.includes(s))).toEqual([]);
    expect(docOrder.filter((s) => !slugs.includes(s))).toEqual([]);
  });
});

function linksOf(source: string): string[] {
  const out: string[] = [];
  const marked = new Marked();
  marked.walkTokens(marked.lexer(source), (t: Token) => { if (t.type === "link" || t.type === "image") out.push(t.href); });
  return out;
}

describe("links inside docs/", () => {
  it("every relative link reaches a file that exists and, with an #anchor, a heading in it", () => {
    const broken: string[] = [];
    for (const path of scanned) {
      for (const href of linksOf(read(path))) {
        if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("/")) continue;
        const [file = "", hash] = href.split("#", 2);
        const target = file === "" ? path : join(dirname(path), decodeURI(file.split("?")[0]!)).replaceAll("\\", "/");
        const full = resolve(docsRoot, target);
        if (!existsSync(full)) { broken.push(`${path}: ${href} (no such file)`); continue; }
        if (hash && target.endsWith(".md") && statSync(full).isFile() && !headingsOf(readFileSync(full, "utf8")).some((h) => h.id === hash)) broken.push(`${path}: ${href} (no such heading)`);
      }
    }
    expect(broken).toEqual([]);
  });
});
