import { describe, expect, it } from "vitest";
import { onOffer, parseReleases } from "./releases.ts";

const gh = (version: string, body = "", over: Record<string, unknown> = {}) => ({
  tag_name: `v${version}`, draft: false, prerelease: false, published_at: "2026-12-01T10:00:00Z", body, html_url: `https://github.com/OneNomad-LLC/basecamp/releases/tag/v${version}`, ...over,
});
const offered = (running: string, ...list: unknown[]) => onOffer(parseReleases(list), running);
const versions = (running: string, ...list: unknown[]) => offered(running, ...list).map((r) => r.version);

describe("which releases a server is offered", () => {
  it("orders numbers as numbers and a suffix below the same number without one, part by part", () => {
    expect(versions("0.1.0-beta.1", gh("0.9.0"), gh("0.10.0"), gh("0.1.0-beta.9"), gh("0.1.0-beta.10"), gh("0.1.0"), gh("0.1.0-rc.1")))
      .toEqual(["0.10.0", "0.9.0", "0.1.0", "0.1.0-rc.1", "0.1.0-beta.10", "0.1.0-beta.9"]);
  });

  it("offers a server on a full release only full releases, and one on a pre-release both", () => {
    const list = [gh("0.3.0-beta.1"), gh("0.2.1"), gh("0.2.1-rc.1"), gh("0.3.0-rc.2", "", { prerelease: true })];
    expect(versions("0.2.0", ...list)).toEqual(["0.2.1"]);
    expect(versions("0.2.0-beta.3", ...list)).toEqual(["0.3.0-rc.2", "0.3.0-beta.1", "0.2.1", "0.2.1-rc.1"]);
    // GitHub's own pre-release mark counts even when the version has no suffix.
    expect(versions("0.2.0", gh("0.2.5", "", { prerelease: true }))).toEqual([]);
  });

  it("leaves out drafts, tags that are not versions, the running version and older ones", () => {
    expect(versions("0.2.0", gh("0.3.0", "", { draft: true }), { tag_name: "nightly" }, gh("0.2.0"), gh("0.1.9"), gh("0.2.1"))).toEqual(["0.2.1"]);
    expect(() => parseReleases({ message: "Not Found" })).toThrow();
  });

  it("reads the time, the notes and the page, and keeps no address that is not https", () => {
    expect(offered("0.2.0", gh("0.2.1", "Fixes.")))
      .toEqual([{ version: "0.2.1", publishedAt: "2026-12-01T10:00:00.000Z", notes: "Fixes.", url: "https://github.com/OneNomad-LLC/basecamp/releases/tag/v0.2.1", prerelease: false, breaking: false }]);
    expect(offered("0.2.0", gh("0.2.1", "", { html_url: "javascript:alert(1)", published_at: "soon", body: null }))[0]).toMatchObject({ url: "", publishedAt: null, notes: "" });
  });
});

describe("breaking changes", () => {
  it("is a `Breaking changes` heading at any level, in any case, with GitHub's line ends", () => {
    for (const notes of ["## Breaking changes\n- x", "# BREAKING CHANGES", "intro\r\n\r\n### Breaking Changes\r\n\r\n- x\r\n", "###### breaking changes:"]) {
      expect(offered("0.2.0", gh("0.2.1", notes))[0]!.breaking, notes).toBe(true);
    }
    for (const notes of ["No breaking changes in this one.", "## Changes\n- breaking changes: none", "##Breaking changes", "## Breaking changes we avoided"]) {
      expect(offered("0.2.0", gh("0.2.1", notes))[0]!.breaking, notes).toBe(false);
    }
  });

  it("is a major version above the running one", () => {
    expect(offered("1.4.0", gh("2.0.0"), gh("1.5.0")).map((r) => r.breaking)).toEqual([true, false]);
    expect(offered("1.9.0-rc.1", gh("2.0.0-beta.1"))[0]!.breaking).toBe(true);
  });
});
