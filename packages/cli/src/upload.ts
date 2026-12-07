import { createReadStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SourceUpload } from "@onenomad/schema/routes/uploads";
import { envNames } from "./config.ts";
import { nd } from "./help.ts";
import type { Context } from "./main.ts";
import { assertFits, secretsFlag, size, writeArchive, type PackPlan } from "./pack.ts";

// The steps `camp deploy` and `camp mcp`'s deploy_folder share: say what the packer left out, then pack and upload.
// Everything is reported through ctx.out (stderr), so it is safe while `camp mcp` owns stdout.

/** Say, on stderr, what the packer left out that a person might not expect. */
export function reportPlan(ctx: Context, plan: PackPlan): void {
  const secrets = plan.leftOut.filter((l) => l.secret);
  if (secrets.length) {
    const names = secrets.slice(0, 8).map((l) => l.path).join(", ");
    ctx.out.info(`Did not upload ${secrets.length} file${secrets.length === 1 ? "" : "s"} that may hold secrets (${names}${secrets.length > 8 ? ", ..." : ""}): an uploaded secret is a leaked secret. ${secretsFlag} sends them anyway; \`${nd} deploy --dry-run --verbose\` says why each was left out. A build that needs one (a private registry login in .npmrc) needs ${secretsFlag}.`);
  }
  const logins = plan.leftOut.filter((l) => !l.secret && l.rule.includes("saved login"));
  if (logins.length) {
    ctx.out.warn(`Did not upload ${logins.map((l) => l.path).join(", ")}: it holds a saved login of ${nd}, and that is never uploaded. Keep the config folder (${envNames.configDir}) outside the app folder.`);
  }
  if (plan.skipped.length) {
    const names = plan.skipped.slice(0, 5).map((s) => s.path).join(", ");
    ctx.out.warn(`Skipped ${plan.skipped.length} entr${plan.skipped.length === 1 ? "y" : "ies"} that cannot be uploaded (${names}${plan.skipped.length > 5 ? ", ..." : ""}). Symbolic links are never followed or sent; copy the file in if the app needs it. \`${nd} deploy --dry-run --verbose\` lists them all.`);
  }
}

/** Check the plan fits, pack it and upload it to the app. The scratch archive is removed whatever happens. */
export async function packAndUpload(ctx: Context, target: { project: string; appId: string; plan: PackPlan }): Promise<SourceUpload> {
  const { project, appId, plan } = target;
  assertFits(plan);
  ctx.out.info(`Packing ${plan.files.length} file${plan.files.length === 1 ? "" : "s"} (${size(plan.totalBytes)}) ...`);
  const work = await mkdtemp(join(tmpdir(), `${nd}-deploy-`));
  try {
    const archive = join(work, "source.tar.gz");
    const { sizeBytes } = await writeArchive(plan, archive, ctx.signal);
    ctx.out.info(`Uploading ${size(sizeBytes)} ...`);
    return await ctx.client().uploadsCreate({ params: { project, app: appId }, body: { file: createReadStream(archive), filename: "source.tar.gz" }, signal: ctx.signal });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
