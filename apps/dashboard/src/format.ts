import { isValidTimeZone, nextRun, parseSchedule, ScheduleError } from "@onenomad/schema/entities/cron-schedule";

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

/** `ago` inside a sentence ("Verified 6m ago", "Verified Dec 2"): only "Just now" changes case, so a month keeps its capital. */
export function agoInline(iso: string, now = Date.now()): string {
  const s = ago(iso, now);
  return s === "Just now" ? "just now" : s;
}

/** A length of time in milliseconds: "Under 1s", "41s", "1m 17s", "1h 2m". */
export function span(ms: number): string {
  if (ms < 1000) return "Under 1s";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** `span` between two moments. Null without a start. A missing end means "so far". */
export function duration(startIso: string | null, endIso: string | null, now = Date.now()): string | null {
  return startIso ? span((endIso ? Date.parse(endIso) : now) - Date.parse(startIso)) : null;
}

/** 2026-12-05 14:03:27.104, local time, for log lines. */
export function logTime(iso: string): string {
  const d = new Date(iso);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

const words = (s: string) => s.replace(/[_:]+/g, " ").replace(/^./, (c) => c.toUpperCase());
const titleWords = (s: string) => s.split(/[_\s]+/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");

// The audit log's action ids in plain words (the server's `auditActions`); an id this version does not know is shown as it is.
const auditPhrases: Record<string, string> = {
  "auth.setup": "Set up the server", "auth.sign_in": "Signed in", "auth.sign_in_failed": "Failed sign-in", "auth.sign_out": "Signed out",
  "cli_login.approve": "Approved a command-line sign-in", "setup_link.create": "Made a setup link",
  "token.create": "Created a token", "token.revoke": "Revoked a token",
  "project.create": "Created a project", "project.update": "Changed a project", "project.delete": "Deleted a project",
  "app.create": "Created an app", "app.update": "Changed an app's settings", "app.delete": "Deleted an app",
  "upload.create": "Uploaded source",
  "deployment.create": "Started a deployment", "deployment.cancel": "Cancelled a deployment", "deployment.rollback": "Rolled back",
  "env.set": "Set a variable", "env.delete": "Removed a variable",
  "env.shared_set": "Set a shared variable", "env.shared_delete": "Removed a shared variable",
  "github.connect_start": "Started connecting GitHub", "github.connect": "Connected GitHub", "github.install_start": "Started installing the GitHub app", "github.install": "Installed the GitHub app",
  "github.uninstall": "Uninstalled the GitHub app", "github.disconnect": "Disconnected GitHub",
  "domain.add": "Added a domain", "domain.verify": "Verified a domain", "domain.update": "Changed a domain", "domain.remove": "Removed a domain", "domain.dns_record": "Set a domain's DNS record",
  "environment.remove": "Removed a preview",
  "dns.connect": "Connected a DNS provider", "dns.update": "Changed a DNS connection", "dns.disconnect": "Disconnected a DNS provider", "dns.test": "Tested a DNS connection",
  "dns.record_add": "Added a DNS record", "dns.record_update": "Changed a DNS record", "dns.record_remove": "Deleted a DNS record", "dns.zone_import": "Imported a zone file",
  "dns.zone_create": "Made a DNS zone", "dns.zone_copy": "Copied a DNS zone", "dns.nameservers_set": "Switched a domain's nameservers",
  "cron.create": "Added a cron job", "cron.update": "Changed a cron job", "cron.delete": "Deleted a cron job", "cron.run": "Ran a cron job now",
  "cron.secret_reveal": "Showed the cron secret", "cron.secret_rotate": "Made a new cron secret",
  "service.create": "Created a database", "service.update": "Changed a database's memory", "service.delete": "Deleted a database",
  "service.attach": "Attached a database to an app", "service.detach": "Detached a database from an app", "service.restart": "Restarted a database",
  "service.public_access": "Changed a database's public access", "service.restore": "Restored a database from a backup",
  "server.restore": "Restored the whole server from a backup", "key.export": "Exported the server's encryption key", "server.update_check": "Checked for a server update", "server.update_settings": "Changed the update settings", "server.update_start": "Started a server update",
  "backup.run": "Started a backup", "backup.delete": "Deleted a backup", "backup.settings": "Changed the backup settings",
  "bucket.create": "Created a bucket", "bucket.update": "Changed a bucket", "bucket.delete": "Deleted a bucket",
  "bucket.attach": "Attached a bucket to an app", "bucket.detach": "Detached a bucket from an app",
  "bucket.object_upload": "Uploaded a file to a bucket", "bucket.object_delete": "Deleted a file from a bucket",
  "invite.create": "Invited someone", "invite.revoke": "Revoked an invite", "invite.accept": "Accepted an invite", "member.set": "Changed a member's role", "member.remove": "Removed a member",
  "user.remove": "Removed a user", "account.password_change": "Changed their password", "account.sessions_revoke": "Signed out their other sessions",
  "account.two_factor_start": "Started setting up two-factor sign-in", "account.two_factor_enable": "Turned on two-factor sign-in", "account.two_factor_disable": "Turned off two-factor sign-in", "account.recovery_codes_regenerate": "Made new recovery codes", "auth.recovery_code_used": "Signed in with a recovery code", "user.two_factor_reset": "Reset a user's two-factor sign-in",
};
export const auditPhrase = (action: string): string => auditPhrases[action] ?? action;

/** The action groups to filter by: a prefix ending in a dot, as the API's `action` filter takes it. */
export const auditGroups: { label: string; prefix: string }[] = [
  { label: "Deployments", prefix: "deployment." }, { label: "Apps", prefix: "app." }, { label: "Projects", prefix: "project." },
  { label: "Variables", prefix: "env." }, { label: "Domains", prefix: "domain." }, { label: "DNS", prefix: "dns." }, { label: "Previews", prefix: "environment." }, { label: "Cron", prefix: "cron." },
  { label: "Databases", prefix: "service." }, { label: "Storage", prefix: "bucket." }, { label: "Backups", prefix: "backup." },
  { label: "Tokens", prefix: "token." }, { label: "GitHub", prefix: "github." }, { label: "Sign-in", prefix: "auth." },
  { label: "Invites", prefix: "invite." }, { label: "Members", prefix: "member." },
];

export const inProgress = new Set(["queued", "building", "starting", "checking"]);

/** What an app's production is doing: `down` while its live version fails its health check, else its deployment's status. A deployment stays `live` through an outage. */
export const liveStatus = (app: { downSince: string | null }, status: string | null | undefined): string | null => (app.downSince ? "down" : status ?? null);

/** Which dot a status gets: the prototype styles live, failed, building, queued and superseded; anything else is grey. */
export function statusTone(status: string): string {
  if (status === "down") return "failed";
  if (status === "building" || status === "starting" || status === "checking" || status === "running") return "building";
  // A cron run's outcomes borrow the deployment dots; `skipped` and `missed` stay grey.
  if (status === "succeeded" || status === "up") return "live";
  if (status === "timed_out") return "failed";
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
    package_manager_unavailable: "The package manager could not start",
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
  "members:manage": "Manage people",
  "flags:read": "Read flags",
  "flags:write": "Change flags",
};
export const scopeLabel = (scope: string) => scopeLabels[scope] ?? scope;

/** What each project role may do (the SOW's role table, in a line). */
export const roleHelp: Record<string, string> = {
  admin: "Everything in the project, including its people, domains and databases.",
  developer: "Deploy, roll back, change variables and cron jobs. Not people, domains or deleting.",
  viewer: "See apps, deployments, logs and domains. Nothing can be changed.",
};
export const roleLabel = (role: string): string => (role in roleHelp ? role.charAt(0).toUpperCase() + role.slice(1) : role);

/** The roles a person may give someone: the owner any, an admin developer and viewer only. */
export const assignableRoles = (isOwner: boolean): string[] => (isOwner ? ["admin", "developer", "viewer"] : ["developer", "viewer"]);

/** Whether `me` may change or remove `member` on a project: the owner anyone, an admin only a developer or viewer, nobody else. */
export function canManageMember(me: { isOwner: boolean; role: string | null }, member: { role: string }): boolean {
  return me.isOwner || (me.role === "admin" && member.role !== "admin");
}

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

/** The next `count` times a cron schedule runs after `from`, or what is wrong with it in words. The same maths the server uses. */
export function cronPreview(schedule: string, timeZone: string, from: Date, count = 5): { runs: Date[] } | { error: string } {
  if (!schedule.trim()) return { error: "" };
  if (!isValidTimeZone(timeZone)) return { error: `"${timeZone}" is not a time zone. Use a name such as Europe/London, or UTC.` };
  try {
    const parsed = parseSchedule(schedule.trim());
    const runs: Date[] = [];
    for (let at: Date | null = from; runs.length < count && (at = nextRun(parsed, timeZone, at)); ) runs.push(at);
    return runs.length ? { runs } : { error: "That schedule never runs: no day in the next eight years matches it." };
  } catch (e) {
    if (e instanceof ScheduleError) return { error: e.message };
    throw e;
  }
}

/** "Thu 4 Dec, 05:00" on the clock of `timeZone` (24 hours), so a schedule in London reads as London's clock whoever looks. */
export function inZone(at: Date | string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(at)).replace(",", "");
}
