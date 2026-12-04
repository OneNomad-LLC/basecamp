import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { idSchema, timestamp } from "./common.ts";

/** What GitHub allows in an account name: letters, digits and single dashes. Names an organisation to register the app under. */
export const githubAccountLogin = z.string().min(1).max(39).regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/, "A GitHub account name uses letters, digits and dashes.");

export const gitInstallationSchema = z.object({
  id: idSchema(idPrefixes.gitInstallation),
  installationId: z.number().int().describe("GitHub's id of the installation."),
  account: z.object({ login: z.string(), type: z.string().describe("`User` or `Organization`.") }).describe("Where the app is installed."),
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

export const githubManifestStartInputSchema = z.object({
  organisation: githubAccountLogin.optional().describe("A GitHub organisation to register the app under. Leave out for the owner's personal account."),
}).meta({ id: "GithubManifestStartInput" });

export const githubManifestStartSchema = z.object({
  postUrl: z.string().describe("The GitHub address the browser POSTs the form to, `state` included."),
  formField: z.literal("manifest").describe("The form field that carries the manifest."),
  manifest: z.record(z.string(), z.json()).meta({ type: "object", additionalProperties: true }).describe("The GitHub App manifest, to send as the value of `formField`: JSON text."),
  state: z.string().describe("Single use, valid for ten minutes, bound to the signed-in owner. GitHub brings it back to the callback."),
  expiresAt: timestamp,
}).meta({ id: "GithubManifestStart" });
export type GithubManifestStart = z.infer<typeof githubManifestStartSchema>;

export const githubRepositorySchema = z.object({
  id: z.number().int(),
  fullName: z.string().describe("`owner/name`."),
  private: z.boolean(),
  defaultBranch: z.string(),
  htmlUrl: z.string(),
  installationId: z.number().int().describe("The installation that reaches it."),
}).meta({ id: "GithubRepository" });
export type GithubRepository = z.infer<typeof githubRepositorySchema>;

export const githubRepositoryListSchema = z.object({ items: z.array(githubRepositorySchema) }).meta({ id: "GithubRepositoryList" });

export const githubDisconnectedSchema = z.object({
  id: idSchema(idPrefixes.gitConnection),
  deleted: z.literal(true),
  settingsUrl: z.string().describe("The app's settings on GitHub."),
  note: z.string().describe("The sentence to show: the app itself still exists on GitHub until it is deleted there."),
}).meta({ id: "GithubDisconnected" });
