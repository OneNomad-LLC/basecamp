import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { idSchema, timestamp } from "./common.ts";
import { postgresExtensions } from "./service.ts";

/** What GitHub allows in an account name: letters, digits and single dashes. Names an organisation to register the app under. */
export const githubAccountLogin = z.string().min(1).max(39).regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/, "A GitHub account name uses letters, digits and dashes.");

export const gitInstallationSchema = z.object({
  id: idSchema(idPrefixes.gitInstallation),
  installationId: z.number().int().describe("GitHub's id of the installation."),
  account: z.object({
    login: z.string(),
    type: z.string().describe("`User` or `Organization`."),
    avatarUrl: z.string().describe("The account's picture on GitHub."),
  }).describe("Where the app is installed."),
  settingsUrl: z.string().describe("The installation's page on GitHub: add or remove repositories, or uninstall."),
  repositorySelection: z.enum(["all", "selected"]).describe("`all`: every repository of the account, including later ones. `selected`: the ones chosen on GitHub."),
  createdAt: timestamp,
}).meta({ id: "GitInstallation" });
export type GitInstallation = z.infer<typeof gitInstallationSchema>;

/** The connection as the API shows it: never a key, secret or webhook secret. */
export const gitConnectionStatusSchema = z.object({
  connected: z.boolean(),
  needsHttps: z.boolean().describe("True when this server's public address is not https, which GitHub needs: connecting is refused until it is."),
  connection: z.object({
    id: idSchema(idPrefixes.gitConnection),
    appId: z.string().describe("GitHub's id of the app."),
    slug: z.string(),
    name: z.string(),
    htmlUrl: z.string().describe("The app's page on GitHub."),
    settingsUrl: z.string().describe("Where the app is changed or deleted on GitHub."),
    installUrl: z.string().describe("Where the app is installed on an account or more repositories."),
    webhookUrl: z.string().describe("Where GitHub sends events."),
    createdAt: timestamp,
  }).nullable().describe("Null when GitHub is not connected."),
  installations: z.array(gitInstallationSchema),
}).meta({ id: "GitConnectionStatus" });
export type GitConnectionStatus = z.infer<typeof gitConnectionStatusSchema>;

/** A path on this server to come back to (`/new`, `/projects/x?tab=y`): starts with one `/`, no scheme, host, backslash or control character, so it can only lead to this server. */
export const isLocalPath = (p: string): boolean => /^\/(?![/\\])/.test(p) && !/[\u0000-\u001f\u007f\\]/.test(p); // eslint-disable-line no-control-regex
export const nextPathSchema = z.string().max(300).refine(isLocalPath, "Use a path on this server that starts with one /, for example /new.");

export const githubManifestStartInputSchema = z.object({
  organisation: githubAccountLogin.optional().describe("A GitHub organisation to register the app under. Leave out for the owner's personal account."),
  next: nextPathSchema.optional().describe("Where the browser goes after GitHub's install screen: a path on this server, for example `/new`. Defaults to `/`."),
}).meta({ id: "GithubManifestStartInput" });

export const githubManifestStartSchema = z.object({
  postUrl: z.string().describe("The GitHub address the browser POSTs the form to, `state` included."),
  formField: z.literal("manifest").describe("The form field that carries the manifest."),
  manifest: z.record(z.string(), z.json()).meta({ type: "object", additionalProperties: true }).describe("The GitHub App manifest, to send as the value of `formField`: JSON text."),
  state: z.string().describe("Single use, valid for ten minutes, bound to the signed-in owner. GitHub brings it back to the callback."),
  expiresAt: timestamp,
}).meta({ id: "GithubManifestStart" });
export type GithubManifestStart = z.infer<typeof githubManifestStartSchema>;

export const githubInstallStartInputSchema = z.object({
  next: nextPathSchema.optional().describe("Where the browser goes after GitHub's install screen: a path on this server. Defaults to `/`."),
}).meta({ id: "GithubInstallStartInput" });

export const githubInstallStartSchema = z.object({
  installUrl: z.string().describe("GitHub's page for installing the app on an account or organisation, with this server's single-use `state`. Open it in a browser signed in to this server as the same person."),
  expiresAt: timestamp,
  note: z.string().describe("What to know before using it: the app must be public on GitHub for an organisation to install it."),
}).meta({ id: "GithubInstallStart" });
export type GithubInstallStart = z.infer<typeof githubInstallStartSchema>;

export const githubRepositorySchema = z.object({
  id: z.number().int(),
  fullName: z.string().describe("`owner/name`."),
  private: z.boolean(),
  defaultBranch: z.string(),
  htmlUrl: z.string(),
  installationId: z.number().int().describe("The installation that reaches it."),
  name: z.string().describe("The repository's name without the owner."),
  owner: z.object({ login: z.string(), type: z.string().describe("`User` or `Organization`."), avatarUrl: z.string() }),
  pushedAt: timestamp.nullable().describe("The last push to any branch, as GitHub reports it (UTC with milliseconds). Null for a repository never pushed to."),
}).meta({ id: "GithubRepository" });
export type GithubRepository = z.infer<typeof githubRepositorySchema>;

export const githubRepositoryListSchema = z.object({
  items: z.array(githubRepositorySchema).describe("Newest push first."),
  nextCursor: z.string().nullable().describe("Pass it as `cursor` to get the next page; null means this was the last."),
}).meta({ id: "GithubRepositoryList" });

export const githubRepositoriesQueryShape = {
  q: z.string().trim().min(1).max(100).optional().describe("Keep the repositories whose name contains this text, in any case."),
  installation: z.coerce.number().int().positive().optional().describe("Only the repositories of this installation (an account): `installationId` of an item, or of an entry of `githubStatus`."),
  limit: z.coerce.number().int().min(1).max(100).default(50).describe("How many items to return, 1 to 100."),
  cursor: z.string().min(1).max(20).optional().describe("Opaque. Pass the previous page's `nextCursor` to get the next page; leave it out for the first."),
};

/** The repository on the query of the routes that look into one. */
export const githubRepositoryQueryShape = {
  repository: z.string().trim().min(3).max(200).regex(/^[\w.-]+\/[\w.-]+$/, "Use owner/name.").describe("The repository as `owner/name`. It must be one this server's GitHub App can see."),
  installation: z.coerce.number().int().positive().optional().describe("The installation that reaches it (`installationId` of an item of the repository list). Left out, it is looked up, which is slower."),
};

export const githubBranchSchema = z.object({
  name: z.string(),
  default: z.boolean().describe("True for the repository's default branch, which is listed first."),
}).meta({ id: "GithubBranch" });
export const githubBranchListSchema = z.object({
  items: z.array(githubBranchSchema).describe("The default branch first, then the others by name. A page after the first can hold one fewer than `limit` (the default branch is skipped where it falls)."),
  nextCursor: z.string().nullable().describe("Pass it as `cursor` to get the next page; null means this was the last."),
}).meta({ id: "GithubBranchList" });

/** What `githubInspect` tells apart. `docker`: a Dockerfile in the root directory, which the build uses as it is. */
export const githubFrameworks = ["nextjs", "vite", "react", "remix", "astro", "sveltekit", "nuxt", "node", "static", "python", "go", "ruby", "php", "docker", "other"] as const;
export const githubFrameworkSchema = z.enum(githubFrameworks);
export type GithubFramework = z.infer<typeof githubFrameworkSchema>;

export const githubPackageManagers = ["npm", "pnpm", "yarn", "bun"] as const;

export const githubRootDirectorySchema = z.object({
  path: z.string().describe("Relative to the repository root, with / between folders."),
  framework: githubFrameworkSchema,
  frameworkName: z.string(),
}).meta({ id: "GithubRootDirectory" });

export const detectedServiceKinds = ["postgres", "redis", "bucket"] as const;
export const githubDetectedServiceSchema = z.object({
  kind: z.enum(detectedServiceKinds),
  variable: z.string().describe("Postgres and Redis: the variable to attach it as, the one the app already uses. A bucket: the prefix of its variables (`S3` gives S3_ENDPOINT, S3_BUCKET ...)."),
  extensions: z.array(z.enum(postgresExtensions)).describe("Postgres extensions the app needs, for example `vector` when it uses pgvector."),
  because: z.array(z.string()).describe("What in the repository says so, as sentences to show."),
}).meta({ id: "GithubDetectedService" });
export type GithubDetectedService = z.infer<typeof githubDetectedServiceSchema>;

export const detectedVariableSources = ["generate", "appUrl", "default", "provide"] as const;
export const githubDetectedVariableSchema = z.object({
  key: z.string(),
  source: z.enum(detectedVariableSources).describe("`generate`: a random secret made at import. `appUrl`: the app's own address. `default`: `value` as given. `provide`: the person's to give; `value` is the example's, if it is one worth offering."),
  value: z.string().nullable(),
  secret: z.boolean().describe("Store it as a secret."),
  because: z.string(),
}).meta({ id: "GithubDetectedVariable" });
export type GithubDetectedVariable = z.infer<typeof githubDetectedVariableSchema>;

export const githubInspectionSchema = z.object({
  repository: z.string().describe("`owner/name`."),
  ref: z.string().describe("The branch or commit that was read."),
  rootDirectory: z.string().describe("The folder that was inspected (`.` is the repository root)."),
  framework: githubFrameworkSchema,
  frameworkName: z.string().describe("For display, for example `Next.js` or `Python (Django)`."),
  rootDirectories: z.array(githubRootDirectorySchema).describe("Folders that look like apps (a monorepo), each with its own detection; empty when the repository has one app at the top. At most 20."),
  hasDockerfile: z.boolean().describe("A Dockerfile in `rootDirectory`: the build uses it and ignores the commands."),
  packageManager: z.enum(githubPackageManagers).nullable().describe("From the lockfile; null when there is none or this is not a Node.js app."),
  installCommand: z.string().nullable().describe("What to put in the install command, or null when the build's own default is right."),
  buildCommand: z.string().nullable(),
  startCommand: z.string().nullable(),
  port: z.number().int().nullable().describe("The port the app listens on when that can be told (a Dockerfile's EXPOSE, a script's --port); null: leave the default."),
  services: z.array(githubDetectedServiceSchema).describe("Databases and buckets the app needs, from its compose file, env example and dependencies. Pass the ones to create back to the import as `services`."),
  variables: z.array(githubDetectedVariableSchema).describe("Variables the app expects, from its env example and its framework, each with where its value comes from. Services' own variables and PORT are left out."),
  notes: z.array(z.string()).describe("Sentences to show next to the settings: why a command is left empty, a missing lockfile, what was not read, what the app needs that Basecamp does not run."),
  truncated: z.boolean().describe("True when the repository is so large that GitHub cut its file list short: root directories may be missing."),
}).meta({ id: "GithubInspection" });
export type GithubInspection = z.infer<typeof githubInspectionSchema>;

export const githubDisconnectedSchema = z.object({
  id: idSchema(idPrefixes.gitConnection),
  deleted: z.literal(true),
  settingsUrl: z.string().describe("The app's settings on GitHub."),
  note: z.string().describe("The sentence to show: the app itself still exists on GitHub until it is deleted there."),
}).meta({ id: "GithubDisconnected" });
