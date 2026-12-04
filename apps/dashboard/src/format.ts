// Words and numbers for what the API returns. Every enumerated value is open (packages/schema/README.md, "Unknown values"):
// a value this version does not know is shown as it is, never dropped.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "Just now", "12m ago", "3h ago", then a date: "Dec 1", or "Dec 1, 2025" in another year. */
export function ago(iso: string, now = Date.now()): string {
  const then = Date.parse(iso);
  const gap = now - then;
  if (gap < MINUTE) return "Just now";
  if (gap < HOUR) return `${Math.floor(gap / MINUTE)}m ago`;
  if (gap < DAY) return `${Math.floor(gap / HOUR)}h ago`;
  const d = new Date(then);
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
}

/** "Under 1s", "41s", "1m 17s", "1h 2m". Null without a start. A missing end means "so far". */
export function duration(startIso: string | null, endIso: string | null, now = Date.now()): string | null {
  if (!startIso) return null;
  const ms = (endIso ? Date.parse(endIso) : now) - Date.parse(startIso);
  if (ms < 1000) return "Under 1s";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** 14:03:27.104, local time, for log lines. */
export function clock(iso: string): string {
  const d = new Date(iso);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

const words = (s: string) => s.replace(/[_:]+/g, " ").replace(/^./, (c) => c.toUpperCase());
const titleWords = (s: string) => s.split(/[_\s]+/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");

export const inProgress = new Set(["queued", "building", "starting", "checking"]);

/** Which dot a status gets: the prototype styles live, failed, building, queued and superseded; anything else is grey. */
export function statusTone(status: string): string {
  if (status === "building" || status === "starting" || status === "checking") return "building";
  return status;
}

export function statusLabel(status: string): string {
  return { checking: "Checking health", starting: "Starting" }[status] ?? words(status);
}

export function stepLabel(name: string): string {
  return titleWords(name);
}

/** The headline of a failure, from its kind; an unknown kind falls back to the step that failed. */
export function failureTitle(kind: string, step: string): string {
  const titles: Record<string, string> = {
    cancelled: "Cancelled",
    server_restarted: "The server restarted during the deploy",
    address_unavailable: "No address for the app yet",
    proxy_unavailable: "The proxy did not answer",
    address_conflict: "Another app holds this address",
    route_not_serving: "Traffic did not reach the new version",
    certificate_not_issued: "No HTTPS certificate yet",
    image_missing: "The built image is gone",
    out_of_memory: "The app ran out of memory",
    build_out_of_memory: "The build ran out of memory",
    build_timeout: "The build took too long",
    no_build_method: "No way to build this folder",
    lockfile_missing: "No lockfile",
    lockfile_out_of_step: "The lockfile is out of step with package.json",
    install_network: "Installing packages could not reach the network",
    install_package_missing: "A package could not be found",
    build_script_missing: "No build script",
    start_command_missing: "No start command",
    compile_error: "The code did not compile",
    dockerfile_step_failed: "A Dockerfile step failed",
    port_in_use: "The port is already in use",
    missing_env_var: "An environment variable is missing",
    missing_module: "A module is missing",
    start_command_not_found: "The start command was not found",
    exited_early: "The app exited right after starting",
    wrong_port: "The app listens on another port",
    localhost_only: "The app only listens on localhost",
    health_path_not_found: "The health check path answered 404",
    health_status_error: "The health check got an error",
    health_timeout: "The health check timed out",
    health_refused: "Health check failed",
  };
  const byStep: Record<string, string> = {
    build: "Build failed", start_container: "The container did not start", health_check: "Health check failed", switch_traffic: "Switching traffic failed",
  };
  return titles[kind] ?? byStep[step] ?? `Failed at ${stepLabel(step)}`;
}

export const scopeLabels: Record<string, string> = {
  deploy: "Deploy",
  "logs:read": "Read logs",
  rollback: "Roll back",
  delete: "Delete apps and data",
  domains: "Change domains",
  "secrets:read": "Read secret values",
  "tokens:manage": "Manage tokens",
  "audit:read": "Read the audit log",
};
export const scopeLabel = (scope: string) => scopeLabels[scope] ?? scope;

/** A stable hue for a person's avatar, from their id. */
export function hue(id: string): number {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}

/** A sign-in `next` value that stays on this server: a path starting with one slash, else null. */
export function safeNext(value: string | null, origin: string): string | null {
  if (!value || !/^\/(?![/\\])/.test(value) || /[\u0000-\u001f\u007f\\]/.test(value)) return null; // eslint-disable-line no-control-regex
  try {
    const url = new URL(value, origin);
    return url.origin === origin ? url.pathname + url.search + url.hash : null;
  } catch {
    return null;
  }
}
