import { brand, redeployCommand } from "@onenomad/schema/brand";
import type { StoredFailure, DeploymentStepName, DiagnosisKind } from "@onenomad/schema/entities/deployment";
import { buildMemoryLimitBounds, defaultBuildMemoryLimitMb } from "@onenomad/schema/entities/app";
import { redact } from "../logs/store.ts";

/**
 * Failure diagnosis (F13). A pure function: the build and deploy jobs record facts, this turns them into
 * a plain-words reason and a next step. A table of small ordered matchers; the first that applies wins.
 * To add a case: add a kind, add one entry to `matchers` in the right place, add one test.
 *
 * Rule: only say what the facts support. A cause that is not visible is "unrecognised", never a guess.
 */

/** What the health check saw when it tried the container. */
export type HealthCheckResult = "refused" | "timeout" | "no_certificate" | { status: number };

export interface ContainerFacts {
  /** False while the container was still running when the check gave up. */
  exited: boolean;
  /** Docker's exit code, when it exited. */
  exitCode: number | null;
  oomKilled: boolean;
}

export interface HealthCheckFacts {
  port: number;
  path: string;
  saw: HealthCheckResult;
  /** How long the check kept trying, if known. */
  waitedSeconds?: number;
}

export interface DiagnoseFacts {
  /** The deployment step that failed. */
  step: DeploymentStepName;
  deploymentId: string;
  /** The app's slug, used in commands. */
  appSlug: string;
  /** The app's configured port and memory limit. */
  port: number;
  memoryLimitMb: number;
  /** The memory limit the build ran under (its own setting, not the app's). Absent: the server default. */
  buildMemoryLimitMb?: number;
  /** The build was stopped because it ran past its time limit: how long it ran and what the limit was. */
  buildTimeout?: { ranSeconds: number; limitSeconds: number } | null;
  /** `BuildStepError.step` ("Step 3/5 : RUN npm ci", "build: npm run build", "out of memory", "cancelled", "detect"). */
  buildStep?: string | null;
  /** The last log lines of the failing step, already redacted by the log store. */
  lastLines: readonly string[];
  /** Deploy failures: what was observed about the container. */
  container?: ContainerFacts | null;
  /** Deploy failures: the health check that failed. */
  check?: HealthCheckFacts | null;
  /** The deployment is cancelled; `cancelledBy` is a display name, if known. */
  cancelled?: boolean;
  cancelledBy?: string | null;
  /** The code could not be fetched from GitHub (a deployment from a repository): what went wrong, and where. */
  source?: { problem: "gone" | "access" | "unavailable" | "unsafe" | "too_large"; repository: string; detail?: string };
  /** The build was refused because the server's disk is nearly full: what was free. */
  diskLow?: { freeBytes: number; totalBytes: number } | null;
  /** The server stopped while this deployment was in progress, so nothing finished it. */
  interrupted?: boolean;
  /** The app's address could not be worked out (the server's address is not an IP, or a row is gone): what went wrong, in a sentence. */
  addressProblem?: string;
  /** The switch found the address already routed to a different app: the address. Nothing was changed. */
  addressConflict?: string;
  /** After a failed switch the old route could not be put back: the proxy may still send traffic to the new container, which was kept. */
  routeNotRestored?: boolean;
  /** The proxy accepted the route, but a request through it did not reach the new container: what that request saw. */
  routeProbe?: string;
  /** Domain mode: the proxy still had no usable certificate for the app's new address after the wait: the address and the seconds waited. */
  certificateWait?: { host: string; waitedSeconds: number };
  /** The deployment serving traffic now (a previous version, or null if none). */
  liveDeploymentId: string | null;
  /** Secret values to mask again in anything echoed. Belt and braces: lines are already redacted. */
  secrets?: readonly string[];
}

export { diagnosisKinds } from "@onenomad/schema/entities/deployment";
export type { DiagnosisKind } from "@onenomad/schema/entities/deployment";
/** What `diagnose` returns, and what is stored in `deployment.failure`: the public failure shape. */
export type Diagnosis = StoredFailure;

interface Finding {
  reason: string;
  nextAction: string;
  command?: string | null;
}

interface Ctx {
  facts: DiagnoseFacts;
  /** Render for a reader who may not read logs: every quoted log line becomes a note. */
  hideLog?: boolean;
  lines: readonly string[];
  text: string;
  buildStep: string;
  cmd: (...parts: string[]) => string;
  redeploy: string;
}

export interface Matcher {
  kind: DiagnosisKind;
  match: (c: Ctx) => Finding | null;
}

const MAX_LINES = 30;
const MAX_QUOTE = 300;

/** What stands where a log line was quoted, in the form for a caller without log access. */
export const LOG_HIDDEN = "(a log line: hidden, because reading logs needs the logs:read scope)";

const quote = (c: Ctx, s: string): string => {
  if (c.hideLog) return LOG_HIDDEN;
  const one = redact(s.trim(), c.facts.secrets ?? []);
  return one.length > MAX_QUOTE ? `${one.slice(0, MAX_QUOTE)}...` : one;
};
const firstMatch = (c: Ctx, re: RegExp): RegExpMatchArray | null => {
  for (const l of c.lines) {
    const m = re.exec(l);
    if (m) return m;
  }
  return null;
};
const firstLine = (c: Ctx, re: RegExp): string | null => c.lines.find((l) => re.test(l)) ?? null;
const lastLineMatching = (c: Ctx, re: RegExp): string | null => [...c.lines].reverse().find((l) => re.test(l)) ?? null;
const logsCommand = (c: Ctx) => c.cmd("logs", c.facts.appSlug, "--deployment", c.facts.deploymentId);

// ---- ports the app printed ------------------------------------------------

export interface PrintedAddress {
  port: number;
  /** True when the host is localhost, 127.x or ::1: unreachable from outside the container. */
  loopback: boolean;
}

const announce = /listening|listen on|started server|running on|local:|serving|ready on|available (?:on|at)|server (?:is )?(?:started|running)/i;
const hostPort = /(?:https?:\/\/)?(localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1?\]|::1|::|[\w.-]+):(\d{2,5})\b/;
const bareRe = /\bport[ :=]+(\d{2,5})\b/i;
const MAX_PORT = 65535;

/** The last address the app announced, from lines such as "Listening on port 8080" or "Local: http://localhost:8080". */
export function printedAddress(lines: readonly string[]): PrintedAddress | null {
  let found: PrintedAddress | null = null;
  for (const l of lines) {
    if (!announce.test(l) || /EADDRINUSE|already in use|error/i.test(l)) continue;
    const hp = hostPort.exec(l);
    // The app's own output is not trusted: "port 99999" is not a port to suggest.
    if (hp && Number(hp[2]) > MAX_PORT) continue;
    if (hp) {
      const host = hp[1]!.toLowerCase();
      found = { port: Number(hp[2]), loopback: host === "localhost" || host.startsWith("127.") || host === "[::1]" || host === "::1" };
      continue;
    }
    const bare = bareRe.exec(l);
    if (bare && Number(bare[1]) <= MAX_PORT) found = { port: Number(bare[1]), loopback: false };
  }
  return found;
}

// ---- matchers, in precedence order ----------------------------------------

const isBuildFailure = (c: Ctx) => c.facts.step === "build";
const containerExited = (c: Ctx) => c.facts.container?.exited === true;
const containerRunning = (c: Ctx) => c.facts.container != null && !c.facts.container.exited;

function raisedMemory(mb: number): number {
  return Math.max(mb * 2, 256);
}

const raisedBuildMemory = (mb: number): number => Math.min(Math.max(mb * 2, 1024), buildMemoryLimitBounds.max);

/** "30 minutes", "1 minute", "45 seconds": whole minutes from a minute up, seconds below. */
function lengthOf(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} second${s === 1 ? "" : "s"}`;
  const m = Math.round(s / 60);
  return `${m} minute${m === 1 ? "" : "s"}`;
}

// The build was stopped by the server's own time limit (the same stop a cancel uses). Checked before "cancelled":
// the stop can land before the builder started, which reads as a cancel.
const matchBuildTimeout: Matcher = {
  kind: "build_timeout",
  match: (c) => {
    const t = c.facts.buildTimeout;
    if (!t || !isBuildFailure(c)) return null;
    const mb = c.facts.buildMemoryLimitMb ?? defaultBuildMemoryLimitMb;
    const next = raisedBuildMemory(mb);
    const logs = logsCommand(c);
    const raise = `${c.cmd("apps", "set", c.facts.appSlug, "--build-memory", String(next))} && ${c.redeploy}`;
    const longer = c.cmd("apps", "set", c.facts.appSlug, "--build-timeout", "60");
    return {
      reason: `The build ran for ${lengthOf(t.ranSeconds)} and was stopped at its time limit of ${lengthOf(t.limitSeconds)}.`,
      nextAction: `Two causes are likely. Most often the build is short of memory and is thrashing instead of failing: read the end of the log with \`${logs}\`, and if it stops in the middle of a compile or bundle step, raise the build memory limit (now ${mb} MB) with \`${raise}\`. Otherwise it is waiting for input or for the network (a prompt, a download that never ends): fix that in the build. If the build is only slow, allow more time with \`${longer}\`, then deploy again.`,
      command: logs,
    };
  },
};

// Nothing was built: the disk had less room than a build needs. Nothing is wrong with the app.
const matchDiskFull: Matcher = {
  kind: "disk_full",
  match: (c) => {
    const d = c.facts.diskLow;
    if (!d || !isBuildFailure(c)) return null;
    const gb = (n: number) => (n / 1024 ** 3).toFixed(1);
    const fewer = c.cmd("apps", "set", c.facts.appSlug, "--rollback-versions", "3");
    return {
      reason: `The build was not started: only ${gb(d.freeBytes)} GB of the server's ${gb(d.totalBytes)} GB disk is free, and a build needs room for the image and its cache. Nothing is wrong with the app.`,
      nextAction: `Free disk space: delete apps and old deployments you no longer need, keep fewer old versions per app (for example \`${fewer}\`, which applies from the next deploy), or add disk space to the server. Then run \`${c.redeploy}\`.`,
      command: c.redeploy,
    };
  },
};

const matchCancelled: Matcher = {
  kind: "cancelled",
  match: (c) => {
    if (!c.facts.cancelled && c.buildStep !== "cancelled") return null;
    const by = c.facts.cancelledBy ? ` by ${c.facts.cancelledBy}` : "";
    return {
      reason: `This deployment was cancelled${by}. Nothing is wrong with the app.`,
      nextAction: `Nothing to fix. To try again, run \`${c.redeploy}\`.`,
      command: c.redeploy,
    };
  },
};

const matchServerRestarted: Matcher = {
  kind: "server_restarted",
  match: (c) =>
    c.facts.interrupted
      ? {
          reason: "The server restarted while this deployment was in progress, so it was stopped before it finished. Nothing is wrong with the app.",
          nextAction: `Run \`${c.redeploy}\` to start it again.`,
          command: c.redeploy,
        }
      : null,
};

// The code never arrived (task 2.8): GitHub said no, or was not reachable, or sent something that cannot be unpacked. The step is "build": nothing started.
const matchSourceUnavailable: Matcher = {
  kind: "source_unavailable",
  match: (c) => {
    const s = c.facts.source;
    if (!s || s.problem === "too_large") return null;
    const sync = c.cmd("apps", "sync", "--app", c.facts.appSlug, "--force");
    const detail = s.detail ? ` (${s.detail})` : "";
    switch (s.problem) {
      case "gone":
        return {
          reason: `GitHub has no repository ${s.repository} any more, or this server's GitHub App can no longer see it: it was deleted, renamed or moved.`,
          nextAction: `Check the repository on GitHub. If it was renamed or moved, import it again under its new name with \`${c.cmd("apps", "import", "<owner/name>")}\`; if it was deleted, deploy a folder with \`${c.cmd("deploy")}\`.`,
          command: null,
        };
      case "access":
        return {
          reason: `GitHub no longer lets this server read ${s.repository}${detail}. The GitHub App was probably uninstalled, or its access to the repository was removed.`,
          nextAction: `Give the GitHub App access to the repository again (\`${c.cmd("github", "status")}\` shows where it is installed), then run \`${sync}\`.`,
          command: sync,
        };
      case "unsafe":
        return {
          reason: `The code of ${s.repository} was refused because the archive is not safe to unpack${detail}.`,
          nextAction: "Remove the file named from the repository (device files, hard links and links that point outside the folder are not accepted), push, then run the sync again.",
          command: null,
        };
      default:
        return {
          reason: `GitHub could not be reached or did not send the code of ${s.repository}${detail}. Nothing is wrong with the app.`,
          nextAction: `Try again in a moment with \`${sync}\`. If it keeps happening, check that this server can reach GitHub.`,
          command: sync,
        };
    }
  },
};

const matchSourceTooLarge: Matcher = {
  kind: "source_too_large",
  match: (c) => {
    const s = c.facts.source;
    if (s?.problem !== "too_large") return null;
    return {
      reason: `The code of ${s.repository} is larger than this server accepts for one deployment${s.detail ? ` (${s.detail})` : ""}.`,
      nextAction: "Leave large files out of the repository (build output, downloads, media), or ask the server owner to raise the upload limit (CAMP_MAX_UPLOAD_BYTES), then sync again.",
      command: null,
    };
  },
};

// No address for the app, so nothing was started. Nothing is wrong with the app.
const matchAddressUnavailable: Matcher = {
  kind: "address_unavailable",
  match: (c) =>
    c.facts.addressProblem
      ? {
          reason: `The server could not work out an address for this app: ${c.facts.addressProblem} Nothing is wrong with the app.`,
          nextAction: "An app's address is built from the server's record: its IP address (for a server installed with --public-url http://<IPv4>) or its domain (for one installed with --public-url https://<domain>). This server has neither recorded as one of those. Run the installer again with the --public-url the server is meant to have, restart the server (the installer does), then deploy again.",
          command: null,
        }
      : null,
};

// The address the app would be served on is already routed to another app. Nothing was changed.
const matchAddressConflict: Matcher = {
  kind: "address_conflict",
  match: (c) =>
    c.facts.addressConflict
      ? {
          reason: `The address ${c.facts.addressConflict} is already served by a different app, so this version was not switched in and nothing was changed. Nothing is wrong with the app.`,
          nextAction: "Rename this app or its project (the address is built from both names), then deploy again. If the other app was deleted, wait for the server's clean-up or restart the server, then deploy again.",
          command: null,
        }
      : null,
};

// Domain mode: the app is healthy and routed, but the certificate authority has not issued a certificate for its new address. Nothing is wrong with the app.
const matchCertificateNotIssued: Matcher = {
  kind: "certificate_not_issued",
  match: (c) => {
    const w = c.facts.certificateWait;
    if (!w) return null;
    return {
      reason: `The new version passed its health check, but ${w.host} had no certificate after ${w.waitedSeconds} seconds, so it was not switched in and nothing was changed. Nothing is wrong with the app.`,
      nextAction: `Caddy gets each app's certificate from Let's Encrypt the first time the address is used. Check, in this order: (1) DNS: ${w.host} must resolve to this server's IPv4 address, which needs a wildcard A record for the server's domain that is not proxied (not an "orange cloud" record); (2) the server's firewall and the cloud provider's firewall let the internet reach ports 80 and 443; (3) the authority's rate limit for certificates per domain per week (each app address is its own certificate). Caddy says which in its log: \`sudo docker logs nomad-caddy 2>&1 | grep -i -E "obtain|acme|error" | tail -n 20\`. When it is fixed, run \`${c.redeploy}\`.`,
      command: c.redeploy,
    };
  },
};

// The proxy took the route, but a request sent through it never reached the new container. Nothing is wrong with the app.
const matchRouteNotServing: Matcher = {
  kind: "route_not_serving",
  match: (c) =>
    c.facts.routeProbe
      ? {
          reason: `The new version passed its health check, but a request sent through the proxy did not reach it (${c.facts.routeProbe}), so the route was put back and it never received traffic. Nothing is wrong with the app.`,
          nextAction: `Check that the proxy (Caddy) is on the apps network and can reach the app's container, then run \`${c.redeploy}\`.`,
          command: c.redeploy,
        }
      : null,
};

// The new version was healthy; the proxy would not take the route change. Nothing is wrong with the app.
const matchProxyUnavailable: Matcher = {
  kind: "proxy_unavailable",
  match: (c) =>
    c.facts.step === "switch_traffic"
      ? {
          reason: `The new version started and passed its health check, but the proxy did not accept the route change, so it never received traffic. Nothing is wrong with the app.${c.facts.routeNotRestored ? " The proxy also refused to put the old route back, so it may still send traffic to this version: the version was kept running and the server puts the route back at its next start." : ""}`,
          nextAction: `Check that the proxy (Caddy) is running and reachable from the server, then run \`${c.redeploy}\`. The proxy's answer is in lastLines.`,
          command: c.redeploy,
        }
      : null,
};

// The image this deployment runs is no longer on the server (a rollback to a deployment whose image was pruned by hand).
const matchImageMissing: Matcher = {
  kind: "image_missing",
  match: (c) => {
    if (c.facts.step !== "start_container" || c.facts.container?.exited || !/no such image|image .*not found/i.test(c.text)) return null;
    const list = c.cmd("deployments", "list", c.facts.appSlug);
    return {
      reason: "The image this deployment runs is no longer on the server, so it could not be started. Nothing is wrong with the app.",
      nextAction: `Pick another deployment that can still be rolled back to from \`${list}\`, or build the current code again with \`${c.redeploy}\`.`,
      command: list,
    };
  },
};

// A build over its own memory limit: the builder says so ("out of memory"), or a Dockerfile step was killed (exit code 137).
const matchBuildOutOfMemory: Matcher = {
  kind: "build_out_of_memory",
  match: (c) => {
    if (!isBuildFailure(c)) return null;
    if (c.buildStep !== "out of memory" && !/Cannot allocate memory|OOMKilled|returned a non-zero code: 137\b|exit code: 137\b/.test(c.text)) return null;
    const mb = c.facts.buildMemoryLimitMb ?? defaultBuildMemoryLimitMb;
    const next = raisedBuildMemory(mb);
    const command = `${c.cmd("apps", "set", c.facts.appSlug, "--build-memory", String(next))} && ${c.redeploy}`;
    return {
      reason: `The build ran out of memory and was stopped. The build memory limit is ${mb} MB; it is separate from the app's own memory limit.`,
      nextAction: `Raise the build memory limit to ${next} MB and deploy again: \`${command}\`. If it still runs out, the build needs more than that: make sure the server has the memory to spare before raising it further.`,
      command,
    };
  },
};

// The running app was killed for using more memory than its limit. A build that ran out has its own kind above.
const matchOutOfMemory: Matcher = {
  kind: "out_of_memory",
  match: (c) => {
    const ct = c.facts.container;
    // Docker can miss the kernel's out-of-memory report on cgroup v2 when a container dies fast, so a kill (137) counts too:
    // Basecamp never kills a new version before its evidence is read.
    const killed = ct?.exited === true && ct.exitCode === 137;
    if (ct?.oomKilled !== true && !killed) return null;
    const mb = c.facts.memoryLimitMb;
    const next = raisedMemory(mb);
    const command = `${c.cmd("apps", "set", c.facts.appSlug, "--memory", String(next))} && ${c.redeploy}`;
    return {
      reason: ct.oomKilled
        ? `The memory limit is ${mb} MB and the app ran out of memory and was stopped.`
        : `The memory limit is ${mb} MB and the app was killed (exit code 137), which almost always means it used more memory than that.`,
      nextAction: `Raise the limit to ${next} MB and deploy again: \`${command}\`. If it still runs out, the app needs more than that, or is using more than it should.`,
      command,
    };
  },
};

const matchNoBuildMethod: Matcher = {
  kind: "no_build_method",
  match: (c) =>
    c.buildStep === "detect"
      ? {
          reason: "The folder was not recognised as an app that can be built automatically, and it has no Dockerfile.",
          nextAction: `Add a Dockerfile to the folder you deploy (or set the app's root directory to the folder that holds the app), then run \`${c.redeploy}\`.`,
          command: null,
        }
      : null,
};

// Corepack (Node's own launcher for pnpm and yarn) fetches the newest version when package.json does not pin one, and an older
// Corepack may not be able to load it: found on a real repository (Node 22.17's Corepack and pnpm 12). Also its signature check failing.
const matchPackageManagerUnavailable: Matcher = {
  kind: "package_manager_unavailable",
  match: (c) => {
    if (!isBuildFailure(c)) return null;
    const m = firstMatch(c, /corepack\/v\d+\/(pnpm|yarn)\/|corepack.*(?:Cannot find matching keyid|signature)/i);
    if (!m) return null;
    const pm = m[1] ?? (/yarn/i.test(c.text) ? "yarn" : "pnpm");
    return {
      reason: `Corepack, which runs ${pm} for the build, could not start the ${pm} version it downloaded. That happens when package.json does not say which ${pm} to use: Corepack takes the newest, which an older Node image may not be able to run.`,
      nextAction: `Pin ${pm} in package.json: run \`corepack use ${pm}@<the major version you use locally>\` in your project (it writes the "packageManager" field), commit it, then run \`${c.redeploy}\`. A newer Node base image in the Dockerfile also works.`,
      command: null,
    };
  },
};

const matchLockfileMissing: Matcher = {
  kind: "lockfile_missing",
  match: (c) => {
    if (!isBuildFailure(c)) return null;
    const line =
      firstLine(c, /can only install with an existing package-lock\.json/) ??
      firstLine(c, /frozen-lockfile.*(?:absent|missing|not found)|ERR_PNPM_NO_LOCKFILE/i) ??
      firstLine(c, /yarn\.lock.*(?:not found|missing)|Couldn't find a lockfile|no lockfile/i);
    if (!line) return null;
    const pm = /pnpm/i.test(line) ? "pnpm" : /yarn/i.test(line) ? "yarn" : "npm";
    return {
      reason: "The install step needs a lockfile and the upload does not have one.",
      nextAction: `Run \`${pm} install\` in your project to create the lockfile, make sure it is not ignored, then run \`${c.redeploy}\`.`,
      command: `${pm} install && ${c.redeploy}`,
    };
  },
};

const matchLockfileOutOfStep: Matcher = {
  kind: "lockfile_out_of_step",
  match: (c) => {
    if (!isBuildFailure(c)) return null;
    const line = firstLine(c, /can only install packages when your package.json|package\.json and package-lock\.json.*(?:not|aren't|are not) in sync|lock file.*(?:not up to date|out of sync)|ERR_PNPM_OUTDATED_LOCKFILE|lockfile needs to be updated|frozen-lockfile.*(?:cannot|can't)|yarn\.lock needs to be updated/i);
    if (!line) return null;
    const pm = /pnpm/i.test(c.text) ? "pnpm" : /yarn/i.test(c.text) ? "yarn" : "npm";
    return {
      reason: "The lockfile does not match package.json, so the install was refused.",
      nextAction: `Run \`${pm} install\` in your project to bring the lockfile up to date, then run \`${c.redeploy}\`.`,
      command: `${pm} install && ${c.redeploy}`,
    };
  },
};

const matchInstallNetwork: Matcher = {
  kind: "install_network",
  match: (c) => {
    if (!isBuildFailure(c)) return null;
    const line = firstLine(c, /ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED.*registry|network (?:timeout|request .* failed)|getaddrinfo/i);
    if (!line) return null;
    return {
      reason: `Installing the app's dependencies failed because the server could not reach the package registry: ${quote(c, line)}`,
      nextAction: `Check the server's internet access and DNS, then run \`${c.redeploy}\` again. This is usually temporary.`,
      command: c.redeploy,
    };
  },
};

const matchInstallPackageMissing: Matcher = {
  kind: "install_package_missing",
  match: (c) => {
    if (!isBuildFailure(c)) return null;
    const m =
      firstMatch(c, /'?([@\w./-]+@[^\s']+)'? is not in this registry/) ??
      firstMatch(c, /404\s+Not Found - GET https?:\/\/\S+?\/([@\w.%-]+)/) ??
      firstMatch(c, /ERR_PNPM_FETCH_404.*\/([@\w.%-]+):/);
    const line = firstLine(c, /\bE404\b|ERR_PNPM_FETCH_404|is not in this registry|No matching version found/i);
    if (!line) return null;
    const pkg = m?.[1] ? decodeURIComponent(m[1]) : null;
    return {
      reason: pkg
        ? `Installing dependencies failed: the package ${pkg} was not found in the registry. The name or version may be wrong, or the package may be private.`
        : `Installing dependencies failed: a package was not found in the registry. The name or version may be wrong, or the package may be private. First error: ${quote(c, line)}`,
      nextAction: `Fix the package name or version in package.json (a private package needs registry access the server does not have), then run \`${c.redeploy}\`.`,
      command: null,
    };
  },
};

const matchBuildScriptMissing: Matcher = {
  kind: "build_script_missing",
  match: (c) => {
    if (!isBuildFailure(c)) return null;
    if (!firstLine(c, /Missing script: ["']?build["']?|ERR_PNPM_NO_SCRIPT.*build|Command "build" not found|error Command failed.*build.*not found/i)) return null;
    return {
      reason: 'The build ran "build" but package.json has no script with that name.',
      nextAction: `Add a "build" script to package.json (or set the app's build command to what builds your app), then run \`${c.redeploy}\`.`,
      command: null,
    };
  },
};

const matchStartCommandMissing: Matcher = {
  kind: "start_command_missing",
  match: (c) => {
    if (!firstLine(c, /no start command (?:was |could be )?(?:found|detected|specified)|could not determine (?:how to )?(?:run|start)|Missing script: ["']?start["']?/i)) return null;
    return {
      reason: "The build finished, but there is no command to start the app.",
      nextAction: `Add a "start" script to package.json (or set the app's start command), then run \`${c.redeploy}\`.`,
      command: null,
    };
  },
};

const compileLine = [/error TS\d+/, /^\s*Type error:/, /SyntaxError:/, /Module not found: /, /error\[E\d+\]/, /Build error occurred/, /Failed to compile/];
const matchCompileError: Matcher = {
  kind: "compile_error",
  match: (c) => {
    if (!isBuildFailure(c)) return null;
    // Prefer a concrete error over the "Failed to compile" banner.
    const line = compileLine.map((re) => firstLine(c, re)).find((l) => l != null) ?? null;
    if (!line) return null;
    return {
      reason: `The app's code did not build. The first error: ${quote(c, line)}`,
      nextAction: `Run the same build on your machine, fix that error, then run \`${c.redeploy}\`.`,
      command: null,
    };
  },
};

const dockerStep = /^(?:Step \d+\/\d+ ?: |\[[\w.-]+ \d+\/\d+\] |RUN |COPY |ADD )/;
const matchDockerfileStep: Matcher = {
  kind: "dockerfile_step_failed",
  match: (c) => {
    if (!isBuildFailure(c) || !dockerStep.test(c.buildStep)) return null;
    return {
      reason: `The Dockerfile failed at this instruction: ${quote(c, c.buildStep)}`,
      nextAction: `Read the output above that line (\`${logsCommand(c)}\`), run the same instruction on your machine to reproduce it, fix it, then run \`${c.redeploy}\`.`,
      command: logsCommand(c),
    };
  },
};

const matchPortInUse: Matcher = {
  kind: "port_in_use",
  match: (c) => {
    const line = firstLine(c, /EADDRINUSE|address already in use|Address already in use/);
    if (!line || c.facts.step === "build") return null;
    return {
      reason: `The app could not listen because the port it chose is already taken inside its container: ${quote(c, line)}`,
      nextAction: `Make sure the app starts only one server, and that it listens on the PORT environment variable. Then run \`${c.redeploy}\`.`,
      command: null,
    };
  },
};

const matchMissingEnv: Matcher = {
  kind: "missing_env_var",
  match: (c) => {
    if (!containerExited(c)) return null;
    const name =
      firstMatch(c, /[Ee]nvironment variables?(?: not found)?:?\s+[`'"]?([A-Z][A-Z0-9_]{2,})/)?.[1] ??
      firstMatch(c, /\b([A-Z][A-Z0-9_]{2,}) (?:is|are) (?:required|not set|not defined|missing|undefined)/)?.[1] ??
      (/environ/.test(c.text) ? firstMatch(c, /KeyError: ['"]([A-Z][A-Z0-9_]+)['"]/)?.[1] : undefined);
    if (!name) return null;
    return {
      reason: `The app stopped on start-up because the environment variable ${name} is not set.`,
      nextAction: `Set ${name} for this app, then run \`${c.redeploy}\`.`,
      command: null,
    };
  },
};

const matchMissingModule: Matcher = {
  kind: "missing_module",
  match: (c) => {
    if (!containerExited(c)) return null;
    const name =
      firstMatch(c, /Cannot find (?:module|package) '([^']+)'/)?.[1] ??
      firstMatch(c, /No module named '([^']+)'/)?.[1];
    if (!name) return null;
    const local = name.startsWith(".") || name.startsWith("/");
    return {
      reason: local
        ? `The app stopped on start-up because it could not find the file ${name}.`
        : `The app stopped on start-up because the module ${name} is not installed.`,
      nextAction: local
        ? `Check that ${name} exists in the folder you deploy and is not excluded by an ignore file or left out of the build, then run \`${c.redeploy}\`.`
        : `Add ${name} to the app's dependencies (not only its dev dependencies), then run \`${c.redeploy}\`.`,
      command: null,
    };
  },
};

const matchStartCommandNotFound: Matcher = {
  kind: "start_command_not_found",
  match: (c) => {
    if (!containerExited(c)) return null;
    const notFound = c.facts.container?.exitCode === 127 || firstLine(c, /executable file not found|: not found$|command not found/i) != null;
    if (!notFound) return null;
    return {
      reason: "The container could not run the app's start command: the program it names was not found inside the image.",
      nextAction: `Check the app's start command and that the program it runs is installed in the image, then run \`${c.redeploy}\`.`,
      command: null,
    };
  },
};

const matchExitedEarly: Matcher = {
  kind: "exited_early",
  match: (c) => {
    const ct = c.facts.container;
    if (!ct?.exited) return null;
    const code = ct.exitCode;
    if (code === 0) {
      return {
        reason: "The app exited with code 0 before it became healthy. A web app has to keep running; this one finished and stopped.",
        nextAction: `Make the start command run a server that keeps listening. The app's last output is in lastLines; the full log is \`${logsCommand(c)}\`.`,
        command: logsCommand(c),
      };
    }
    const err = lastLineMatching(c, /error|exception|fatal|panic|traceback|cannot|failed/i);
    const exit = code == null ? "The app exited" : `The app exited with code ${code}`;
    return {
      reason: err ? `${exit} before it became healthy. The last error line was: ${quote(c, err)}` : `${exit} before it became healthy, and its output has no error line that stands out.`,
      nextAction: `Read the last lines, fix what stopped the app (the full log is \`${logsCommand(c)}\`), then run \`${c.redeploy}\`.`,
      command: logsCommand(c),
    };
  },
};

const setPort = (c: Ctx, port: number) => `${c.cmd("apps", "set", c.facts.appSlug, "--port", String(port))} && ${c.redeploy}`;

const matchWrongPort: Matcher = {
  kind: "wrong_port",
  match: (c) => {
    const saw = c.facts.check?.saw;
    if (!containerRunning(c) || (saw !== "refused" && saw !== "timeout")) return null;
    const printed = printedAddress(c.lines);
    if (!printed || printed.port === c.facts.port) return null;
    const tried = c.facts.check!.port;
    const command = setPort(c, printed.port);
    const also = printed.loopback
      ? " It is also listening only on 127.0.0.1, which nothing outside the container can reach, so make it listen on 0.0.0.0 as well."
      : "";
    return {
      reason: `The app started, but nothing answered on port ${tried}. Its own output shows it listening on port ${printed.port}.${also}`,
      nextAction: `Set the right port and deploy again: \`${command}\`.${also ? " Then change the app to listen on 0.0.0.0." : ""}`,
      command,
    };
  },
};

const matchLocalhostOnly: Matcher = {
  kind: "localhost_only",
  match: (c) => {
    const saw = c.facts.check?.saw;
    if (!containerRunning(c) || (saw !== "refused" && saw !== "timeout")) return null;
    const printed = printedAddress(c.lines);
    if (!printed?.loopback) return null;
    return {
      reason: `The app is listening on 127.0.0.1 (localhost) inside its container, so the health check cannot reach it. Port ${printed.port} is the right port.`,
      nextAction: `Change the app to listen on 0.0.0.0 instead of 127.0.0.1 (for example, pass host 0.0.0.0 to listen), then run \`${c.redeploy}\`.`,
      command: null,
    };
  },
};

const matchHealthNotFound: Matcher = {
  kind: "health_path_not_found",
  match: (c) => {
    const saw = c.facts.check?.saw;
    if (typeof saw !== "object" || (saw.status !== 404 && saw.status !== 410)) return null;
    const path = c.facts.check!.path;
    return {
      reason: `The app is running, but the health check path ${path} answered ${saw.status} (not found). The path is probably wrong.`,
      nextAction: `Point the health check at a path that answers 200, for example \`${c.cmd("apps", "set", c.facts.appSlug, "--health-path", "/")} && ${c.redeploy}\` to use the home page, or use your own route such as /health.`,
      command: null,
    };
  },
};

const matchHealthStatus: Matcher = {
  kind: "health_status_error",
  match: (c) => {
    const saw = c.facts.check?.saw;
    if (typeof saw !== "object" || saw.status < 400) return null;
    const path = c.facts.check!.path;
    const server = saw.status >= 500;
    return {
      reason: server
        ? `The app is running, but the health check path ${path} answered ${saw.status}, which means the app itself is failing on that request.`
        : `The app is running, but the health check path ${path} answered ${saw.status}. ${saw.status === 401 || saw.status === 403 ? "That path asks for a sign-in." : "That is not a success status."}`,
      nextAction: server
        ? `Read the app's output around the failure (\`${logsCommand(c)}\`), fix the error, then run \`${c.redeploy}\`.`
        : `Point the health check at a public path that answers 200 with \`${c.cmd("apps", "set", c.facts.appSlug, "--health-path", "<path>")}\`, then run \`${c.redeploy}\`.`,
      command: server ? logsCommand(c) : null,
    };
  },
};

const matchHealthTimeout: Matcher = {
  kind: "health_timeout",
  match: (c) => {
    if (!containerRunning(c) || c.facts.check?.saw !== "timeout") return null;
    const waited = c.facts.check.waitedSeconds;
    return {
      reason: `The app was running, but the health check on port ${c.facts.check.port} got no answer${waited ? ` within ${waited} seconds` : ""}. It may still have been starting up, or the health path is slow.`,
      nextAction: `Check in the app's output whether it had finished starting (\`${logsCommand(c)}\`). Make start-up faster, or point the health check at a lighter route with \`${c.cmd("apps", "set", c.facts.appSlug, "--health-path", "<path>")}\`, then run \`${c.redeploy}\`.`,
      command: logsCommand(c),
    };
  },
};

const matchHealthRefused: Matcher = {
  kind: "health_refused",
  match: (c) => {
    if (!containerRunning(c) || c.facts.check?.saw !== "refused") return null;
    return {
      reason: `The app started, but nothing answered on port ${c.facts.check.port}, the port this app is set to use, and its output does not show which port it is listening on.`,
      nextAction: `Make the app listen on the PORT environment variable (it is set to ${c.facts.port}) and on 0.0.0.0, then run \`${c.redeploy}\`. The full log is \`${logsCommand(c)}\`.`,
      command: logsCommand(c),
    };
  },
};

/** Never matches; `diagnose` falls back to it so the table has no gap. */
const unrecognised: Matcher = {
  kind: "unrecognised",
  match: (c) => {
    const at = c.facts.buildStep ? `At the step "${quote(c, c.facts.buildStep)}"` : `At the step "${c.facts.step}"`;
    return {
      reason: `The deployment failed. ${at}, the cause was not recognised. The last lines of its output are included.`,
      nextAction: `Read the last lines, and the full log with \`${logsCommand(c)}\`. Fix what they show, then run \`${c.redeploy}\`.`,
      command: logsCommand(c),
    };
  },
};

/** In precedence order: specific beats generic, and a visible cause beats an inferred one. */
export const matchers: readonly Matcher[] = [
  matchDiskFull,
  matchBuildTimeout,
  matchCancelled,
  matchServerRestarted,
  matchSourceUnavailable,
  matchSourceTooLarge,
  matchAddressUnavailable,
  matchAddressConflict,
  matchCertificateNotIssued,
  matchRouteNotServing,
  matchProxyUnavailable,
  matchImageMissing,
  matchBuildOutOfMemory,
  matchOutOfMemory,
  matchNoBuildMethod,
  matchPackageManagerUnavailable,
  matchLockfileMissing,
  matchLockfileOutOfStep,
  matchInstallNetwork,
  matchInstallPackageMissing,
  matchBuildScriptMissing,
  matchStartCommandMissing,
  matchCompileError,
  matchDockerfileStep,
  matchPortInUse,
  matchMissingEnv,
  matchMissingModule,
  matchStartCommandNotFound,
  matchExitedEarly,
  matchWrongPort,
  matchLocalhostOnly,
  matchHealthNotFound,
  matchHealthStatus,
  matchHealthTimeout,
  matchHealthRefused,
];

/** A sentence that ends in a full stop, whatever a quoted log line ended with ("...config file" or "...:" or "...!"). */
export const endSentence = (s: string): string => {
  const t = s.trimEnd();
  return /[.!?]$/.test(t) ? t : `${t.replace(/[:;,\s]+$/, "")}.`;
};

function productionNote(facts: DiagnoseFacts): { sentence: string; serving: string | null } {
  if (facts.liveDeploymentId && facts.liveDeploymentId !== facts.deploymentId) {
    return { sentence: `Production is unaffected: ${facts.liveDeploymentId} is still serving traffic.`, serving: facts.liveDeploymentId };
  }
  if (facts.liveDeploymentId === null) return { sentence: "No earlier version was live, so nothing was replaced and nothing is serving traffic.", serving: null };
  return { sentence: "", serving: null };
}

/**
 * What stands in `nextAction` where the fix command would be. A client shows `command` on its own (a line to copy), so the sentence must
 * not say it a second time. Only the exact command in backticks is replaced: another command in the sentence (one with the same words in it) stays.
 */
export const THE_COMMAND_BELOW = "the command below";
const withoutCommand = (nextAction: string, command: string | null | undefined): string =>
  command ? nextAction.replaceAll(`\`${command}\``, THE_COMMAND_BELOW) : nextAction;

/**
 * Docker repeats the failed instruction in its own lines (the classic builder's "The command '...' returned a non-zero
 * code", BuildKit's `process "..." did not complete successfully`, and the Dockerfile lines both print). That text is the
 * user's script, not its output: `echo "Lockfile not found."` inside a RUN must not read as a missing lockfile. The
 * instruction is replaced by "<command>" so no rule matches it; the exit code stays.
 */
export function withoutEchoedCommand(line: string): string {
  return line
    .replace(/(The command )'.*'( returned a non-zero code)/, "$1'<command>'$2")
    .replace(/(process )".*"( did not complete successfully)/, '$1"<command>"$2')
    .replace(/^(\s*(?:#\d+\s+)?(?:>\s*)?(?:\[[^\]]*\]\s+)?(?:Step \d+\/\d+ : )?(?:\d+\s*\|\s*(?:>>>\s*)?)?)(RUN|CMD|ENTRYPOINT)\b.*$/i, "$1$2 <command>");
}

export function diagnose(facts: DiagnoseFacts): Diagnosis {
  const cmd = (...parts: string[]) => [brand.cliCommand, ...parts].join(" ");
  const secrets = facts.secrets ?? [];
  const safe = (s: string) => redact(s, secrets);
  const lastLines = facts.lastLines.slice(-MAX_LINES).map((l) => withoutEchoedCommand(safe(l)));
  const ctx: Ctx = {
    facts,
    lines: lastLines,
    text: lastLines.join("\n"),
    buildStep: safe(facts.buildStep ?? ""),
    cmd,
    redeploy: redeployCommand,
  };
  let kind: DiagnosisKind = "unrecognised";
  let found: Finding | null = null;
  let matcher: Matcher = unrecognised;
  for (const m of matchers) {
    found = m.match(ctx);
    if (found) {
      kind = m.kind;
      matcher = m;
      break;
    }
  }
  found ??= unrecognised.match(ctx)!;
  const prod = productionNote(facts);
  const sentence = (f: Finding) => [f.reason, prod.sentence].filter(Boolean).map(endSentence).join(" ");
  // The same matcher again, told not to quote the log: the form for a caller who may not read it. The simpler of the two ways to
  // keep both (the other is to store the facts and render per request): the matcher is pure, so this is exact.
  const without = matcher.match({ ...ctx, hideLog: true }) ?? found;
  return {
    step: facts.step,
    reason: sentence(found),
    reasonWithoutLog: sentence(without),
    lastLines,
    nextAction: withoutCommand(found.nextAction, found.command),
    kind,
    command: found.command ?? null,
    servingDeploymentId: prod.serving as Diagnosis["servingDeploymentId"], // an id the deploy job read from the database
  };
}
