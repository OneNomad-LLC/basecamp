import { bucketLimits, defaultBucketPrefix, type Bucket } from "@onenomad/schema/entities/bucket";
import type { Command } from "commander";
import { confirmByName, needsPrompt } from "../confirm.ts";
import { exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import type { Context } from "../main.ts";
import { renderTable } from "../output.ts";
import { resolveProject } from "../resolve.ts";

// Buckets of a project: S3-compatible object storage an app is attached to. `camp buckets create` makes one, `attach` gives an app an access key and
// the S3_* variables from its next deploy, `get` shows the address a browser or a script uses.

interface Flags {
  public?: boolean;
  private?: boolean;
  maxSize?: string;
  noLimit?: boolean;
  app?: string;
  as?: string;
  force?: boolean;
  yes?: boolean;
}

const projectHelp = "The project comes from --project, then CAMP_PROJECT.";
const adminHelp = `${projectHelp} Creating, changing and deleting need a project admin (or the owner); attaching and detaching need a developer. For a token: the \`deploy\` scope, and \`delete\` to delete.`;

function sizeMb(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > bucketLimits.maxSizeMbMax) throw usageError(`--max-size must be a whole number of MiB, at least 1, not "${raw}".`, "For example --max-size 500 for half a GiB.");
  return n;
}

const line = (b: Bucket) => `${b.name} (${b.public ? "public" : "private"}): ${b.status}${b.statusReason ? `, ${b.statusReason}` : ""}`;

export default function register(program: Command, ctx: Context): void {
  const buckets = program.command("buckets").description("Buckets of a project: file storage with an S3 API, attached to apps");

  const list = buckets.command("list").description("List the project's buckets with their status and the apps they are attached to")
    .action(async () => {
      const project = await resolveProject(ctx);
      const res = await ctx.client().bucketsList({ params: { project }, signal: ctx.signal });
      if (res.items.length === 0) return ctx.out.result(res, `No buckets. Make one: \`${nd} buckets create uploads\``);
      ctx.out.result(res, renderTable(["NAME", "ACCESS", "STATUS", "LIMIT", "ATTACHED TO"], res.items.map((b) => [
        b.name, b.public ? "public" : "private", b.status, b.maxSizeMb === null ? "none" : `${b.maxSizeMb} MiB`, b.attachments.map((a) => `${a.app} (${a.prefix}_*)`).join(", ") || "-",
      ]), ctx.out.style));
    });
  helpAfter(list, [`${nd} buckets list`, `${nd} buckets list --json`], [exitCodes.forbidden, exitCodes.notFound], projectHelp);

  const create = buckets.command("create").description("Create a bucket: private unless --public, reachable with access keys or signed URLs")
    .argument("<name>", "lowercase letters, digits and dashes; unique in the project")
    .option("--public", "make every object readable by anyone at its public address")
    .option("--max-size <mib>", "the most it may hold, in MiB (default: no limit)")
    .action(async (name: string, opts: Flags) => {
      const maxSizeMb = sizeMb(opts.maxSize);
      const project = await resolveProject(ctx);
      const res = await ctx.client().bucketsCreate({ params: { project }, body: { name, ...(opts.public && { public: true }), ...(maxSizeMb !== undefined && { maxSizeMb }) }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, [`Creating ${line(res)}. The server's first bucket also starts the storage, so allow a minute; \`${nd} buckets get ${res.name}\` says when it is running.`, `Give an app access: \`${nd} buckets attach ${res.name} --app <app>\`, then deploy the app again.`].join("\n"));
    });
  ctx.supportsDryRun(create);
  helpAfter(create, [`${nd} buckets create uploads`, `${nd} buckets create assets --public --max-size 500`, `${nd} buckets create uploads --dry-run`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.conflict],
    ["It is created in the background (`creating`, then `running`; `failed` says why). A public bucket's objects can be read by anyone who knows their address.", adminHelp].join("\n"));

  const get = buckets.command("get").description("One bucket: status, endpoint, region, what it holds, the apps it is attached to and, if you may read secrets, their access keys")
    .argument("<name>", "the bucket's name or id")
    .action(async (name: string) => {
      const project = await resolveProject(ctx);
      const res = await ctx.client().bucketsGet({ params: { project, bucket: name }, signal: ctx.signal });
      const a = res.access;
      ctx.out.result(res, [
        line(res), `Limit ${res.maxSizeMb === null ? "none" : `${res.maxSizeMb} MiB`}. ${a.usage ? `Holds ${a.usage.objects} object(s), ${(a.usage.bytes / 1024 / 1024).toFixed(1)} MiB.` : "What it holds is not known right now."}`,
        `Attached to: ${res.attachments.map((x) => `${x.app} as ${x.prefix}_*`).join(", ") || "nothing"}.`,
        `Endpoint (path style): ${a.endpoint ?? "none: the server has no address a name can be made from"}`, `Region: ${a.region}`, `Bucket name there: ${a.bucket}`,
        ...(a.publicUrl ? [`Public address (anyone can read): ${a.publicUrl}/<key>`] : []),
        res.credentials ? `Access keys:\n${res.credentials.map((c) => `  ${c.app}: ${c.accessKeyId} / ${c.secretAccessKey}`).join("\n") || "  none: attach an app to make one"}` : "The access keys are for the owner, a project admin, or a token with `secrets:read`.",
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
      const project = await resolveProject(ctx);
      const res = await ctx.client().bucketsUpdate({ params: { project, bucket: name }, body: { ...((opts.public || opts.private) && { public: !!opts.public }), ...(maxSizeMb !== undefined && { maxSizeMb }) }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, `Now ${line(res)}, limit ${res.maxSizeMb === null ? "none" : `${res.maxSizeMb} MiB`}.${res.attachments.length ? ` Apps attached to it get or lose their ${defaultBucketPrefix}_PUBLIC_URL from their next deploy.` : ""}`);
    });
  ctx.supportsDryRun(update);
  helpAfter(update, [`${nd} buckets update uploads --public`, `${nd} buckets update uploads --max-size 2000`, `${nd} buckets update uploads --no-limit`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.conflict],
    ["Public is all or nothing for the whole bucket, there is no listing, and private again closes it at once.", adminHelp].join("\n"));

  const rm = buckets.command("rm").description("Delete a bucket and every object in it")
    .argument("<name>", "the bucket's name or id")
    .option("--force", "delete even though apps are attached (their keys stop working at once)")
    .option("--yes", "do not ask first (a terminal asks you to type the name; with no terminal it never asks)")
    .action(async (name: string, opts: Flags) => {
      const project = await resolveProject(ctx);
      const params = { project, bucket: name };
      const client = ctx.client();
      const query = opts.force ? { force: true } : {};
      if (ctx.dryRun) return ctx.out.plan(await client.bucketsDelete({ params, query, dryRun: true, signal: ctx.signal }));
      if (needsPrompt(ctx, { yes: opts.yes, what: `the bucket ${name} and every object in it`, command: `buckets rm ${name}` })) {
        await confirmByName(ctx, { prompt: `Delete the bucket ${name} and ALL its objects? Type its name to confirm:`, accept: [name] });
      }
      const res = await client.bucketsDelete({ params, query, signal: ctx.signal });
      ctx.out.result(res, `Deleted ${name}: its objects and access keys are gone.`);
    });
  ctx.supportsDryRun(rm);
  helpAfter(rm, [`${nd} buckets rm uploads`, `${nd} buckets rm uploads --force --yes`, `${nd} buckets rm uploads --dry-run`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.conflict],
    ["Cannot be undone, and there is no copy unless a backup was made. Refused while apps are attached unless --force. A terminal asks you to type the name; with no terminal, or with --json, it never asks and needs --yes (without it: usage error, exit 2). The dry run names how many objects and how much data would be lost.", adminHelp].join("\n"));

  const attach = buckets.command("attach").description("Give an app an access key and the S3_* variables for a bucket, from its next deploy")
    .argument("<name>", "the bucket's name or id")
    .requiredOption("--app <app>", "the app's slug or id, in the same project")
    .option("--as <prefix>", `what the variables start with (default ${defaultBucketPrefix}, giving ${defaultBucketPrefix}_ENDPOINT, ${defaultBucketPrefix}_BUCKET, ...)`)
    .action(async (name: string, opts: Flags) => {
      const project = await resolveProject(ctx);
      const res = await ctx.client().bucketsAttach({ params: { project, bucket: name }, body: { app: opts.app!, ...(opts.as && { prefix: opts.as }) }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, [`Attached ${res.bucket.name} to ${res.attachment.app}. It gets: ${res.variables.join(", ")}.`, res.note, "A preview of the app uses the same bucket as production."].join("\n"));
    });
  ctx.supportsDryRun(attach);
  helpAfter(attach, [`${nd} buckets attach uploads --app web`, `${nd} buckets attach media --app web --as MEDIA`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.conflict],
    [`The endpoint is the public one (https://s3.<your domain>), path style, region garage, so a URL the app signs works in a browser too. The \`AWS_*\` variables are added only with the default prefix and only when the app sets none of its own. A variable you set yourself wins. The bucket's CORS rule is set to the app's addresses. An app may have several buckets under different prefixes.`, adminHelp].join("\n"));

  const detach = buckets.command("detach").description("Delete the app's access key and take the variables away from its next deploy; the objects stay")
    .argument("<name>", "the bucket's name or id")
    .requiredOption("--app <app>", "the app's slug or id")
    .action(async (name: string, opts: Flags) => {
      const project = await resolveProject(ctx);
      const res = await ctx.client().bucketsDetach({ params: { project, bucket: name, app: opts.app! }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, `Detached ${name} from ${opts.app}. ${res.note}`);
    });
  ctx.supportsDryRun(detach);
  helpAfter(detach, [`${nd} buckets detach uploads --app web`], [exitCodes.forbidden, exitCodes.notFound], `The running version of the app loses access at once, because its key is deleted. ${adminHelp}`);
}
