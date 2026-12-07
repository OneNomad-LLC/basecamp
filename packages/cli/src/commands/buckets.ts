import { bucketLimits, defaultBucketPrefix, type Bucket } from "@onenomad/schema/entities/bucket";
import type { Command } from "commander";
import { confirmByName, needsPrompt } from "../confirm.ts";
import { exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import type { Context } from "../main.ts";
import { renderTable } from "../output.ts";

// Buckets of the account: S3-compatible object storage an app of any project is connected to. `camp buckets create` makes one, `attach` gives an app an access key and
// the S3_* variables from its next deploy, `get` shows the address a browser or a script uses.

interface Flags {
  public?: boolean;
  private?: boolean;
  maxSize?: string;
  noLimit?: boolean;
  app?: string;
  as?: string;
  environments?: string;
  notSecret?: boolean;
  force?: boolean;
  yes?: boolean;
}

const projectHelp = "Buckets belong to the account, so no project is needed; --project (or CAMP_PROJECT) only names the project of an app given by its slug, or narrows `list` to one project.";
const adminHelp = `${projectHelp} Creating, changing and deleting need the owner; connecting and disconnecting need a developer of the app's project. For a token: the \`deploy\` scope, and \`delete\` to delete.`;

/** The environments flag as the API takes it: a comma-separated list of production and preview. */
function environments(raw: string | undefined): ("production" | "preview")[] | undefined {
  if (raw === undefined) return undefined;
  const names = raw.split(",").map((e) => e.trim()).filter(Boolean);
  const bad = names.find((e) => e !== "production" && e !== "preview");
  if (bad || names.length === 0) throw usageError(`--environments takes production, preview or both separated by a comma, not "${raw}".`, "Leave it out for both.");
  return [...new Set(names)] as ("production" | "preview")[];
}

function sizeMb(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > bucketLimits.maxSizeMbMax) throw usageError(`--max-size must be a whole number of MiB, at least 1, not "${raw}".`, "For example --max-size 500 for half a GiB.");
  return n;
}

const line = (b: Bucket) => `${b.name} (${b.public ? "public" : "private"}): ${b.status}${b.statusReason ? `, ${b.statusReason}` : ""}`;

export default function register(program: Command, ctx: Context): void {
  const buckets = program.command("buckets").description("Buckets of the account: file storage with an S3 API, connected to apps in any project");

  const list = buckets.command("list").description("List the account's buckets with their status and the projects and apps they are connected to (you see those connected to your projects)")
    .action(async () => {
      const project = ctx.config.project;
      const { buckets: items } = await ctx.client().storageList({ query: project ? { project } : {}, signal: ctx.signal });
      if (items.length === 0) return ctx.out.result({ items }, `No buckets. Make one: \`${nd} buckets create uploads\``);
      ctx.out.result({ items }, renderTable(["NAME", "ACCESS", "STATUS", "LIMIT", "CONNECTED TO"], items.map((b) => [
        b.name, b.public ? "public" : "private", b.status, b.maxSizeMb === null ? "none" : `${b.maxSizeMb} MiB`, b.attachments.map((a) => `${a.project}/${a.app} (${a.prefix}_*)`).join(", ") || "-",
      ]), ctx.out.style));
    });
  helpAfter(list, [`${nd} buckets list`, `${nd} buckets list --json`], [exitCodes.forbidden, exitCodes.notFound], projectHelp);

  const create = buckets.command("create").description("Create a bucket: private unless --public, reachable with access keys or signed URLs")
    .argument("<name>", "lowercase letters, digits and dashes; unique in the account")
    .option("--public", "make every object readable by anyone at its public address")
    .option("--max-size <mib>", "the most it may hold, in MiB (default: no limit)")
    .action(async (name: string, opts: Flags) => {
      const maxSizeMb = sizeMb(opts.maxSize);
      const res = await ctx.client().storageBucketsCreate({ body: { name, ...(opts.public && { public: true }), ...(maxSizeMb !== undefined && { maxSizeMb }) }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, [`Creating ${line(res)}. The server's first bucket also starts the storage, so allow a minute; \`${nd} buckets get ${res.name}\` says when it is running.`, `Give an app access: \`${nd} buckets attach ${res.name} --app <app> --project <project>\`, then deploy the app again.`].join("\n"));
    });
  ctx.supportsDryRun(create);
  helpAfter(create, [`${nd} buckets create uploads`, `${nd} buckets create assets --public --max-size 500`, `${nd} buckets create uploads --dry-run`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.conflict],
    ["It is created in the background (`creating`, then `running`; `failed` says why). A public bucket's objects can be read by anyone who knows their address.", adminHelp].join("\n"));

  const get = buckets.command("get").description("One bucket: status, endpoint, region, what it holds, the apps it is connected to and, if you may read secrets, their access keys")
    .argument("<name>", "the bucket's name or id")
    .action(async (name: string) => {
      const res = await ctx.client().storageBucketsGet({ params: { bucket: name }, signal: ctx.signal });
      const a = res.access;
      ctx.out.result(res, [
        line(res), `Limit ${res.maxSizeMb === null ? "none" : `${res.maxSizeMb} MiB`}. ${a.usage ? `Holds ${a.usage.objects} object(s), ${(a.usage.bytes / 1024 / 1024).toFixed(1)} MiB.` : "What it holds is not known right now."}`,
        `Connected to: ${res.attachments.map((x) => `${x.project}/${x.app} as ${x.prefix}_*`).join(", ") || "nothing"}.`,
        `Endpoint (path style): ${a.endpoint ?? "none: the server has no address a name can be made from"}`, `Region: ${a.region}`, `Bucket name there: ${a.bucket}`,
        ...(a.publicUrl ? [`Public address (anyone can read): ${a.publicUrl}/<key>`] : []),
        res.credentials ? `Access keys:\n${res.credentials.map((c) => `  ${c.app}: ${c.accessKeyId} / ${c.secretAccessKey}`).join("\n") || "  none: attach an app to make one"}` : "The access keys are for the owner, a project admin of a connected project, or a token with `secrets:read`.",
      ].join("\n"));
    });
  helpAfter(get, [`${nd} buckets get uploads`, `${nd} buckets get uploads --json`], [exitCodes.forbidden, exitCodes.notFound], `Without the right to read secrets, \`credentials\` is null. ${projectHelp}`);

  const update = buckets.command("update").description("Make a bucket public or private, or change its size limit")
    .argument("<name>", "the bucket's name or id")
    .option("--public", "make every object readable by anyone")
    .option("--private", "close it again")
    .option("--max-size <mib>", "the new limit in MiB")
    .option("--no-limit", "remove the size limit")
    .action(async (name: string, opts: Flags) => {
      if (opts.public && opts.private) throw usageError("Say --public or --private, not both.");
      const limitFlag = (opts as { limit?: boolean }).limit === false;
      if (limitFlag && opts.maxSize) throw usageError("Say --max-size or --no-limit, not both.");
      const maxSizeMb = limitFlag ? null : sizeMb(opts.maxSize);
      if (!opts.public && !opts.private && maxSizeMb === undefined) throw usageError("Say what to change: --public, --private, --max-size or --no-limit.");
      const res = await ctx.client().storageBucketsUpdate({ params: { bucket: name }, body: { ...((opts.public || opts.private) && { public: !!opts.public }), ...(maxSizeMb !== undefined && { maxSizeMb }) }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, `Now ${line(res)}, limit ${res.maxSizeMb === null ? "none" : `${res.maxSizeMb} MiB`}.${res.attachments.length ? ` Apps attached to it get or lose their ${defaultBucketPrefix}_PUBLIC_URL from their next deploy.` : ""}`);
    });
  ctx.supportsDryRun(update);
  helpAfter(update, [`${nd} buckets update uploads --public`, `${nd} buckets update uploads --max-size 2000`, `${nd} buckets update uploads --no-limit`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.conflict],
    ["Public is all or nothing for the whole bucket, there is no listing, and private again closes it at once.", adminHelp].join("\n"));

  const rm = buckets.command("rm").description("Delete a bucket and every object in it")
    .argument("<name>", "the bucket's name or id")
    .option("--force", "delete even though apps are connected (their keys stop working at once)")
    .option("--yes", "do not ask first (a terminal asks you to type the name; with no terminal it never asks)")
    .action(async (name: string, opts: Flags) => {
      const params = { bucket: name };
      const client = ctx.client();
      const query = opts.force ? { force: true } : {};
      if (ctx.dryRun) return ctx.out.plan(await client.storageBucketsDelete({ params, query, dryRun: true, signal: ctx.signal }));
      if (needsPrompt(ctx, { yes: opts.yes, what: `the bucket ${name} and every object in it`, command: `buckets rm ${name}` })) {
        await confirmByName(ctx, { prompt: `Delete the bucket ${name} and ALL its objects? Type its name to confirm:`, accept: [name] });
      }
      const res = await client.storageBucketsDelete({ params, query, signal: ctx.signal });
      ctx.out.result(res, `Deleted ${name}: its objects and access keys are gone.`);
    });
  ctx.supportsDryRun(rm);
  helpAfter(rm, [`${nd} buckets rm uploads`, `${nd} buckets rm uploads --force --yes`, `${nd} buckets rm uploads --dry-run`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.conflict],
    ["Cannot be undone, and there is no copy unless a backup was made. Refused while apps are connected unless --force. A terminal asks you to type the name; with no terminal, or with --json, it never asks and needs --yes (without it: usage error, exit 2). The dry run names how many objects and how much data would be lost.", adminHelp].join("\n"));

  const attach = buckets.command("attach").description("Connect a bucket to an app in any project: an access key and the S3_* variables, from its next deploy")
    .argument("<name>", "the bucket's name or id")
    .requiredOption("--app <app>", "the app's id, or its slug with --project")
    .option("--as <prefix>", `what the variables start with (default ${defaultBucketPrefix}, giving ${defaultBucketPrefix}_ENDPOINT, ${defaultBucketPrefix}_BUCKET, ...)`)
    .option("--environments <list>", "production, preview or both, separated by a comma (default both)")
    .option("--not-secret", "inject the endpoint, region and bucket name as plain variables instead of secrets (the keys always are secrets)")
    .action(async (name: string, opts: Flags) => {
      const project = ctx.config.project;
      const envs = environments(opts.environments);
      const res = await ctx.client().storageBucketsAttach({
        params: { bucket: name }, body: { app: opts.app!, ...(project && { project }), ...(opts.as && { prefix: opts.as }), ...(envs && { environments: envs }), ...(opts.notSecret && { sensitive: false }) },
        dryRun: ctx.dryRun, signal: ctx.signal,
      });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, [`Connected ${res.bucket.name} to ${res.attachment.project}/${res.attachment.app}. It gets: ${res.variables.join(", ")}.`, res.note, "A preview of the app uses the same bucket as production."].join("\n"));
    });
  ctx.supportsDryRun(attach);
  helpAfter(attach, [`${nd} buckets attach uploads --app web --project shop`, `${nd} buckets attach media --app app_... --as MEDIA --environments production`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.conflict],
    [`The endpoint is the public one (https://s3.<your domain>), path style, region garage, so a URL the app signs works in a browser too. The \`AWS_*\` variables are added only with the default prefix and only when the app sets none of its own. A variable you set yourself wins. The bucket's CORS rule is set to the app's addresses. An app may have several buckets under different prefixes.`, adminHelp].join("\n"));

  const detach = buckets.command("detach").description("Delete the app's access key and take the variables away from its next deploy; the objects stay")
    .argument("<name>", "the bucket's name or id")
    .requiredOption("--app <app>", "the app's id, or its slug with --project")
    .action(async (name: string, opts: Flags) => {
      const project = ctx.config.project;
      const res = await ctx.client().storageBucketsDetach({ params: { bucket: name, app: opts.app! }, ...(project && { query: { project } }), dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, `Detached ${name} from ${opts.app}. ${res.note}`);
    });
  ctx.supportsDryRun(detach);
  helpAfter(detach, [`${nd} buckets detach uploads --app web --project shop`], [exitCodes.forbidden, exitCodes.notFound], `The running version of the app loses access at once, because its key is deleted. ${adminHelp}`);
}
