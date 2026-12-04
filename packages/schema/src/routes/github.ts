import { githubDisconnectedSchema, githubManifestStartInputSchema, githubManifestStartSchema, githubRepositoryListSchema, gitConnectionStatusSchema } from "../entities/git-connection.ts";
import { access, defineRoute } from "./define.ts";

// Connect GitHub (F5). The browser steps (the page that sends the manifest, GitHub's redirects to the callback and the setup
// address) are not part of this contract: they are plain redirects served at /github/connect, /v1/github/manifest/callback and /v1/github/setup.

export const manifestStart = defineRoute({
  operationId: "githubManifestStart",
  method: "POST",
  path: "/v1/github/manifest/start",
  summary: "Start registering this server's own GitHub App (owner only, a signed-in person). Returns the GitHub address to POST to, the manifest and a single-use `state` for the signed-in owner; the dashboard sends them as a form. Needs a public https address and no existing connection.",
  access: access.session,
  body: githubManifestStartInputSchema,
  response: githubManifestStartSchema,
  errors: ["conflict", "github_needs_https"],
});

export const status = defineRoute({
  operationId: "githubStatus",
  method: "GET",
  path: "/v1/github/connection",
  summary: "Whether GitHub is connected, the app's address and its installations. Never a key or secret.",
  access: access.authenticated,
  response: gitConnectionStatusSchema,
});

export const repositories = defineRoute({
  operationId: "githubRepositories",
  method: "GET",
  path: "/v1/github/repositories",
  summary: "The repositories the connection can see, across its installations. Needs the owner or a project admin.",
  access: access.authenticated,
  response: githubRepositoryListSchema,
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
