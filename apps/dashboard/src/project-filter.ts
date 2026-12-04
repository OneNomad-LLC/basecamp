// The "All Projects" / one project filter the account pages share (8.1). It lives in the URL as `?project=<slug>`,
// so a page reads it with `projectFilter(query)` and a link can carry it.

export const projectFilter = (query: URLSearchParams): string | null => query.get("project") || null;

/** The path with the filter set (a slug) or cleared (null), leaving other query parameters alone. */
export function withProjectFilter(path: string, query: URLSearchParams, slug: string | null): string {
  const q = new URLSearchParams(query);
  if (slug) q.set("project", slug); else q.delete("project");
  const s = q.toString();
  return s ? `${path}?${s}` : path;
}
