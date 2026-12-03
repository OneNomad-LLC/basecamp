import { randomBytes } from "node:crypto";
import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import { ApiException, apiError } from "@nomad-deploy/schema/errors";
import { idPrefixes, newId } from "@nomad-deploy/schema/ids";
import { recordAudit } from "../audit.ts";
import { sessionPrincipal } from "./authorize.ts";
import { hashSecret } from "./hash.ts";
import type { Db, DbOrTx } from "../db/client.ts";
import { organisation, server, setupLink, user } from "../db/schema.ts";
import { assertPasswordPolicy, hashPassword } from "./password.ts";
import { bareHost } from "../proxy/address.ts";
import { createSession } from "./sessions.ts";

// An owner may not open the link for a while after an install (a script run, then a coffee, then
// a handover), so a few minutes is too short; a link that never expires is a standing risk on a
// public server. 24 hours, and the install script or `nd-admin` prints a fresh one any time.
export const SETUP_LINK_LIFETIME_MS = 24 * 60 * 60 * 1000;

export const PLACEHOLDER_ORGANISATION_NAME = "My organisation";

const invalidLink = () => new ApiException(apiError("setup_link_invalid"));

/** The install has exactly one organisation. Creates it with a placeholder name on first call. */
export async function ensureOrganisation(db: DbOrTx) {
  return db.transaction(async (tx) => {
    // Serialises concurrent first calls; the table has no unique key that could do it.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('nomad.ensure_organisation'))`);
    const [existing] = await tx.select().from(organisation)
      .orderBy(asc(organisation.createdAt), asc(organisation.id)).limit(1);
    if (existing) return existing;
    const [row] = await tx.insert(organisation)
      .values({ id: newId(idPrefixes.organisation), name: PLACEHOLDER_ORGANISATION_NAME }).returning();
    return row!;
  });
}

async function hasOwner(db: DbOrTx, organisationId: string): Promise<boolean> {
  const [row] = await db.select({ id: user.id }).from(user)
    .where(and(eq(user.organisationId, organisationId), eq(user.isOwner, true))).limit(1);
  return !!row;
}

/**
 * Returns the raw token once; only its hash is stored. Any earlier unused link for the
 * organisation stops working, so there is one live link at a time. Refuses once an owner exists.
 * Not covered here: recovering a lost owner password.
 */
export async function createSetupLink(
  db: DbOrTx,
  input: { organisationId: string; createdFrom: "api" | "server" },
): Promise<{ token: string; id: string; expiresAt: Date }> {
  return db.transaction(async (tx) => {
    if (await hasOwner(tx, input.organisationId)) {
      throw new ApiException(apiError("conflict", { reason: "setup_finished" }, {
        message: "Setup is already finished: this server has an owner.",
        hint: "Sign in as the owner. A lost owner password cannot be reset with a setup link.",
      }));
    }
    const now = new Date();
    await tx.update(setupLink).set({ expiresAt: now }).where(and(
      eq(setupLink.organisationId, input.organisationId), isNull(setupLink.usedAt), gt(setupLink.expiresAt, now),
    ));
    const token = randomBytes(32).toString("base64url");
    const id = newId(idPrefixes.setupLink);
    const expiresAt = new Date(now.getTime() + SETUP_LINK_LIFETIME_MS);
    await tx.insert(setupLink).values({
      id, organisationId: input.organisationId, tokenHash: hashSecret(token),
      createdFrom: input.createdFrom, createdAt: now, expiresAt,
    });
    return { token, id, expiresAt };
  });
}

/** `needed` is true until the organisation has an owner. `hasLiveLink` says whether a usable link exists now. */
export async function getSetupStatus(db: DbOrTx): Promise<{ needed: boolean; hasLiveLink: boolean }> {
  const [org] = await db.select().from(organisation)
    .orderBy(asc(organisation.createdAt), asc(organisation.id)).limit(1);
  if (!org) return { needed: true, hasLiveLink: false };
  if (await hasOwner(db, org.id)) return { needed: false, hasLiveLink: false };
  const [live] = await db.select({ id: setupLink.id }).from(setupLink).where(and(
    eq(setupLink.organisationId, org.id), isNull(setupLink.usedAt), gt(setupLink.expiresAt, new Date()),
  )).limit(1);
  return { needed: true, hasLiveLink: !!live };
}

/**
 * What the server's own record holds, from how it is installed. IP mode: the address is the public URL's host and there is no
 * domain. Domain mode: the address is this machine's IPv4 address when the installer gave it (else the domain) and
 * `wildcardDomain` is the domain, which every app address sits one label below. App addresses are made from this record only.
 */
export function serverRecordFor(config: { publicBaseUrl: string; serverIp?: string | null; appsDomain?: string | null }): { address: string; wildcardDomain: string | null } {
  return { address: config.serverIp ?? bareHost(new URL(config.publicBaseUrl).hostname), wildcardDomain: config.appsDomain ?? null };
}

/** At every start: a re-run of the installer with another public URL changes the record of a server that is already set up. */
export async function syncServerRecord(db: DbOrTx, record: ReturnType<typeof serverRecordFor>): Promise<void> {
  await db.update(server).set(record);
}

/**
 * One transaction: spend the link, create the owner and this machine's server record, sign the
 * owner in. Any failure rolls back, including the spending of the link. A bad, used or expired
 * link gives the same setup_link_invalid so the response does not say which.
 */
export async function completeSetup(
  db: Db,
  input: { rawToken: string; email: string; password: string; serverAddress: string; wildcardDomain?: string | null; organisationName?: string | undefined; ip?: string },
) {
  return db.transaction(async (tx) => {
    assertPasswordPolicy(input.password);
    const now = new Date();
    // Succeeds only for an unused, unexpired link; a concurrent second request waits on the row
    // lock, then sees usedAt set and matches nothing.
    const [link] = await tx.update(setupLink).set({ usedAt: now }).where(and(
      eq(setupLink.tokenHash, hashSecret(input.rawToken)), isNull(setupLink.usedAt), gt(setupLink.expiresAt, now),
    )).returning();
    if (!link) throw invalidLink();
    if (await hasOwner(tx, link.organisationId)) throw invalidLink();

    // The organisation exists since the link was made, with the placeholder name. A blank name leaves that in place.
    const name = input.organisationName?.trim();
    if (name) await tx.update(organisation).set({ name: name.slice(0, 100) }).where(eq(organisation.id, link.organisationId));

    const [owner] = await tx.insert(user).values({
      id: newId(idPrefixes.user), organisationId: link.organisationId, email: input.email.trim().toLowerCase(),
      passwordHash: await hashPassword(input.password), isOwner: true,
    }).returning();
    const [existingServer] = await tx.select({ id: server.id }).from(server)
      .where(eq(server.organisationId, link.organisationId)).limit(1);
    if (!existingServer) {
      await tx.insert(server).values({
        id: newId(idPrefixes.server), organisationId: link.organisationId, address: input.serverAddress,
        wildcardDomain: input.wildcardDomain ?? null,
      });
    }
    const { token: sessionToken, expiresAt } = await createSession(tx, { userId: owner!.id, organisationId: link.organisationId });
    // Same transaction: if the audit row cannot be written, the link is not spent and there is no owner.
    await recordAudit(tx, {
      by: sessionPrincipal({ userId: owner!.id, organisationId: owner!.organisationId, isOwner: true }),
      action: "auth.setup", target: { type: "user", id: owner!.id }, organisationId: owner!.organisationId, ip: input.ip ?? null,
    });
    return { user: owner!, sessionToken, expiresAt };
  });
}
