import type { GithubFramework, githubPackageManagers } from "@onenomad/schema/entities/git-connection";

// Pure helpers for the New Project flow (screens/NewProject.tsx and screens/ImportProject.tsx).

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How long ago a repository was pushed to, as the repository list shows it: "Just now", "12m ago", "3h ago", "3d ago", "5mo ago", "2y ago". */
export function timeSince(iso: string | null, now = Date.now()): string {
  if (!iso) return "Never pushed";
  const gap = now - Date.parse(iso);
  if (gap < MINUTE) return "Just now";
  if (gap < HOUR) return `${Math.floor(gap / MINUTE)}m ago`;
  if (gap < DAY) return `${Math.floor(gap / HOUR)}h ago`;
  if (gap < 30 * DAY) return `${Math.floor(gap / DAY)}d ago`;
  if (gap < 365 * DAY) return `${Math.floor(gap / (30 * DAY))}mo ago`;
  return `${Math.floor(gap / (365 * DAY))}y ago`;
}

export const frameworkNames: Record<GithubFramework, string> = {
  nextjs: "Next.js", vite: "Vite", react: "React", remix: "Remix", astro: "Astro", sveltekit: "SvelteKit", nuxt: "Nuxt", node: "Node.js",
  static: "Static site", python: "Python", go: "Go", ruby: "Ruby", php: "PHP", docker: "Dockerfile", other: "Other",
};
export const frameworkOptions = (Object.keys(frameworkNames) as GithubFramework[]).map((value) => ({ value, label: frameworkNames[value] }));

/** The name of a framework this version knows, else the name the API sent (a kind added later is shown as it is). */
export const frameworkLabel = (framework: string, apiName?: string): string => frameworkNames[framework as GithubFramework] ?? apiName ?? framework;

const iconOf: Record<string, string> = { docker: "box", static: "globe", python: "terminal", go: "terminal", ruby: "terminal", php: "terminal", node: "terminal", other: "circle-dashed" };
/** One of the dashboard's icons for a framework (brand logos are not part of the icon set). */
export const frameworkIcon = (framework: string): string => iconOf[framework] ?? "layout-grid";

const nodeFrameworks = new Set<string>(["nextjs", "vite", "react", "remix", "astro", "sveltekit", "nuxt", "node"]);
const serverStart = new Set<string>(["nextjs", "remix", "node"]);

export type CommandKind = "install" | "build" | "start";

/**
 * What to suggest in a command's box for a framework the person chose, when it is not the one the repository was detected as
 * (for that one, the inspection's own suggestion is used). Null: nothing to suggest, the automatic build decides.
 */
export function commandHint(framework: string, packageManager: (typeof githubPackageManagers)[number] | null, kind: CommandKind): string | null {
  if (!nodeFrameworks.has(framework)) return null;
  const pm = packageManager ?? "npm";
  if (kind === "install") return `${pm} install`;
  if (kind === "build") return framework === "node" ? null : `${pm} run build`;
  return serverStart.has(framework) ? `${pm} run start` : null;
}

export interface EnvRow { id: number; key: string; value: string; secret: boolean }

/** The rows with a name, as the import call takes them: for production and preview. */
export function importEnv(rows: EnvRow[]) {
  return rows.filter((r) => r.key.trim()).map((r) => ({ key: r.key.trim(), value: r.value, secret: r.secret, target: ["production" as const, "preview" as const] }));
}

/** The repository's name without its owner, for the project's default name. */
export const repositoryName = (fullName: string): string => fullName.split("/")[1] ?? fullName;

/** `text` cut into pieces, the ones matching `q` (any case) flagged, for highlighting a search in a result. */
export function highlightParts(text: string, q: string): { text: string; hit: boolean }[] {
  const needle = q.trim().toLowerCase();
  const at = needle ? text.toLowerCase().indexOf(needle) : -1;
  if (at < 0) return [{ text, hit: false }];
  return [{ text: text.slice(0, at), hit: false }, { text: text.slice(at, at + needle.length), hit: true }, { text: text.slice(at + needle.length), hit: false }].filter((p) => p.text);
}

/** The option the arrow key moves to in a list of `count` (-1: none yet); it wraps at both ends. */
export function moveIndex(index: number, count: number, key: "ArrowDown" | "ArrowUp"): number {
  if (count === 0) return -1;
  if (key === "ArrowDown") return index + 1 >= count ? 0 : index + 1;
  return index <= 0 ? count - 1 : index - 1;
}
