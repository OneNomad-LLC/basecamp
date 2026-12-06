import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generateOpenApi } from "@onenomad/schema/openapi";
import { areaTitles, filterOperations, parseApi } from "./docs-api.ts";
import { buildDocs, headingsOf, renderMarkdown, resolveHref, safeDecode, searchDocs, slugify, slugOf } from "./docs-model.ts";

const guide = (title: string, body = "") => `# ${title}\n\n${body}`;
const docs = buildDocs({
  "guides/zebra.md": guide("Zebra things", "A late guide.\n\n## Stripes\n\n## Stripes\n"),
  "guides/getting-started.md": guide("Getting started", "Install the server, then deploy.\n\n## Your first app\n\n### The `camp` CLI\n"),
  "guides/environment-variables.md": guide("Environment variables", "Set them per environment.\n\n## Secrets\n"),
  "guides/apple.md": guide("Apple pie"),
  "agents/INSTALL.md": guide("Install by agent"),
  "cli/reference.md": guide("CLI reference"),
  "api/reference.md": guide("API reference (generated)"),
});

describe("docs navigation", () => {
  it("puts getting started first, then the listed guides, then the rest by title", () => {
    expect(docs.map((d) => d.slug)).toEqual(["getting-started", "environment-variables", "apple", "zebra", "agents-install", "cli-reference"]);
  });
  it("keeps the generated API reference out: /docs/api replaces it", () => {
    expect(docs.some((d) => d.path === "api/reference.md")).toBe(false);
  });
  it("takes a title from the first heading, and a summary from the first paragraph", () => {
    expect(docs[0]!.title).toBe("Getting started");
    expect(docs[0]!.summary).toBe("Install the server, then deploy.");
  });
  it("names a guide by its file and any other file by its folder", () => {
    expect([slugOf("guides/dns.md"), slugOf("agents/MCP.md"), slugOf("cli/reference.md"), slugOf("api/errors.md")]).toEqual(["dns", "agents-mcp", "cli-reference", "api-errors"]);
  });
  it("lists every markdown file of docs/guides and docs/agents from the repository", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "../../../docs");
    const files = Object.fromEntries(["guides", "agents"].flatMap((dir) => readdirSync(join(root, dir)).filter((f) => f.endsWith(".md")).map((f) => [`${dir}/${f}`, readFileSync(join(root, dir, f), "utf8")])));
    const built = buildDocs(files);
    expect(built.length).toBe(Object.keys(files).length);
    expect(built.every((d) => d.title.length > 0 && !/\.md$/.test(d.title))).toBe(true);
    expect(new Set(built.map((d) => d.slug)).size).toBe(built.length);
  });
  it("renders every bundled guide with the same heading ids as its outline", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "../../../docs");
    const files = Object.fromEntries(["guides", "agents"].flatMap((dir) => readdirSync(join(root, dir)).filter((f) => f.endsWith(".md")).map((f) => [`${dir}/${f}`, readFileSync(join(root, dir, f), "utf8")])));
    const built = buildDocs(files);
    for (const doc of built) {
      const ids = [...renderMarkdown(doc.source, doc.path, built).matchAll(/<h[1-6] id="([^"]*)"/g)].map((m) => m[1]);
      expect(ids, doc.path).toEqual(doc.headings.map((h) => h.id));
    }
  });
});

describe("headings", () => {
  it("are anchored the way GitHub does, repeats numbered", () => {
    expect(slugify("The `camp` CLI: first steps!")).toBe("the-camp-cli-first-steps");
    expect([slugify("`get_app`"), slugify("13.1 The doctor")]).toEqual(["get_app", "131-the-doctor"]);
    expect(headingsOf("# A\n\n## Same\n\n## Same\n").map((h) => h.id)).toEqual(["a", "same", "same-1"]);
    expect(docs.find((d) => d.slug === "zebra")!.headings.map((h) => h.id)).toEqual(["zebra-things", "stripes", "stripes-1"]);
  });
});

describe("links between guides", () => {
  const from = "guides/getting-started.md";
  it("stay inside the dashboard, with their anchor", () => {
    expect(resolveHref("environment-variables.md#secrets", from, docs)).toEqual({ kind: "doc", to: "/docs/environment-variables#secrets" });
    expect(resolveHref("../cli/reference.md", from, docs)).toEqual({ kind: "doc", to: "/docs/cli-reference" });
    expect(resolveHref("../agents/INSTALL.md", from, docs)).toEqual({ kind: "doc", to: "/docs/agents-install" });
    expect(resolveHref("../api/reference.md#apps", from, docs)).toEqual({ kind: "doc", to: "/docs/api#apps" });
    expect(resolveHref("#your-first-app", from, docs)).toEqual({ kind: "hash", hash: "your-first-app" });
  });
  it("go nowhere when the target is a source file, a missing file, or outside docs/", () => {
    expect(resolveHref("../../apps/server/src/index.ts", from, docs)).toEqual({ kind: "dead" });
    expect(resolveHref("missing.md", from, docs)).toEqual({ kind: "dead" });
    expect(resolveHref("../../../../etc/passwd", from, docs)).toEqual({ kind: "dead" });
    expect(resolveHref("/etc/passwd", from, docs)).toEqual({ kind: "dead" });
  });
  it("survive a malformed percent sequence", () => {
    expect(resolveHref("foo%zz.md", from, docs)).toEqual({ kind: "dead" });
    expect(safeDecode("%E0%A4%A")).toBe("%E0%A4%A");
    expect(safeDecode("a%20b")).toBe("a b");
  });
  it("refuse a script address and open a web one in a new tab", () => {
    expect(resolveHref("javascript:alert(1)", from, docs)).toEqual({ kind: "dead" });
    expect(resolveHref("data:text/html,x", from, docs)).toEqual({ kind: "dead" });
    expect(resolveHref("https://example.com/x", from, docs)).toEqual({ kind: "external", href: "https://example.com/x" });
  });
});

describe("rendered markdown", () => {
  const render = (md: string) => renderMarkdown(md, "guides/getting-started.md", docs);
  it("shows raw HTML as text and drops comments", () => {
    const html = render("<!-- generated -->\n\n<script>alert(1)</script>\n\nA <img src=x onerror=alert(1)> word.\n");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("generated");
    expect(html).toContain("&lt;script&gt;");
  });
  it("turns a guide link into an in-dashboard link, and a source link into plain text", () => {
    const html = render("[env](environment-variables.md#secrets) and [code](../../apps/x.ts) and [bad](javascript:alert(1))");
    expect(html).toContain('href="/docs/environment-variables#secrets"');
    expect(html).toContain('data-doc="/docs/environment-variables#secrets"');
    expect(html).not.toContain("apps/x.ts\"");
    expect(html).not.toContain("javascript:");
  });
  it("gives headings anchors and code blocks a copy button, escaping the code", () => {
    const html = render("## Your first app\n\n```sh\ncamp deploy <dir>\n```\n");
    expect(html).toContain('<h2 id="your-first-app">');
    expect(html).toContain("data-copy");
    expect(html).toContain("camp deploy &lt;dir&gt;");
  });
  it("loads no image from another host", () => {
    expect(render("![x](https://evil.example/a.png)")).not.toContain("<img");
    expect(renderMarkdown("![x](a.png)", "guides/x.md", docs, (s) => `/assets/${s}`)).toContain('src="/assets/a.png"');
  });
  it("puts a table in a box that scrolls", () => {
    expect(render("| a | b |\n|---|---|\n| 1 | 2 |\n")).toContain('<div class="doc-scroll"><table>');
  });
});

describe("search", () => {
  it("finds titles first, then headings of other guides", () => {
    const hits = searchDocs(docs, "secrets");
    expect(hits.map((h) => h.to)).toEqual(["/docs/environment-variables#secrets"]);
    expect(searchDocs(docs, "start")[0]!.to).toBe("/docs/getting-started");
    expect(searchDocs(docs, "first app")[0]!.to).toBe("/docs/getting-started#your-first-app");
    expect(searchDocs(docs, "  ")).toEqual([]);
    expect(searchDocs(docs, "nonsense words")).toEqual([]);
  });
});

describe("the API page", () => {
  const api = parseApi(generateOpenApi("1.2.3", { appsCreate: { role: "admin", cli: ["camp apps create"], mcp: ["create_app"] } }));
  const create = api.operations.find((o) => o.id === "appsCreate")!;

  it("lists every route, grouped by area, stamped with the version", () => {
    expect(api.version).toBe("1.2.3");
    expect(api.operations.length).toBeGreaterThan(200);
    expect(api.areas.reduce((n, a) => n + a.operations.length, 0)).toBe(api.operations.length);
    expect(api.areas.map((a) => a.title)).toContain("Apps");
  });
  it("has an area title for the first word of every operation id, or one that reads well capitalised", () => {
    const words = [...new Set(api.operations.map((o) => /^[a-z]+/.exec(o.id)![0]))];
    // A new first word must either get an areaTitles entry or be added here, as a word that is its own title once capitalised.
    const selfTitled = ["tokens", "projects", "apps", "deployments", "domains", "environments", "audit", "backups", "server", "notifications", "metrics", "insights", "analytics", "drains", "protection", "firewall", "rollouts"];
    expect(words.filter((w) => !(w in areaTitles) && !selfTitled.includes(w))).toEqual([]);
    expect(Object.keys(areaTitles).filter((w) => !words.includes(w))).toEqual([]);
  });
  it("says what a route needs, takes, answers and can fail with", () => {
    expect(create).toMatchObject({ method: "POST", path: "/v1/projects/{project}/apps", dryRun: true, role: "admin", cli: ["camp apps create"], mcp: ["create_app"] });
    expect(create.access).toContain("deploy");
    expect(create.parameters.map((p) => p.name)).toEqual(["project"]);
    expect(create.body).toMatchObject({ kind: "json" });
    expect(create.body && create.body.kind === "json" && create.body.fields.map((f) => f.name)).toContain("name");
    expect(create.response).toMatchObject({ status: "201" });
    expect(create.response?.fields.map((f) => f.name)).toContain("slug");
    expect(create.errors).toContainEqual({ status: "404", codes: ["not_found"] });
  });
  it("gives a curl example with the token, the body and the path's placeholders", () => {
    expect(create.curl).toContain('curl -X POST "$SERVER_URL/v1/projects/<project>/apps"');
    expect(create.curl).toContain('-H "Authorization: Bearer $TOKEN"');
    expect(create.curl).toContain("-d '{");
    expect(api.operations.find((o) => o.id === "healthGet")!.curl).not.toContain("Authorization");
  });
  it("reads an upload and a stream", () => {
    expect(api.operations.find((o) => o.id === "uploadsCreate")!.body).toMatchObject({ kind: "upload", field: "file" });
    expect(api.operations.find((o) => o.id === "appsLogsStream")!.response).toMatchObject({ stream: true });
  });
  it("filters by path, name, command or tool, every word having to match", () => {
    const ids = (q: string) => filterOperations(api.operations, q).map((o) => o.id);
    expect(ids("apps create")).toContain("appsCreate");
    expect(ids("create_app")).toEqual(["appsCreate"]);
    expect(ids("camp apps create")).toContain("appsCreate");
    expect(ids("zzzz")).toEqual([]);
    expect(ids("")).toHaveLength(api.operations.length);
  });
});
