import { z } from "zod";
import { brand } from "../brand.ts";
import { openEnum } from "../open-enum.ts";
import { timestamp } from "./common.ts";

// The server's own updates: the releases newer than the running version (read from GitHub's public releases), the owner's two switches, and how
// the update the owner (or the automatic switch) started is going. The server cannot replace its own container: an updater on the host does it,
// and without one the answer carries the command to run on the server instead.

export const updateStates = ["none", "requested", "running", "succeeded", "failed"] as const;

export const releaseSchema = z.object({
  version: z.string().describe("The release's version, without the `v` of its tag."),
  publishedAt: timestamp.nullable(),
  notes: z.string().describe("The release notes, as Markdown. Long notes are cut."),
  url: z.string().describe("The release's page."),
  prerelease: z.boolean(),
  breaking: z.boolean().describe("The notes have a `Breaking changes` heading, or the major version is above the running one."),
}).meta({ id: "ServerRelease" });
export type Release = z.infer<typeof releaseSchema>;

export const updateRunSchema = z.object({
  state: openEnum(updateStates).describe("`none`: no update was started. `requested`: waiting for the updater on the server. `running`, then `succeeded` or `failed`."),
  version: z.string().nullable().describe("The version it updates to."),
  requestedAt: timestamp.nullable(),
  startedAt: timestamp.nullable(),
  finishedAt: timestamp.nullable(),
  exitCode: z.number().int().nullable(),
  code: z.string().nullable().describe("The installer's error code, when it failed."),
  message: z.string().nullable().describe("What the updater said, or that the request was not picked up."),
  notPickedUp: z.boolean().describe("True when the request has waited 10 minutes without the updater starting: check the updater on the server."),
  log: z.array(z.string()).describe("The last lines of the installer's output of the last run."),
}).meta({ id: "ServerUpdateRun" });

export const updateHostSchema = z.object({
  behind: z.boolean().describe("The host was set up by an older installer than this server needs, so some of its features wait (apps on their own project networks)."),
  finishing: z.boolean().describe("The server has asked the updater for one more run of its own version to bring the host up to date; nothing to do."),
  command: z.string().nullable().describe("Set when the host is behind and the dashboard cannot finish it (no updater, or the finishing run failed): the command to run on the server."),
}).meta({ id: "ServerUpdateHost" });

export const serverUpdateSchema = z.object({
  version: z.string().describe("The version this server runs."),
  checkAutomatically: z.boolean().describe("Ask GitHub for new releases every 6 hours. On by default."),
  updateAutomatically: z.boolean().describe("Install a newer release found by a check without asking. Off by default. A release with breaking changes is never installed automatically."),
  checkedAt: timestamp.nullable().describe("When the releases were last asked for, UTC with milliseconds; null before the first check."),
  checkError: z.string().nullable().describe("Why the last check failed; null when it worked. `releases` are then those of the last check that worked."),
  releases: z.array(releaseSchema).describe("The releases newer than the running version, newest first. Empty: the server is up to date as far as the last check knows."),
  breaking: z.boolean().describe("True when updating to the newest release crosses a release with breaking changes: starting it needs `acceptBreaking`."),
  canUpdate: z.boolean().describe("The host has an updater, so an update can be started from here. False: run `command` on the server."),
  command: z.string().nullable().describe("The command that installs the newest release when run on the server; null when there is none newer."),
  update: updateRunSchema,
  host: updateHostSchema,
}).meta({ id: "ServerUpdate" });
export type ServerUpdate = z.infer<typeof serverUpdateSchema>;

export const updateSettingsInputSchema = z.object({
  checkAutomatically: z.boolean().optional(),
  updateAutomatically: z.boolean().optional(),
}).refine((b) => b.checkAutomatically !== undefined || b.updateAutomatically !== undefined, "Give checkAutomatically, updateAutomatically or both.").meta({ id: "UpdateSettingsInput" });

export const startUpdateInputSchema = z.object({
  version: z.string().min(1).max(64).optional().describe("One of the versions in `releases`. Default: the newest."),
  acceptBreaking: z.boolean().optional().describe("Needed when a release from the running version up to the chosen one has breaking changes."),
}).meta({ id: "StartUpdateInput" });

/** What a person runs on the server to install a version there. */
export const upgradeCommand = (version: string): string => `sudo ${brand.adminCommand} upgrade --version ${version}`;

/** The releases from the running version up to and including `version` that have breaking changes (`releases` is newest first). */
export const breakingUpTo = (releases: readonly Release[], version: string): Release[] => {
  const at = releases.findIndex((r) => r.version === version);
  return at < 0 ? [] : releases.slice(at).filter((r) => r.breaking);
};

/** The state in plain text: what `camp server update` prints and the MCP tools answer with. */
export function updateText(u: ServerUpdate): string {
  const newest = u.releases[0];
  const run = u.update;
  const lines = [
    `Server ${u.version}. ${u.checkedAt ? `Last checked ${u.checkedAt}.` : "Never checked."}${u.checkError ? ` The last check failed: ${u.checkError}` : ""}`,
    newest ? `Version ${newest.version} is available${newest.publishedAt ? ` (published ${newest.publishedAt})` : ""}: ${newest.url}` : "No newer release is known.",
  ];
  const breaking = breakingUpTo(u.releases, newest?.version ?? "");
  if (breaking.length > 0) {
    lines.push(`BREAKING CHANGES in ${breaking.map((r) => r.version).join(", ")}. Read the notes before updating:`);
    for (const r of breaking) lines.push("", `--- ${r.version} ---`, r.notes.trim());
    lines.push("");
  }
  if (newest && !u.canUpdate) lines.push(`This server has no updater, so the update is run on the server: \`${u.command}\``);
  if (u.host.finishing) lines.push("The server is finishing the update on the host (one more run of the same version, started by the server). Nothing to do.");
  if (u.host.command) lines.push(`The host was set up by an older installer and still needs finishing: run \`${u.host.command}\` on the server.`);
  if (run.state !== "none") {
    lines.push(`Update to ${run.version ?? "?"}: ${run.state}${run.exitCode !== null ? ` (exit ${run.exitCode}${run.code ? `, ${run.code}` : ""})` : ""}.${run.message ? ` ${run.message}` : ""}`);
    if (run.state === "failed" && run.log.length > 0) lines.push(...run.log.slice(-20).map((l) => `  ${l}`));
  }
  lines.push(`Check automatically: ${u.checkAutomatically ? "on" : "off"}. Update automatically: ${u.updateAutomatically ? "on" : "off"}.`);
  return lines.join("\n");
}
