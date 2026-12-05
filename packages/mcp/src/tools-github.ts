import { environmentKinds } from "@onenomad/schema/entities/environment";
import { z } from "zod";
import { project, limit, cursor, tool, written, read, dry, plural, more, dropUndefined, type ToolDef } from "./kit.ts";

// GitHub: what the server's GitHub App can see, and creating an app (or a project and its first app) from a repository. The browser steps that
// connect or disconnect GitHub are the owner's, in the dashboard.
const repository = z.string().min(1).max(200).describe("The repository as `owner/name`, from list_github_repositories.");
const installation = z.number().int().positive().optional().describe("The installation that reaches it (`installationId` from list_github_repositories). Left out, it is looked up, which is slower.");
const importFields = {
  repository,
  name: z.string().min(1).max(100).optional().describe("The app's name. Default: the repository's name."),
  branch: z.string().min(1).optional().describe("The production branch. Default: the repository's default branch."),
  root_directory: z.string().optional().describe("The folder of the repository to build, relative to its root. Default `.`; inspect_github_repository lists the candidates in a monorepo."),
  install_command: z.string().min(1).optional(), build_command: z.string().min(1).optional(), start_command: z.string().min(1).optional(),
  port: z.number().int().min(1).max(65535).optional(), health_check_path: z.string().optional().describe("Path that answers 200 when the app is healthy, starting with /."),
  env: z.array(z.object({
    key: z.string().min(1), value: z.string(), secret: z.boolean().optional().describe("Encrypted at rest and hidden from the build log. Default false."),
    target: z.array(z.enum(environmentKinds)).min(1).optional().describe("`production`, `preview` or both (the default)."),
  })).optional().describe("Variables to set before the first deploy is queued, so the first build sees them. Values are never repeated in the answer's text."),
};
const importBody = (a: { repository: string; name?: string; branch?: string; root_directory?: string; install_command?: string; build_command?: string; start_command?: string; port?: number; health_check_path?: string; env?: { key: string; value: string; secret?: boolean; target?: ("production" | "preview")[] }[] }) =>
  dropUndefined({
    repository: a.repository, name: a.name, branch: a.branch, rootDirectory: a.root_directory, port: a.port, healthCheckPath: a.health_check_path,
    buildSettings: a.install_command || a.build_command || a.start_command ? dropUndefined({ installCommand: a.install_command, buildCommand: a.build_command, startCommand: a.start_command }) : undefined,
    env: a.env?.map((v) => dropUndefined({ key: v.key, value: v.value, secret: v.secret, target: v.target })),
  });

export const githubTools: ToolDef[] = [
  tool({
    name: "github_status", title: "Check the GitHub connection", ops: ["githubStatus"], input: z.object({}),
    description: "Whether this server's GitHub App is connected, whether its address needs https first, and the accounts it is installed on (each with `installationId` and its settings page). Never a key or secret. Connecting GitHub is a browser step for the owner (the dashboard's `/github/connect`).",
    run: async (_a, { client, signal }) => {
      const s = await client.githubStatus({ signal });
      return read(s, s.connected ? `GitHub is connected as ${s.connection?.name}, installed on ${s.installations.map((i) => i.account.login).join(", ") || "no account yet"}.` : `GitHub is not connected${s.needsHttps ? ": the server's address needs https first" : ""}. The owner connects it in the dashboard.`);
    },
  }),
  tool({
    name: "start_github_install", title: "Install the GitHub app on another account or organisation", ops: ["githubInstallStart"],
    input: z.object({ next: z.string().optional().describe("A path on the server to return to after GitHub's install screen, for example `/new`. Default `/`.") }),
    description: "Issue a single-use install state (valid half an hour, bound to the caller) and return GitHub's install page for the connected app as `installUrl`. Give the address to the person: they open it in a browser signed in to this server as the same person, pick the account or organisation and install; only an install finished that way is recorded (then list_github_repositories shows its repositories). An organisation can install the app only when it is public on GitHub: `note` says how to make it public. Needs the owner or a project admin and the `deploy` scope. Use `dry_run: true` to check without issuing a state.",
    run: async (a, { client, signal }) => written(await client.githubInstallStart({ body: dropUndefined({ next: a.next }), dryRun: dry(a), signal }), (r) => `Open ${r.installUrl} in a browser signed in to this server, before ${r.expiresAt}. ${r.note}`),
  }),
  tool({
    name: "list_github_repositories", title: "List GitHub repositories", ops: ["githubRepositories"],
    input: z.object({ q: z.string().min(1).max(100).optional().describe("Keep the repositories whose name contains this text."), installation, limit, cursor }),
    description: "The repositories the connection can see across every installation, newest push first. Needs the owner or a project admin. Returns `{ items, nextCursor }`; each item has `fullName`, `defaultBranch`, `installationId` and `private`.",
    run: async (a, { client, signal }) => {
      const l = await client.githubRepositories({ query: dropUndefined({ q: a.q, installation: a.installation, limit: a.limit, cursor: a.cursor }) as never, signal });
      return read(l, `${plural(l.items.length, "repository")}.${l.items.map((r) => `\n${r.fullName}${r.private ? " (private)" : ""}, default branch ${r.defaultBranch}, installation ${r.installationId}`).join("")}${more(l)}`);
    },
  }),
  tool({
    name: "list_github_branches", title: "List a repository's branches", ops: ["githubBranches"], input: z.object({ repository, installation, limit, cursor }),
    description: "The branches of a repository the connection can see: the default branch first, then the others by name. Needs the owner or a project admin. Returns `{ items, nextCursor }`.",
    run: async (a, { client, signal }) => {
      const l = await client.githubBranches({ query: dropUndefined({ repository: a.repository, installation: a.installation, limit: a.limit, cursor: a.cursor }) as never, signal });
      return read(l, `${plural(l.items.length, "branch")}: ${l.items.map((b) => b.name + (b.default ? " (default)" : "")).join(", ")}.${more(l)}`);
    },
  }),
  tool({
    name: "inspect_github_repository", title: "Inspect a repository", ops: ["githubInspect"],
    input: z.object({ repository, installation, ref: z.string().min(1).optional().describe("A branch or commit. Default: the default branch."), root_directory: z.string().optional().describe("The folder to look at. Default: the top.") }),
    description: "Read a repository without cloning it and say what it is: the framework, the folders worth offering as root directory in a monorepo, whether a Dockerfile will be used, the package manager, and the install, build and start commands and port worth setting (null where the build's own default is right). Use it before import_github_app or import_github_project. Needs the owner or a project admin.",
    run: async (a, { client, signal }) => {
      const i = await client.githubInspect({ query: dropUndefined({ repository: a.repository, installation: a.installation, ref: a.ref, rootDirectory: a.root_directory }) as never, signal });
      return read(i, `${i.repository} at ${i.ref}, folder ${i.rootDirectory}: ${i.frameworkName}${i.hasDockerfile ? ", builds from its Dockerfile" : ""}${i.packageManager ? `, ${i.packageManager}` : ""}. Install ${i.installCommand ?? "default"}, build ${i.buildCommand ?? "default"}, start ${i.startCommand ?? "default"}, port ${i.port ?? "default"}.${i.rootDirectories.length ? ` Folders that look like apps: ${i.rootDirectories.map((r) => r.path).join(", ")}.` : ""}${i.notes.map((n) => ` ${n}`).join("")}`);
    },
  }),
  tool({
    name: "import_github_app", title: "Create an app from a GitHub repository", ops: ["appsImport"],
    input: z.object({ project, ...importFields }),
    description: "Create an app in a project from a repository the GitHub App can see, with its build settings and variables, and deploy its production branch's latest commit. The variables are set before the first deploy is queued, so the first build uses them. Returns at once with the deployment `queued`: poll get_deployment, then get_build_logs if it fails. Run inspect_github_repository first to choose the settings. Needs the `deploy` scope and a developer on the project. Use `dry_run: true` to see everything it would create.",
    run: async (a, { client, signal }) => written(await client.appsImport({ params: { project: a.project }, body: importBody(a), dryRun: dry(a), signal }), (r) => `Created ${r.app.slug}; deployment ${r.deployment.id} is ${r.deployment.status}. Poll get_deployment.`),
  }),
  tool({
    name: "import_github_project", title: "Create a project and an app from a GitHub repository", ops: ["projectsImport"],
    input: z.object({ project_name: z.string().min(1).max(100).optional().describe("The new project's name. Default: the repository's name."), ...importFields }),
    description: "Import a GitHub repository as a new project in one call: create the project, create the app in it from the repository, set its variables and only then queue the first deploy of the production branch. For an existing project use import_github_app. Returns at once with the deployment `queued`: poll get_deployment. Needs the `deploy` scope, and a token limited to certain projects cannot create a project. Use `dry_run: true` to see everything it would create.",
    run: async (a, { client, signal }) => written(await client.projectsImport({ body: { ...importBody(a), ...dropUndefined({ projectName: a.project_name }) }, dryRun: dry(a), signal }), (r) => `Created project ${r.project.slug} with app ${r.app.slug}; deployment ${r.deployment.id} is ${r.deployment.status}. Poll get_deployment.`),
  }),
];
