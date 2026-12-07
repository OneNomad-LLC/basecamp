import { isKnownActor, type Actor } from "@onenomad/schema/entities/actor";
import type { Deployment, DeploymentFailure } from "@onenomad/schema/entities/deployment";
import { brand } from "@onenomad/schema/brand";
import { idPrefixes, isId, type Id } from "@onenomad/schema/ids";
import { usageError } from "./errors.ts";

// How a deployment reads to a person: age, who made it, what kind it is, its steps and, when it failed, the whole
// diagnosis. Shared by `deployments`, `rollback` and anything else that shows one. Not in `commands/`: the loader
// treats every file there as a command.

/** A deployment id typed on the command line, checked before any request. A bad one is a usage error, not a server round trip. */
export function deploymentIdArg(raw: string, flag = "<id>"): Id<"dep"> {
  if (isId(raw, idPrefixes.deployment)) return raw;
  throw usageError(`${flag} must be a deployment id, which starts with dep_ (for example dep_0123456789abcdefghjkmnpqrs), not "${raw}".`, `\`${brand.cliCommand} deployments list\` shows the ids.`);
}

/** "45s", "5m", "3h", "2d": how long before `now`. Never negative. */
export function ago(iso: string, now: Date): string {
  const s = Math.max(0, Math.round((now.getTime() - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

/** How long a step or deployment took: "850ms", "12s", "2m 5s". A step that has not ended shows the time so far. */
export function duration(from: string | null, to: string | null, now: Date): string {
  if (!from) return "-";
  const ms = Math.max(0, (to ? Date.parse(to) : now.getTime()) - Date.parse(from));
  if (ms < 1000) return `${ms}ms`;
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

/** Who made it. An id that is null belongs to someone or something since deleted. */
export function actorLabel(actor: Actor): string {
  if (!isKnownActor(actor)) return `unknown actor (${actor.type})`; // a kind a newer server added
  if (actor.type === "user") return actor.label ?? actor.userId ?? "deleted user";
  return actor.label ? `token ${actor.label}` : actor.tokenId ? `token ${actor.tokenId}` : "deleted token";
}

/** What identifies a deployment's source in a list: the commit's short sha and message for a git deployment, the ref for an upload. */
export const refLabel = (d: Deployment): string => (d.commit ? `${d.commit.sha.slice(0, 7)} ${d.commit.message.length > 40 ? `${d.commit.message.slice(0, 39)}...` : d.commit.message}` : d.ref);

/** A rollback names the deployment whose image it reuses; a built deployment has none. */
export const kindLabel = (d: Deployment): string => (d.rolledBackFrom ? `rollback to ${d.rolledBackFrom}` : "build");

/** An empty tail with this flag is not an empty log: the caller is not allowed to read it. */
export const LOGS_HIDDEN_NOTE = "  last lines: hidden. This login cannot read logs: a token needs the logs:read scope.";

const lines = (indent: string, items: readonly string[]) => items.map((l) => `${indent}${l}`);

/** The failure laid out for a person: what failed, the output, what to do, the command, and what is still serving. */
export function describeFailure(f: DeploymentFailure): string[] {
  return [
    `Failed at the "${f.step}" step (${f.kind}).`,
    `  reason:  ${f.reason}`,
    ...(f.logsHidden ? [LOGS_HIDDEN_NOTE] : f.lastLines.length ? ["  last lines:", ...lines("    | ", f.lastLines)] : ["  last lines: none"]),
    `  next:    ${f.nextAction}`,
    ...(f.command ? [`  run:     ${f.command}`] : []),
    `  serving: ${f.servingDeploymentId ? `${f.servingDeploymentId} is still serving traffic` : "no deployment is recorded as serving traffic"}`,
  ];
}

/** Everything about one deployment, for `deployments get`. */
export function describeDeployment(d: Deployment, now: Date): string {
  const when = (iso: string | null) => (iso ? `${iso} (${ago(iso, now)} ago)` : "-");
  const out = [
    `Deployment ${d.id}`,
    `  status:   ${d.status}${d.status === "live" ? " (serving traffic)" : ""}`,
    `  kind:     ${d.rolledBackFrom ? `rollback to ${d.rolledBackFrom} (no build: it reuses that deployment's image)` : "build"}`,
    `  ref:      ${d.ref}`,
    ...(d.commit ? [`  commit:   ${d.commit.sha.slice(0, 7)} ${d.commit.message}`, `            ${d.commit.repository}${d.commit.author ? `, by ${d.commit.author}` : ""}`] : []),
    `  url:      ${d.url ?? "-"}`,
    `  by:       ${actorLabel(d.createdBy)}`,
    `  created:  ${when(d.createdAt)}`,
    `  started:  ${when(d.startedAt)}`,
    `  finished: ${when(d.finishedAt)}`,
    "  steps:",
  ];
  const width = Math.max(...d.steps.map((s) => s.name.length));
  for (const s of d.steps) out.push(`    ${s.name.padEnd(width)}  ${s.status.padEnd(9)}  ${duration(s.startedAt, s.finishedAt, now)}`);
  if (d.failure) out.push("", ...describeFailure(d.failure));
  return out.join("\n");
}
