import { realpathSync, statSync } from "node:fs";
import { dirname, relative, isAbsolute, resolve } from "node:path";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createMcpServer, type DeployFolderInput, type ToolContext } from "@onenomad/mcp/server";
import type { Deployment } from "@onenomad/schema/entities/deployment";
import type { DryRunPlan } from "@onenomad/schema/routes/define";
import { NomadApiError } from "@onenomad/sdk/errors";
import type { Command } from "commander";
import { envNames } from "../config.ts";
import { CliError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import type { Context } from "../main.ts";
import { planPack, secretsFlag, size, toolFolder } from "../pack.ts";
import { packAndUpload, reportPlan } from "../upload.ts";

// `camp mcp`: the same tools as the server's /mcp endpoint, over stdio, run by an agent client on this machine, plus deploy_folder
// (which needs this machine's files). Credentials are the CLI's own: the saved login, or CAMP_SERVER and CAMP_TOKEN.
// stdout belongs to the protocol while serving: nothing here writes to it. `ctx.out.info` and `warn` go to stderr; `ctx.out.result` is never used.

/** A CliError as the API-shaped error a tool result can show to the agent (any other error becomes "failed unexpectedly"). */
function refusal(e: CliError): NomadApiError {
  return new NomadApiError({ code: e.code, message: e.message, hint: e.hint, status: 400, ...(e.detail && { detail: e.detail as NonNullable<ConstructorParameters<typeof NomadApiError>[0]["detail"]> }) }, undefined);
}
const refuse = (message: string, hint: string) => refusal(new CliError({ code: "validation_failed", message, hint, exitCode: 6 }));

const where = (branch: string | undefined) => (branch !== undefined ? `preview of branch ${branch}` : "production");

async function deployFolder(cli: Context, input: DeployFolderInput, tool: ToolContext): Promise<Deployment | DryRunPlan> {
  const { client, signal } = tool;
  // The model chooses the path, so it may only name the folder the client started this process in, or one below it. Real paths: no symlink or .. gets out.
  let dir = resolve(cli.cwd, input.path);
  let isDir = false;
  try { dir = realpathSync(dir); isDir = statSync(dir).isDirectory(); } catch { /* reported below */ }
  if (!isDir) throw refuse(`"${input.path}" is not a folder (looked for ${dir}).`, "Give the folder that holds the app, relative to where this server was started.");
  const inside = relative(realpathSync(cli.cwd), dir);
  if (inside.startsWith("..") || isAbsolute(inside)) throw refuse(`"${input.path}" is outside the folder this server was started in (${cli.cwd}).`, "deploy_folder only reads that folder and the ones below it. Start `camp mcp` in the folder that holds the app.");
  const preview = input.preview_branch !== undefined ? { preview: { branch: input.preview_branch } } : {};

  try {
    const app = await client.appsGet({ params: { project: input.project, app: input.app }, signal });
    // Never the files that may hold secrets, and never this tool's saved login: the same rules as `camp deploy` without --include-secrets.
    const plan = await planPack(dir, { includeSecrets: false, configDir: dirname(cli.store.path), signal: cli.signal });

    if (input.dry_run) {
      // A deployment cannot be planned without an uploaded archive (deploymentsCreate needs an upload id), so the server is asked about the upload only.
      const upload = await client.uploadsCreate({ params: { project: input.project, app: app.id }, body: { file: new Uint8Array(0), filename: "dry-run.tar.gz" }, dryRun: true, signal });
      const secrets = plan.leftOut.filter((l) => l.secret);
      const warnings = [
        ...upload.warnings,
        ...(secrets.length ? [`${secrets.length} file${secrets.length === 1 ? "" : "s"} left out because they may hold secrets: ${secrets.map((l) => l.path).slice(0, 8).join(", ")}. Only a person can send them (${nd} deploy ${secretsFlag}).`] : []),
        ...(plan.skipped.length ? [`${plan.skipped.length} entries cannot be uploaded and would be skipped (symbolic links are never followed).`] : []),
        ...plan.problems.map((p) => `The server would refuse this folder: ${p}`),
        ...(plan.files.length === 0 ? ["There is nothing to upload: every file is left out or skipped."] : []),
      ];
      return {
        dryRun: true,
        summary: `Would send ${plan.files.length} file${plan.files.length === 1 ? "" : "s"} (${size(plan.totalBytes)}) from ${dir} and deploy them to ${app.slug} in ${where(input.preview_branch)}.`,
        wouldDo: [
          { action: "pack folder", target: dir, detail: { files: plan.files.length, totalBytes: plan.totalBytes, paths: plan.files.slice(0, 200).map((f) => f.path), pathsShown: Math.min(plan.files.length, 200) } },
          { action: "upload archive", target: app.slug },
          { action: `create deployment (${where(input.preview_branch)})`, target: app.slug },
          { action: "build, start, check health, switch traffic", target: app.url ?? app.slug },
        ],
        warnings,
      };
    }

    reportPlan(cli, plan);
    const upload = await packAndUpload(cli, { project: input.project, appId: app.id, plan });
    return await client.deploymentsCreate({ params: { project: input.project, app: app.id }, body: { uploadId: upload.id, ...preview }, signal });
  } catch (e) {
    throw e instanceof CliError ? refusal(e) : e;
  }
}

export default function register(program: Command, ctx: Context): void {
  const command = program
    .command("mcp")
    .description("Run an MCP server on stdio so an agent on this machine (Claude Code, Claude Desktop, Cursor, VS Code) can deploy and operate apps");

  command.action(async () => {
    const client = ctx.client(); // no server or no login: the CLI's own error, before anything is served
    const server = ctx.config.server;
    const handle = serveStdio(
      () => createMcpServer(client, { version: ctx.cliVersion, local: { deployFolder: (input, tool) => deployFolder(ctx, input, tool) } }),
      { onerror: (e) => ctx.out.warn(`mcp: ${ctx.out.redact(e.message)}`) },
    );
    ctx.out.info(`Serving MCP on stdio for ${server} (protocol on stdout, logs on stderr). Stops when the client closes the pipe.`);
    // The transport closes itself when the client ends stdin; Ctrl-C ends it too.
    await new Promise<void>((done) => {
      if (ctx.signal.aborted) return done(); // an abort that already happened fires no event
      ctx.signal.addEventListener("abort", () => done(), { once: true });
      ctx.io.stdin.once("end", () => done());
      ctx.io.stdin.once("close", () => done());
    });
    await handle.close();
  });

  helpAfter(
    command,
    [
      `${nd} mcp                          # what an MCP client runs; it speaks the protocol on stdin and stdout`,
      `${nd} --server https://camp.example.com mcp   # use the saved login for that server`,
    ],
    [],
    [
      "WHAT IT IS FOR",
      "  An agent client starts this command itself and talks MCP to it. It has the same tools as the server's own /mcp endpoint (status, deploy,",
      "  logs, settings, env vars, domains, previews, audit) and one more: deploy_folder, which packs a folder on THIS machine and deploys it, as",
      `  \`${nd} deploy\` does (no .env files or other possible secrets, no saved login, .gitignore and .campignore honoured). Use it when the server`,
      "  is not reachable from the internet (Claude Desktop cannot use a remote connector then) or you would rather not paste a token into a client.",
      "",
      "LOGIN",
      `  The saved login (\`${nd} login\`), or ${envNames.server} and ${envNames.token} (a token made on the server, with the scopes the agent needs).`,
      `  --server picks which saved server. Nothing is asked: with no login it exits with the CLI's "not signed in" error (exit 3) and serves nothing.`,
      "",
      "OUTPUT",
      "  stdout is the protocol and nothing else. Logs go to stderr, never the token. deploy_folder's `path` is relative to the folder the client started",
      `  this command in, and must stay inside it (nothing outside can be sent); its \`dry_run\` packs nothing and uploads nothing: it lists the files that would be sent and what the server would do (${toolFolder} is never sent).`,
      "",
      "CLIENT CONFIGURATION (command `camp`, args [\"mcp\"]; the env block is optional when you are logged in)",
      "  Claude Code:     claude mcp add basecamp -- camp mcp",
      "                   claude mcp add basecamp -e CAMP_SERVER=https://camp.example.com -e CAMP_TOKEN=... -- camp mcp",
      "  Claude Desktop (claude_desktop_config.json), Cursor (.cursor/mcp.json):",
      "                   { \"mcpServers\": { \"basecamp\": { \"command\": \"camp\", \"args\": [\"mcp\"],",
      "                       \"env\": { \"CAMP_SERVER\": \"https://camp.example.com\", \"CAMP_TOKEN\": \"...\" } } } }",
      "  VS Code (.vscode/mcp.json):",
      "                   { \"servers\": { \"basecamp\": { \"type\": \"stdio\", \"command\": \"camp\", \"args\": [\"mcp\"],",
      "                       \"env\": { \"CAMP_SERVER\": \"https://camp.example.com\", \"CAMP_TOKEN\": \"...\" } } } }",
      "  Leave \"env\" out to use the login saved by `camp login`.",
    ].join("\n"),
  );
}
