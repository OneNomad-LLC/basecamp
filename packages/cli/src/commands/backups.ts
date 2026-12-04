import type { Backup, BackupSettings } from "@onenomad/schema/entities/backup";
import { backupDefaults } from "@onenomad/schema/entities/backup";
import type { Command } from "commander";
import { confirmByName, needsPrompt } from "../confirm.ts";
import { CliError, exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import { addPageFlags, loadPages, showPage, type PageFlags } from "../listing.ts";
import type { Context } from "../main.ts";

// Backups of the platform's database and of the Postgres databases (F17, F19): owner only. `camp db restore` is in db.ts.

interface Flags extends PageFlags {
  kind?: string; service?: string; status?: string; yes?: boolean;
  dailyAt?: string; keepDaily?: string; keepWeekly?: string;
  s3Endpoint?: string; s3Region?: string; s3Bucket?: string; s3AccessKey?: string; s3SecretStdin?: boolean; s3Prefix?: string; noS3?: boolean;
}

const ownerHelp = "Only the owner may use backups. For a token: the `deploy` scope, and `delete` to delete a backup.";
const size = (n: number | null): string => (n === null ? "-" : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} kB`);
const remote = (b: Backup): string => (b.remote.status === "none" ? "-" : b.remote.status);
const line = (b: Backup): string => `${b.id}  ${b.target}  ${b.status}${b.error ? ` (${b.error})` : ""}  ${b.startedAt}  ${size(b.sizeBytes)}${b.remote.status === "failed" ? `  off-server copy FAILED: ${b.remote.error}` : ""}`;

function whole(flag: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw usageError(`${flag} must be a whole number, not "${raw}".`, `For example ${flag} 7.`);
  return n;
}

async function readStdin(stream: NodeJS.ReadableStream): Promise<string> {
  let text = "";
  for await (const chunk of stream) text += String(chunk);
  return text.replace(/\r?\n$/, "");
}

function settingsText(s: BackupSettings): string {
  const o = s.offServer;
  return [
    `Daily at ${s.dailyAt} (server time). Keeps ${s.keepDaily} daily and ${s.keepWeekly} weekly backups of each target. Last daily run: ${s.lastDailyOn ?? "never"}.`,
    o ? `Off-server copy: ${o.endpoint}, bucket ${o.bucket}${o.prefix ? `, prefix ${o.prefix}` : ""}, region ${o.region}, key ${o.accessKeyId} (the secret is saved and never shown).` : `No off-server copy. Add one: \`${nd} backups settings --s3-endpoint <url> --s3-bucket <name> --s3-access-key <id> --s3-secret-stdin\`.`,
  ].join("\n");
}

export default function register(program: Command, ctx: Context): void {
  const backups = program.command("backups").description("Backups of the platform's database and every Postgres database: list, run, delete, schedule, off-server copy (owner only)");

  const list = backups.command("list").description("List backups, newest first")
    .option("--kind <kind>", "platform, service, buckets or sources")
    .option("--service <id>", "only this database's (svc_...)")
    .option("--status <status>", "running, succeeded or failed");
  addPageFlags(list).action(async (opts: Flags) => {
    if (opts.kind && !["platform", "service"].includes(opts.kind)) throw usageError(`--kind must be platform or service, not "${opts.kind}".`, `For example \`${nd} backups list --kind service\`.`);
    if (opts.status && !["running", "succeeded", "failed"].includes(opts.status)) throw usageError(`--status must be running, succeeded or failed, not "${opts.status}".`, `For example \`${nd} backups list --status failed\`.`);
    const client = ctx.client();
    const query = { ...(opts.kind && { kind: opts.kind as "platform" }), ...(opts.service && { service: opts.service }), ...(opts.status && { status: opts.status as "failed" }) };
    const page = await loadPages(opts, (q) => client.backupsList({ query: { ...q, ...query }, signal: ctx.signal }));
    showPage(ctx, page, [
      { header: "ID", value: (b) => b.id }, { header: "TARGET", value: (b) => b.target }, { header: "STATUS", value: (b) => b.status },
      { header: "WHEN", value: (b) => b.startedAt }, { header: "SIZE", value: (b) => size(b.sizeBytes) }, { header: "OFF-SERVER", value: remote },
    ], { empty: `No backups yet. Take one: \`${nd} backups run\``, command: "backups list" });
  });
  helpAfter(list, [`${nd} backups list`, `${nd} backups list --kind service --status failed`], [exitCodes.forbidden, exitCodes.validation], ownerHelp);

  const run = backups.command("run").description("Back up now: the platform's database and every Postgres database, or one")
    .argument("[target]", "`platform`, `buckets`, `sources`, or a database as project/database; leave out for all")
    .action(async (target: string | undefined) => {
      const res = await ctx.client().backupsRun({ body: { ...(target && { target }) }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, [...res.items.map((b) => `Started ${b.target}: ${b.id}`), `They finish in the background: \`${nd} backups get <id>\` says when (a few seconds for a small database).`].join("\n"));
    });
  ctx.supportsDryRun(run);
  helpAfter(run, [`${nd} backups run`, `${nd} backups run platform`, `${nd} backups run shop/main`], [exitCodes.forbidden, exitCodes.notFound],
    ["The platform's database and each Postgres database are also backed up every day at the time in `backups settings` (03:00 by default), without being asked. Redis services are not backed up.", ownerHelp].join("\n"));

  const get = backups.command("get").description("One backup: when, how big, where the file is, and whether the off-server copy worked")
    .argument("<id>", "the backup's id (bak_...)")
    .action(async (id: string) => {
      const b = await ctx.client().backupsGet({ params: { backup: id }, signal: ctx.signal });
      ctx.out.result(b, [line(b), b.location ? `File: ${b.location} (under the server's data folder)` : "No file.", b.remote.key ? `Off-server: ${b.remote.key}` : ""].filter(Boolean).join("\n"));
    });
  helpAfter(get, `${nd} backups get bak_...`, [exitCodes.forbidden, exitCodes.notFound], ownerHelp);

  const rm = backups.command("rm").description("Delete a backup's file and record (the off-server copy stays)")
    .argument("<id>", "the backup's id (bak_...)")
    .option("--yes", "do not ask first (with no terminal it never asks)")
    .action(async (id: string, opts: Flags) => {
      const params = { backup: id };
      if (ctx.dryRun) return ctx.out.plan(await ctx.client().backupsDelete({ params, dryRun: true, signal: ctx.signal }));
      if (needsPrompt(ctx, { yes: opts.yes, what: `the backup ${id}`, command: `backups rm ${id}` })) await confirmByName(ctx, { prompt: `Delete the backup ${id}? Type its id to confirm:`, accept: [id] });
      ctx.out.result(await ctx.client().backupsDelete({ params, signal: ctx.signal }), `Deleted ${id}. A copy in the off-server bucket, if there is one, is left there.`);
    });
  ctx.supportsDryRun(rm);
  helpAfter(rm, [`${nd} backups rm bak_... --yes`, `${nd} backups rm bak_... --dry-run`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.conflict], ownerHelp);

  const settings = backups.command("settings").description("Show or change when backups run, how many are kept, and the off-server S3 copy")
    .option("--daily-at <HH:MM>", "time of day, server time (default 03:00)")
    .option("--keep-daily <n>", `daily backups kept per target (default ${backupDefaults.keepDaily})`)
    .option("--keep-weekly <n>", `weekly backups kept per target, from the ones older than the dailies (default ${backupDefaults.keepWeekly})`)
    .option("--s3-endpoint <url>", "an S3-compatible endpoint, for example https://s3.eu-central-1.amazonaws.com")
    .option("--s3-region <region>", "its region (default us-east-1)")
    .option("--s3-bucket <name>", "the bucket")
    .option("--s3-access-key <id>", "the access key id")
    .option("--s3-secret-stdin", "read the secret access key from standard input (it is never a flag, so it stays out of shell history and process lists)")
    .option("--s3-prefix <prefix>", "put every object under this prefix, for example nomad/server-one")
    .option("--no-s3", "remove the off-server copy")
    .action(async (opts: Flags & { s3?: boolean }) => {
      const client = ctx.client();
      const any = [opts.dailyAt, opts.keepDaily, opts.keepWeekly, opts.s3Endpoint, opts.s3Region, opts.s3Bucket, opts.s3AccessKey, opts.s3Prefix].some((v) => v !== undefined) || opts.s3SecretStdin || opts.s3 === false;
      if (!any) {
        const s = await client.backupsSettingsGet({ signal: ctx.signal });
        return ctx.out.result(s, settingsText(s));
      }
      const wantsS3 = [opts.s3Endpoint, opts.s3Region, opts.s3Bucket, opts.s3AccessKey, opts.s3Prefix].some((v) => v !== undefined) || opts.s3SecretStdin;
      if (opts.s3 === false && wantsS3) throw usageError("--no-s3 removes the off-server copy, so it cannot go with the --s3-... flags.", "Use one or the other.");
      const current = wantsS3 ? (await client.backupsSettingsGet({ signal: ctx.signal })).offServer : null;
      let offServer: Record<string, unknown> | null | undefined;
      if (opts.s3 === false) offServer = null;
      else if (wantsS3) {
        const endpoint = opts.s3Endpoint ?? current?.endpoint, bucket = opts.s3Bucket ?? current?.bucket, accessKeyId = opts.s3AccessKey ?? current?.accessKeyId;
        if (!endpoint || !bucket || !accessKeyId) throw usageError("An off-server copy needs an endpoint, a bucket and an access key.", `Give --s3-endpoint, --s3-bucket and --s3-access-key, and the secret with --s3-secret-stdin.`);
        const secretAccessKey = opts.s3SecretStdin ? await readStdin(ctx.io.stdin) : undefined;
        if (opts.s3SecretStdin && !secretAccessKey) throw usageError("Nothing was read from standard input for the secret key.", "Pipe it in: `printf '%s' \"$SECRET\" | camp backups settings ... --s3-secret-stdin`.");
        offServer = { endpoint, bucket, accessKeyId, region: opts.s3Region ?? current?.region ?? "us-east-1", prefix: opts.s3Prefix ?? current?.prefix ?? "", ...(secretAccessKey && { secretAccessKey }) };
      }
      const body = { ...(opts.dailyAt && { dailyAt: opts.dailyAt }), ...(opts.keepDaily !== undefined && { keepDaily: whole("--keep-daily", opts.keepDaily)! }), ...(opts.keepWeekly !== undefined && { keepWeekly: whole("--keep-weekly", opts.keepWeekly)! }), ...(offServer !== undefined && { offServer }) };
      const res = await client.backupsSettingsUpdate({ body: body as never, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, [settingsText(res), ...(res.offServer ? [`Check it works: \`${nd} backups test-target\`.`] : [])].join("\n"));
    });
  ctx.supportsDryRun(settings);
  helpAfter(settings, [`${nd} backups settings`, `${nd} backups settings --daily-at 04:30 --keep-daily 14`, `printf '%s' "$SECRET" | ${nd} backups settings --s3-endpoint https://s3.example.com --s3-bucket my-backups --s3-access-key AKIA... --s3-secret-stdin`, `${nd} backups settings --no-s3`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.validation], ["With no flags it shows the settings. The secret key is saved encrypted and never shown again; leave --s3-secret-stdin out to keep the saved one.", ownerHelp].join("\n"));

  const test = backups.command("test-target").description("Write a small object to the off-server bucket and delete it again, to check the settings work")
    .action(async () => {
      const res = await ctx.client().backupsTestTarget({ dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      if (!res.ok) throw new CliError({ code: "operation_failed", message: `The off-server bucket did not accept the test: ${res.error}`, hint: `Check the endpoint, region, bucket and keys with \`${nd} backups settings\`, then run this again.`, exitCode: exitCodes.operationFailed });
      ctx.out.result(res, "The off-server bucket accepted a test object, and it was deleted again.");
    });
  ctx.supportsDryRun(test);
  helpAfter(test, `${nd} backups test-target`, [exitCodes.forbidden, exitCodes.conflict, exitCodes.operationFailed], ownerHelp);
}
