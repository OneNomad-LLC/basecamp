import { eq } from "drizzle-orm";
import type { ProtectionMode } from "@onenomad/schema/entities/protection";
import type { DbOrTx } from "../db/client.ts";
import { project } from "../db/schema.ts";
import { policyChanged } from "../gate/index.ts";
import type { Logger } from "../logger.ts";
import { gateAvailable } from "../proxy/caddy.ts";

// Deployment protection (task 10.2) keeps its list of protected addresses in the gate's memory (gate/protection.ts). An address that did not exist when it was read is
// open until it is read again, so whatever makes an address (a new app, a new preview, a verified or removed custom domain) of a project with protection on asks for that.

/** What a new project starts with (Q-27): previews protected by sign-in, as on Vercel, when this server can enforce it; off when it cannot. */
export const newProjectProtection = (): { protectionMode: ProtectionMode } => ({ protectionMode: gateAvailable() ? "previews" : "off" });

/**
 * The gate reads its policy again, when the project has protection on. A failure is logged and not thrown: the app, preview or domain exists either way, and `policyChanged`
 * has scheduled the read again (every few seconds, until one works), so a failed read does not leave the address open until the next change.
 */
export async function refreshProtection(db: DbOrTx, projectId: string, log?: Logger): Promise<void> {
  const [row] = await db.select({ mode: project.protectionMode }).from(project).where(eq(project.id, projectId));
  if (!row || row.mode === "off") return;
  try {
    await policyChanged();
  } catch (e) {
    log?.error({ err: e instanceof Error ? e.message : String(e), projectId }, "protection: the gate could not read its policy again");
  }
}
