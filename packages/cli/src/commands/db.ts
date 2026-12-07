import { postgresExtensions, postgresVersions, redisMemoryDefaultMb, redisVersions, serviceKinds, serviceLimits, type Service } from "@onenomad/schema/entities/service";
import type { Command } from "commander";
import { confirmByName, needsPrompt } from "../confirm.ts";
import { exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import type { Context } from "../main.ts";
import { renderTable } from "../output.ts";

// Databases of the account: Postgres and Redis (Valkey) an app of any project is connected to. `camp db create` makes one, `attach` gives an app its connection string
// from the next deploy, `psql` says how to open it from your own machine.

interface Flags {
  kind?: string;
  major?: string;
  memory?: string;
  extension?: string;
  app?: string;
  as?: string;
  environments?: string;
  notSecret?: boolean;
  yes?: boolean;
  on?: boolean;
  off?: boolean;
}

const projectHelp = "Databases belong to the account, so no project is needed; --project (or CAMP_PROJECT) only names the project of an app given by its slug, or narrows `list` to one project.";
const adminHelp = `${projectHelp} Creating, changing, restarting and deleting need the owner; connecting and disconnecting need a developer of the app's project. For a token: the \`deploy\` scope, and \`delete\` to delete.`;

/** The environments flag as the API takes it: a comma-separated list of production and preview. */
function environments(raw: string | undefined): ("production" | "preview")[] | undefined {
  if (raw === undefined) return undefined;
  const names = raw.split(",").map((e) => e.trim()).filter(Boolean);
  const bad = names.find((e) => e !== "production" && e !== "preview");
  if (bad || names.length === 0) throw usageError(`--environments takes production, preview or both separated by a comma, not "${raw}".`, "Leave it out for both.");
  return [...new Set(names)] as ("production" | "preview")[];
}

function memory(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < serviceLimits.memoryMinMb || n > serviceLimits.memoryMaxMb) {
    throw usageError(`--memory must be a whole number of MiB from ${serviceLimits.memoryMinMb} to ${serviceLimits.memoryMaxMb}, not "${raw}".`, `Default: ${serviceLimits.memoryDefaultMb}.`);
  }
  return n;
}

/** The kind, major and extensions, for example `postgres 18 with vector`. */
const kindOf = (s: Service) => `${s.kind} ${s.version}${s.extensions.length > 0 ? ` with ${s.extensions.join(", ")}` : ""}`;
const line = (s: Service) => `${s.slug} (${kindOf(s)}): ${s.status}${s.statusReason ? `, ${s.statusReason}` : ""}`;

export default function register(program: Command, ctx: Context): void {
  const db = program.command("db").description("Databases of the account: create a Postgres or a Redis, connect it to apps in any project, see how to connect");

  const list = db.command("list").description("List the account's databases with their status and the projects and apps they are connected to (you see those connected to your projects)")
    .action(async () => {
      const project = ctx.config.project;
      const { services } = await ctx.client().storageList({ query: project ? { project } : {}, signal: ctx.signal });
      if (services.length === 0) return ctx.out.result({ items: services }, `No databases. Make one: \`${nd} db create main\``);
      ctx.out.result({ items: services }, renderTable(["NAME", "KIND", "STATUS", "MEMORY", "PUBLIC", "CONNECTED TO"], services.map((s) => [
        s.slug, kindOf(s), s.status, `${s.memoryMb} MiB`, s.publicAccess ? "yes" : "no", s.attachments.map((a) => `${a.project}/${a.app} (${a.variable})`).join(", ") || "-",
      ]), ctx.out.style));
    });
  helpAfter(list, [`${nd} db list`, `${nd} db list --json`], [exitCodes.forbidden, exitCodes.notFound], projectHelp);

  const create = db.command("create").description("Create a database in the account: its own container and volume on a private network, not reachable from the internet")
    .argument("<name>", "what to call it; the slug made from it is also the host name apps use")
    .option("--kind <kind>", serviceKinds.join(" or "), "postgres")
    .option("--major <n>", `the major: Postgres ${postgresVersions.join(", ")} (default 18), Redis ${redisVersions.join(", ")} (default 9, runs Valkey)`)
    .option("--memory <mib>", `memory limit in MiB, ${serviceLimits.memoryMinMb} to ${serviceLimits.memoryMaxMb} (default ${serviceLimits.memoryDefaultMb}, Redis ${redisMemoryDefaultMb})`)
    .option("--extension <name>", `Postgres only: create it with an extension, ${postgresExtensions.join(", ")} (pgvector). Cannot be added or removed later`)
    .action(async (name: string, opts: Flags) => {
      const kind = serviceKinds.find((k) => k === opts.kind);
      if (!kind) throw usageError(`"${opts.kind}" is not a database kind: use ${serviceKinds.join(" or ")}.`, "Leave --kind out for postgres.");
      const extension = opts.extension === undefined ? undefined : postgresExtensions.find((e) => e === opts.extension);
      if (opts.extension !== undefined && !extension) throw usageError(`"${opts.extension}" is not an extension a database can be created with: use ${postgresExtensions.join(", ")}.`, "Leave --extension out for a plain Postgres.");
      const memoryMb = memory(opts.memory);
      const res = await ctx.client().storageServicesCreate({ body: { kind, name, ...(opts.major && { version: opts.major }), ...(memoryMb !== undefined && { memoryMb }), ...(extension && { extensions: [extension] }) }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, [`Creating ${line(res)}. It is ready in a few seconds: \`${nd} db get ${res.slug}\` says when it is running.`, `Give an app its connection string: \`${nd} db attach ${res.slug} --app <app> --project <project>\`, then deploy the app again.`].join("\n"));
    });
  ctx.supportsDryRun(create);
  helpAfter(create, [`${nd} db create main`, `${nd} db create analytics --major 17 --memory 512`, `${nd} db create sessions --kind redis`, `${nd} db create embeddings --extension vector`, `${nd} db create main --dry-run`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.conflict],
    ["It is created in the background (`creating`, then `running`; `failed` says why). Nothing can reach it from outside the server unless the owner turns on public access.", adminHelp].join("\n"));

  const get = db.command("get").description("One database: status, the apps it is connected to and, if you may read secrets, the connection string")
    .argument("<name>", "the database's slug or id")
    .action(async (name: string) => {
      const res = await ctx.client().storageServicesGet({ params: { service: name }, signal: ctx.signal });
      const c = res.connection;
      ctx.out.result(res, [
        line(res), `Memory ${res.memoryMb} MiB. Public access ${res.publicAccess ? "ON" : "off"}.`,
        `Connected to: ${res.attachments.map((a) => `${a.project}/${a.app} as ${a.variable}`).join(", ") || "nothing"}.`,
        c ? `Connection (inside the private network, which is where an attached app connects from):\n  ${c.url}${c.publicUrl ? `\nFrom outside, with TLS:\n  ${c.publicUrl}` : ""}` : "The connection string is for the owner, a project admin of a connected project, or a token with `secrets:read`.",
      ].join("\n"));
    });
  helpAfter(get, [`${nd} db get main`, `${nd} db get main --json`], [exitCodes.forbidden, exitCodes.notFound], `Without the right to read secrets, \`connection\` is null. ${projectHelp}`);

  const update = db.command("update").description("Change a database's memory limit (it restarts)")
    .argument("<name>", "the database's slug or id")
    .requiredOption("--memory <mib>", "the new limit in MiB")
    .action(async (name: string, opts: Flags) => {
      const memoryMb = memory(opts.memory)!;
      const res = await ctx.client().storageServicesUpdate({ params: { service: name }, body: { memoryMb }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, `Recreating ${res.slug} with ${res.memoryMb} MiB on the same volume: the data stays, connections drop for a few seconds.`);
    });
  ctx.supportsDryRun(update);
  helpAfter(update, [`${nd} db update main --memory 512`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.conflict], adminHelp);

  const restart = db.command("restart").description("Restart a database: its container is recreated on the same volume")
    .argument("<name>", "the database's slug or id")
    .action(async (name: string) => {
      const res = await ctx.client().storageServicesRestart({ params: { service: name }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, `Restarting ${res.slug}: connections drop for a few seconds; the data stays.`);
    });
  ctx.supportsDryRun(restart);
  helpAfter(restart, [`${nd} db restart main`], [exitCodes.forbidden, exitCodes.notFound, exitCodes.conflict], `Also takes a database that \`failed\` back to creating. ${adminHelp}`);

  const rm = db.command("rm").description("Delete a database and all its data")
    .argument("<name>", "the database's slug or id")
    .option("--yes", "do not ask first (a terminal asks you to type the name; with no terminal it never asks)")
    .action(async (name: string, opts: Flags) => {
      const params = { service: name };
      const client = ctx.client();
      if (ctx.dryRun) return ctx.out.plan(await client.storageServicesDelete({ params, dryRun: true, signal: ctx.signal }));
      if (needsPrompt(ctx, { yes: opts.yes, what: `the database ${name} and all its data`, command: `db rm ${name}` })) {
        await confirmByName(ctx, { prompt: `Delete the database ${name} and ALL its data? Type its name to confirm:`, accept: [name] });
      }
      const res = await client.storageServicesDelete({ params, signal: ctx.signal });
      ctx.out.result(res, `Deleted ${name}: its container, volume and data are gone, and apps attached to it lose it at once.`);
    });
  ctx.supportsDryRun(rm);
  helpAfter(rm, [`${nd} db rm main`, `${nd} db rm main --yes`, `${nd} db rm main --dry-run`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.conflict],
    ["Cannot be undone, and there is no backup unless one was made. A terminal asks you to type the name; with no terminal, or with --json, it never asks and needs --yes (without it: usage error, exit 2). The dry run names what would be lost.", adminHelp].join("\n"));

  const attach = db.command("attach").description("Connect a database to an app in any project: it gets the connection string (as DATABASE_URL, or --as), from its next deploy")
    .argument("<name>", "the database's slug or id")
    .requiredOption("--app <app>", "the app's id, or its slug with --project")
    .option("--as <variable>", "the variable to inject (default DATABASE_URL)")
    .option("--environments <list>", "production, preview or both, separated by a comma (default both)")
    .option("--not-secret", "inject the connection string as a plain variable instead of a secret")
    .action(async (name: string, opts: Flags) => {
      const project = ctx.config.project;
      const envs = environments(opts.environments);
      const res = await ctx.client().storageServicesAttach({
        params: { service: name }, body: { app: opts.app!, ...(project && { project }), ...(opts.as && { variable: opts.as }), ...(envs && { environments: envs }), ...(opts.notSecret && { sensitive: false }) },
        dryRun: ctx.dryRun, signal: ctx.signal,
      });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, [`Connected ${res.service.slug} to ${res.attachment.project}/${res.attachment.app} as ${res.attachment.variable} (${res.attachment.environments.join(" and ")}).`, res.note, "A preview of the app uses the same database as production."].join("\n"));
    });
  ctx.supportsDryRun(attach);
  helpAfter(attach, [`${nd} db attach main --app web --project shop`, `${nd} db attach analytics --app app_... --as ANALYTICS_URL --environments production`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.conflict],
    ["The connection string is a secret variable of the app (--not-secret makes it plain): the environments named get it (both unless --environments), the app's builds do not. A variable you set yourself with the same name wins. One database may be attached to several apps, and an app may have several databases under different names.", adminHelp].join("\n"));

  const detach = db.command("detach").description("Take the connection string away from an app, from its next deploy; the data stays")
    .argument("<name>", "the database's slug or id")
    .requiredOption("--app <app>", "the app's id, or its slug with --project")
    .action(async (name: string, opts: Flags) => {
      const project = ctx.config.project;
      const res = await ctx.client().storageServicesDetach({ params: { service: name, app: opts.app! }, ...(project && { query: { project } }), dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, `Detached ${name} from ${opts.app}. ${res.note}`);
    });
  ctx.supportsDryRun(detach);
  helpAfter(detach, [`${nd} db detach main --app web --project shop`], [exitCodes.forbidden, exitCodes.notFound], adminHelp);

  const pub = db.command("public").description("Turn public access on or off (owner only): publish the port on the server, TLS required")
    .argument("<name>", "the database's slug or id")
    .option("--on", "publish the port")
    .option("--off", "unpublish it")
    .action(async (name: string, opts: Flags) => {
      if (opts.on === opts.off) throw usageError("Say --on or --off, one of them.", `\`${nd} db public ${name} --on\``);
      const res = await ctx.client().storageServicesPublicAccess({ params: { service: name }, body: { enabled: !!opts.on }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, [`Public access for ${res.service.slug} is ${opts.on ? "ON" : "off"}; the database restarts. ${nd} db get ${name} shows the address when it is running.`, ...(res.warning ? [`Warning: ${res.warning}`] : [])].join("\n"));
    });
  ctx.supportsDryRun(pub);
  helpAfter(pub, [`${nd} db public main --on`, `${nd} db public main --off`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.conflict],
    ["On: the port is published at a random high port of the server; from outside only TLS connections are accepted (the string says sslmode=require, the certificate is self-signed). Only the owner may turn it on (a token needs `secrets:read` too).", projectHelp].join("\n"));

  const restore = db.command("restore").description("Restore a database from one of its backups: the dump replaces what the database holds (one transaction)")
    .argument("<name>", "the database's slug or id")
    .requiredOption("--backup <id>", `the backup to restore (bak_...): \`${nd} backups list --service <svc_id>\` lists a database's own`)
    .option("--yes", "do not ask first (with no terminal it never asks)")
    .action(async (name: string, opts: Flags & { backup: string }) => {
      const params = { service: name };
      const body = { backup: opts.backup as never };
      const client = ctx.client();
      // Always the server's dry run first: it refuses a backup that cannot be restored before anyone is asked, and says what would be replaced.
      const plan = await client.storageServicesRestore({ params, body, dryRun: true, signal: ctx.signal });
      if (ctx.dryRun) return ctx.out.plan(plan);
      if (needsPrompt(ctx, { yes: opts.yes, what: `the data of ${name} (it is replaced by the backup)`, command: `db restore ${name} --backup ${opts.backup}`, verb: "Restoring" })) {
        ctx.out.plan(plan);
        await confirmByName(ctx, { prompt: `Replace the data of ${name} with the backup ${opts.backup}? Type the database's name to confirm:`, accept: [name], unchanged: "nothing was restored" });
      }
      const res = await client.storageServicesRestore({ params, body, signal: ctx.signal });
      ctx.out.result(res, `Restored ${name} from ${res.backup} in ${(res.durationMs / 1000).toFixed(1)} s. ${res.note}`);
    });
  ctx.supportsDryRun(restore);
  helpAfter(restore, [`${nd} db restore main --backup bak_...`, `${nd} db restore main --backup bak_... --dry-run`, `${nd} db restore main --backup bak_... --yes`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.conflict],
    ["Data written since the backup is lost for the tables the backup has; the dry run says so. If the restore fails, nothing changes. Connected apps keep running. A terminal asks you to type the name; with no terminal it needs --yes. Needs the owner or a project admin of a connected project (a token: the `deploy` scope).", projectHelp].join("\n"));

  const psql = db.command("psql").description("How to open a psql session on a Postgres database from your machine (not for Redis)")
    .argument("<name>", "the database's slug or id")
    .action(async (name: string) => {
      const res = await ctx.client().storageServicesGet({ params: { service: name }, signal: ctx.signal });
      if (res.kind !== "postgres") throw usageError(`${res.slug} is a ${res.kind} service, and psql is for Postgres. ${res.kind} is never public either.`, "Connect from an app connected to it, with the REDIS_URL it is given (valkey-cli or redis-cli -u \"$REDIS_URL\" in a shell on that app).");
      const url = res.connection?.publicUrl;
      if (!res.connection) throw usageError("You may not read this database's connection string, so there is nothing to print.", "Ask the owner or a project admin, or use a token with `secrets:read`.");
      if (!url) {
        throw usageError(
          `${res.slug} is private: it has no address outside the server, on purpose, so psql cannot reach it from here.`,
          `Ask the owner to turn on public access with \`${nd} db public ${res.slug} --on\`, then run this again; or run psql from an app connected to it.`,
        );
      }
      ctx.out.result({ publicUrl: url, command: `psql "${url}"` }, [`psql "${url}"`, "TLS is required; the certificate is self-signed, so a client that verifies it will refuse it."].join("\n"));
    });
  helpAfter(psql, [`${nd} db psql main`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound],
    ["Prints the command; it does not run it, because the server has no way to open a session for you. Only a database with public access on has an address outside the server.", projectHelp].join("\n"));
}
