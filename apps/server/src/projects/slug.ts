import { ApiException, apiError } from "@onenomad/schema/errors";

/** "Café Web App!" becomes "cafe-web-app". Never empty, never longer than 55 so a suffix still fits in 63. */
export function slugify(name: string, fallback: string): string {
  const s = name.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 55).replace(/-+$/, "");
  return s || fallback;
}

/** `base` if free, else `base-2`, `base-3`, ... `taken` is every slug in the scope. */
export function freeSlug(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

/** Postgres unique violation: a concurrent create took the slug between our check and our insert. */
export const isUniqueViolation = (e: unknown): boolean => {
  const x = e as { code?: string; cause?: { code?: string } } | null;
  return x?.code === "23505" || x?.cause?.code === "23505";
};

export const slugConflict = (what: "project" | "app" | "service", slug: string) =>
  new ApiException(apiError("conflict", { reason: "slug_taken", slug }, {
    message: `A ${what} with the slug "${slug}" already exists.`,
    hint: `Pick a different ${what === "app" ? "name" : "name or slug"} and try again.`,
  }));
