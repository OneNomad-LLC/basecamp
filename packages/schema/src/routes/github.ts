import { z } from "zod";
import {
  githubBranchListSchema, githubDisconnectedSchema, githubInstallStartInputSchema, githubInstallStartSchema, githubInspectionSchema, githubManifestStartInputSchema, githubManifestStartSchema, githubRepositoriesQueryShape,
  githubRepositoryListSchema, githubRepositoryQueryShape, gitConnectionStatusSchema,
} from "../entities/git-connection.ts";
import { access, defineRoute } from "./define.ts";

// Connect GitHub (F5). The browser steps (the page that sends the manifest, GitHub's redirects to the callback and the setup
// address) are not part of this contract: they are plain redirects served at /github/connect, /github/install, /v1/github/manifest/callback and /v1/github/setup.
//   GET /github/connect?next=/new   registers the app (sends the manifest to GitHub), installs it, and comes back to `next` (a path on this server)
//   GET /github/install?next=/new   GitHub's page to add repositories or another account to the connected app, and back to `next`

export const manifestStart = defineRoute({
  operationId: "githubManifestStart",
  method: "POST",
  path: "/v1/github/manifest/start",
  summary: "Start registering this server's own GitHub App (owner only, a signed-in person). Returns the GitHub address to POST to, the manifest and a single-use `state` for the signed-in owner; the dashboard sends them as a form. Needs a public https address and no existing connection. `next` (a path on this server) is where the browser returns after GitHub's install screen.",
  access: access.session,
  body: githubManifestStartInputSchema,
  response: githubManifestStartSchema,
  errors: ["conflict", "github_needs_https"],
});

export const installStart = defineRoute({
  operationId: "githubInstallStart",
  method: "POST",
  path: "/v1/github/install/start",
  summary: "Install the connected GitHub App on another account or organisation: issues a single-use `state` (half an hour, bound to the caller) and returns GitHub's install address carrying it. Open the address in a browser signed in to this server as the same person; only an install finished there is recorded. The app must be public on GitHub for an organisation to install it. Needs the owner or a project admin, and for a token the `deploy` scope.",
  access: access.scope("deploy"),
  body: githubInstallStartInputSchema,
  response: githubInstallStartSchema,
  errors: ["not_found"],
});

export const status = defineRoute({
  operationId: "githubStatus",
  method: "GET",
  path: "/v1/github/connection",
  summary: "Whether GitHub is connected, the app's address and its installations (the accounts it is installed on, each with its avatar and its settings page on GitHub). Never a key or secret.",
  access: access.authenticated,
  response: gitConnectionStatusSchema,
});

export const repositories = defineRoute({
  operationId: "githubRepositories",
  method: "GET",
  path: "/v1/github/repositories",
  summary: "The repositories the connection can see, across every installation, newest push first. `q` searches the name (any case), `installation` keeps one account's. Paged: pass `nextCursor` back as `cursor`. Needs the owner or a project admin.",
  access: access.scope("deploy"),
  query: z.object(githubRepositoriesQueryShape),
  response: githubRepositoryListSchema,
  errors: ["github_error", "not_found"],
});

export const branches = defineRoute({
  operationId: "githubBranches",
  method: "GET",
  path: "/v1/github/branches",
  summary: "The branches of a repository the connection can see: the default branch first, then the others by name. Paged. Needs the owner or a project admin.",
  access: access.scope("deploy"),
  query: z.object({ ...githubRepositoryQueryShape, limit: githubRepositoriesQueryShape.limit, cursor: githubRepositoriesQueryShape.cursor }),
  response: githubBranchListSchema,
  errors: ["github_error", "not_found"],
});

export const inspect = defineRoute({
  operationId: "githubInspect",
  method: "GET",
  path: "/v1/github/inspect",
  summary: "Read a repository (a branch or commit, and a root directory in it) without cloning it, and say what it is: the framework, the folders worth offering as root directory in a monorepo, whether a Dockerfile will be used, the package manager, and the install, build and start commands and port worth putting in the settings (null where the build's own default is right). Needs the owner or a project admin.",
  access: access.scope("deploy"),
  query: z.object({
    ...githubRepositoryQueryShape,
    ref: z.string().trim().min(1).max(250).optional().describe("A branch name or commit. Defaults to the repository's default branch."),
    rootDirectory: z.string().min(1).max(255).optional().describe("The folder to look at, relative to the repository root. Defaults to the top (`.`)."),
  }),
  response: githubInspectionSchema,
  errors: ["github_error", "not_found"],
});

export const disconnect = defineRoute({
  operationId: "githubDisconnect",
  method: "DELETE",
  path: "/v1/github/connection",
  summary: "Remove the connection and its installations from this server (owner only, a signed-in person). The app itself stays on GitHub until it is deleted there; the answer says where.",
  access: access.session,
  response: githubDisconnectedSchema,
  errors: ["not_found"],
});
