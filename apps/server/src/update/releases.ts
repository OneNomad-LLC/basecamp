import type { Release } from "@onenomad/schema/entities/update";
import { compareSemver, isSemver } from "@onenomad/schema/flags/evaluate";

// Which of GitHub's releases a server is offered, and which of them have breaking changes. Pure: no network, no database.

/** A release as the check stores it: `breaking` is worked out on reading, against the version running then. */
export type StoredRelease = Omit<Release, "breaking">;

const MAX_NOTES = 20_000;
const hasSuffix = (version: string): boolean => /^v?\d+\.\d+\.\d+-/.test(version);
const major = (version: string): number => Number(/^v?(\d+)/.exec(version)?.[1] ?? 0);
/** A Markdown heading `Breaking changes`, at any level and in any case (GitHub's notes end their lines with CR LF). */
const BREAKING_HEADING = /^#{1,6}[ \t]+breaking changes[ \t:]*#*[ \t]*\r?$/im;

/** GitHub's `GET /repos/{owner}/{repo}/releases` answer as releases: drafts and tags that are not versions are left out. Throws when it is not a list. */
export function parseReleases(json: unknown): StoredRelease[] {
  if (!Array.isArray(json)) throw new Error("GitHub's answer was not a list of releases.");
  return (json as Record<string, unknown>[]).flatMap((r) => {
    const version = typeof r?.["tag_name"] === "string" ? r["tag_name"].replace(/^v/, "") : "";
    if (r?.["draft"] === true || !isSemver(version) || version.length > 64) return [];
    const published = typeof r["published_at"] === "string" ? new Date(r["published_at"]) : null;
    const url = typeof r["html_url"] === "string" && r["html_url"].startsWith("https://") ? r["html_url"] : "";
    return [{
      version, url, notes: typeof r["body"] === "string" ? r["body"].slice(0, MAX_NOTES) : "",
      publishedAt: published && !Number.isNaN(published.getTime()) ? published.toISOString() : null,
      prerelease: r["prerelease"] === true || hasSuffix(version),
    }];
  });
}

/**
 * The releases newer than `running`, newest first. A server on a pre-release (a version with a suffix) is offered pre-releases and full
 * releases; a server on a full release only full ones.
 */
export function newerThan(releases: readonly StoredRelease[], running: string): StoredRelease[] {
  const pre = hasSuffix(running);
  return releases
    .filter((r) => (compareSemver(r.version, running) ?? 0) > 0 && (pre || !r.prerelease))
    .sort((a, b) => compareSemver(b.version, a.version) ?? 0);
}

/** `newerThan`, each release marked breaking when its notes have a `Breaking changes` heading or its major version is above the running one. */
export const onOffer = (releases: readonly StoredRelease[], running: string): Release[] =>
  newerThan(releases, running).map((r) => ({ ...r, breaking: BREAKING_HEADING.test(r.notes) || major(r.version) > major(running) }));
