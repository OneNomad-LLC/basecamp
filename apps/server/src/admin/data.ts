import { readFileSync, writeFileSync } from "node:fs";
import { asc, eq } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { brand } from "@onenomad/schema/brand";
import { recordAudit, serverOrigin } from "../audit.ts";
import type { Db } from "../db/client.ts";
import { backupSetting, organisation, user } from "../db/schema.ts";
import type { Settings } from "../http/env.ts";
import { ENVELOPE_NAME, encryptKey, keyToText, MIN_PASSPHRASE, readKeyInput } from "../backups/keyfile.ts";
import { formatReport, parseS3Uri, restoreServer, RestoreRefused, type RestoreReport } from "../backups/restore.ts";
import { keyOf, s3Delete, s3GetBuffer, type S3Target } from "../backups/s3.ts";
import { s3TargetOf, loadSettings } from "../backups/run.ts";

// The admin commands about the install key and about restoring a whole server (task 6.6). They run in the server container like the others, and need no sign-in
// for the same reason: whoever can run them controls the machine.

const refuse = (message: string, hint: string) => new ApiException(apiError("validation_failed", { reason: "invalid_request" }, { message, hint }));

export const KEY_EXPORT_WARNING = `WARNING: this is the key that opens every secret ${brand.productName} stores (variables, database passwords, the off-server bucket's secret).
Anyone who has it and a copy of the database can read them all. Keep it OFF this server: in a password manager or another safe place.
Without it, a backup cannot be restored (the secrets stay unreadable), and it cannot be made again.`;

/** Prints the key as base64 text, or writes it to `out` (mode 600, never over an existing file). */
export function keyExport(settings: Pick<Settings, "keyFile">, out?: string): { text: string; wrote: string | null } {
  const text = keyToText(readFileSync(settings.keyFile));
  if (out) {
    try { writeFileSync(out, text, { mode: 0o600, flag: "wx" }); } catch (e) {
      throw refuse(`Could not write ${out}: ${(e as NodeJS.ErrnoException).code === "EEXIST" ? "the file exists" : (e as Error).message}.`, "Give a path that does not exist yet, inside the container (for example under /var/lib/nomad), or leave --out out and redirect the output on the host.");
    }
  }
  return { text, wrote: out ?? null };
}

async function orgAndOwner(db: Db) {
  const [org] = await db.select().from(organisation).orderBy(asc(organisation.createdAt), asc(organisation.id)).limit(1);
  const [owner] = org ? await db.select().from(user).where(eq(user.organisationId, org.id)).limit(1) : [];
  if (!org || !owner) throw refuse("Setup is not complete: there is no organisation and owner yet.", "Finish setup first (`camp-admin setup-link`).");
  return { org, owner };
}

export const OFFSITE_WARNING = `WARNING: the off-server backup will now also hold the install key, locked with your passphrase. That is the one copy that is not
"the key kept only by you": anyone who gets that bucket AND guesses the passphrase can read every secret on this server. Use a long passphrase,
keep it somewhere that is not this server, and know that losing it loses this copy (your own exported key still works).`;

/** Turns the passphrase-locked copy of the key in the off-server backup on (with `passphrase`) or off (null). The passphrase is not stored: only the locked copy. */
export async function keyOffsite(db: Db, settings: Pick<Settings, "keyFile">, passphrase: string | null): Promise<string> {
  const { org, owner } = await orgAndOwner(db);
  const key = readFileSync(settings.keyFile);
  let envelope: string | null = null;
  if (passphrase !== null) {
    if (passphrase.length < MIN_PASSPHRASE) throw refuse(`The passphrase is too short: use at least ${MIN_PASSPHRASE} characters.`, "Pipe it in: printf '%s\\n' \"$PASSPHRASE\" | camp-admin key offsite enable --passphrase-stdin");
    envelope = encryptKey(key, passphrase);
  }
  await db.insert(backupSetting).values({ organisationId: org.id, keyEnvelope: envelope })
    .onConflictDoUpdate({ target: backupSetting.organisationId, set: { keyEnvelope: envelope, updatedAt: new Date() } });
  await recordAudit(db, { by: serverOrigin(org.id, owner.id), action: "backup.settings", target: { type: "backup_settings", id: org.id }, organisationId: org.id, detail: { keyOffServer: envelope !== null } });
  const target = s3TargetOf(await loadSettings(db, org.id), key);
  if (envelope === null) {
    if (target) await s3Delete(target, keyOf(target, ENVELOPE_NAME)).catch(() => undefined); // best effort: the setting is already off
    return "The locked copy of the key will not be uploaded any more, and was removed from the off-server bucket if it could be reached.";
  }
  return `${OFFSITE_WARNING}\n${target ? "It is uploaded with the next backup of the platform's database." : "There is no off-server target yet: set one (`camp backups settings`) and the copy goes up with the next backup."}`;
}

export interface RestoreArgs {
  from: string;
  keyFile?: string;
  force: boolean;
  s3?: { endpoint: string; region: string; accessKeyId: string; secret: string };
  passphrase?: string;
}

/** Runs the whole-server restore with what the command line gave. */
export async function restoreCommand(db: Db, settings: Settings, a: RestoreArgs, log: (line: string) => void): Promise<{ report: RestoreReport; text: string }> {
  let target: S3Target | null = null;
  if (a.from.startsWith("s3://")) {
    if (!a.s3) throw refuse("An s3:// source needs --s3-endpoint, --s3-access-key-id and the secret key on standard input.", "Example: printf '%s\\n' \"$SECRET\" | camp-admin restore --from s3://my-bucket/nomad --s3-endpoint https://... --s3-access-key-id ... --key-file ...");
    target = { endpoint: a.s3.endpoint, region: a.s3.region, bucket: parseS3Uri(a.from).bucket, accessKeyId: a.s3.accessKeyId, secretAccessKey: a.s3.secret, prefix: parseS3Uri(a.from).prefix };
  }
  let key: Buffer;
  try {
    if (a.keyFile) key = readKeyInput(readFileSync(a.keyFile), a.passphrase);
    else if (target && a.passphrase) {
      const copy = await s3GetBuffer(target, keyOf(target, ENVELOPE_NAME));
      if (!copy) throw new Error("The off-server copy holds no locked key copy (it was never turned on).");
      key = readKeyInput(copy, a.passphrase);
    } else throw new Error("The key file is needed: give --key-file <path> (the file you exported, or the locked copy with --passphrase-stdin).");
  } catch (e) {
    throw refuse(e instanceof Error ? e.message : String(e), "The key file is the one thing a backup cannot carry: see the guide's backup section.");
  }
  try {
    const report = await restoreServer({
      db, databaseUrl: settings.databaseUrl, dataDir: settings.dataDir, keyFile: settings.keyFile, appsNetwork: settings.appsNetwork, publicBaseUrl: settings.publicBaseUrl,
      serverIp: settings.serverIp, appsDomain: settings.appsDomain, githubWebUrl: settings.githubWebUrl, githubApiUrl: settings.githubApiUrl,
      version: (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version,
    }, { source: target ? { s3: target } : { dir: a.from }, key, force: a.force }, log);
    return { report, text: formatReport(report) };
  } catch (e) {
    if (e instanceof RestoreRefused) throw refuse(e.message, "Nothing was changed.");
    const report = (e as { report?: RestoreReport }).report;
    throw refuse(`The restore failed: ${e instanceof Error ? e.message : String(e)}${report?.warnings.length ? ` (${report.warnings.join(" ")})` : ""}`, "Fix what it says and run the command again (with --force once the platform database was replaced).");
  }
}

