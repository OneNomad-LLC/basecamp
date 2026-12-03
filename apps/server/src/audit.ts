import { and, desc, eq, lt, or, type SQL } from "drizzle-orm";
import { ApiException, apiError } from "@nomad-deploy/schema/errors";
import { idPrefixes, newId } from "@nomad-deploy/schema/ids";
import type { AuditEvent } from "@nomad-deploy/schema/entities/audit-event";
import type { OperationId } from "@nomad-deploy/schema/routes/registry";
import type { Principal } from "./auth/authorize.ts";
import type { DbOrTx } from "./db/client.ts";
import { auditEvent } from "./db/schema.ts";

// Audit recording (F23). Insert and read only: the table is append-only at the database level (task 1.6),
// and this file has no update or delete path on purpose.

export const auditActions = [
  "auth.setup", "auth.sign_in", "auth.sign_in_failed", "auth.sign_out", "cli_login.approve", "setup_link.create",
  "token.create", "token.revoke",
  "project.create", "project.update", "project.delete",
  "app.create", "app.update", "app.delete",
  "upload.create",
  "deployment.create", "deployment.cancel", "deployment.rollback",
] as const;
export type AuditAction = (typeof auditActions)[number];

/**
 * The action each route records, by operation id. Typed over every operation id, so a route added to the
 * registry without a line here fails typecheck. `null` means nothing is recorded: reads, and the two
 * public CLI-login steps that have no signed-in person yet (the approval is the audited step).
 * `setup_link.create` has no route: only the server-only admin command makes setup links. `auth.sign_in_failed` is the
 * failed attempt of `authSignIn` (one route, two outcomes): the sign-in handler records it.
 */
export const routeAuditAction: Record<OperationId, AuditAction | null> = {
  health: null,
  authSetup: "auth.setup",
  authSignIn: "auth.sign_in",
  authSignOut: "auth.sign_out",
  authMe: null,
  cliLoginStart: null,
  cliLoginLookup: null,
  cliLoginApprove: "cli_login.approve",
  cliLoginPoll: null,
  tokensCreate: "token.create",
  tokensList: null,
  tokensRevoke: "token.revoke",
  projectsCreate: "project.create",
  projectsList: null,
  projectsGet: null,
  projectsUpdate: "project.update",
  projectsDelete: "project.delete",
  appsCreate: "app.create",
  appsList: null,
  appsGet: null,
  appsUpdate: "app.update",
  appsDelete: "app.delete",
  uploadsCreate: "upload.create",
  deploymentsCreate: "deployment.create",
  deploymentsList: null,
  deploymentsGet: null,
  deploymentsCancel: "deployment.cancel",
  deploymentLogs: null,
  deploymentLogStream: null,
  runtimeLogs: null,
  runtimeLogStream: null,
  rollback: "deployment.rollback",
};

/** The server-only admin command: no session or token, so it names the organisation's owner. Recorded with origin "server". */
export interface ServerOrigin {
  kind: "server";
  organisationId: string;
  /** The organisation's owner: the table needs a responsible user. */
  userId: string;
}

/** Nobody signed in: a failed sign-in. It has no user id. */
export interface Anonymous {
  kind: "anonymous";
  organisationId: string;
  userId: null;
}

export interface AuditInput {
  /** The request's principal, `serverOrigin(...)` for the admin command, or `anonymous` for a failed sign-in. */
  by: Principal | ServerOrigin | Anonymous;
  action: AuditAction;
  target: { type: string; id: string };
  /** The organisation of the row being changed. Must be the actor's own. */
  organisationId: string;
  projectId?: string | null;
  /** Small JSON of what changed. Never put secrets here; secret-looking keys are dropped anyway. */
  detail?: Record<string, unknown>;
  ip?: string | null;
}

export const anonymous = (organisationId: string): Anonymous => ({ kind: "anonymous", organisationId, userId: null });

export const serverOrigin = (organisationId: string, ownerUserId: string): ServerOrigin =>
  ({ kind: "server", organisationId, userId: ownerUserId });

// Keys that look like secrets. Ids that merely mention one (tokenId, keyId, token_ids) are kept.
const SECRET_KEY = /pass|secret|token|key|hash|credential|authorization|cookie|signature|bearer/i;
const ID_KEY = /[a-z]Ids?$|_ids?$/;
const looksSecret = (k: string) => SECRET_KEY.test(k) && !ID_KEY.test(k);

/** Drops secret-looking keys at any depth, through arrays too. Returns a copy. */
export function stripSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSecrets);
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value).filter(([k]) => !looksSecret(k)).map(([k, v]) => [k, stripSecrets(v)]),
    );
  }
  return value;
}

/**
 * Writes one audit event and returns its id. Pass the transaction that makes the change, so the audit row
 * commits or rolls back with it.
 */
export async function recordAudit(db: DbOrTx, input: AuditInput): Promise<string> {
  const { by } = input;
  if (by.organisationId !== input.organisationId) {
    throw new Error("recordAudit: the actor and the target belong to different organisations");
  }
  const id = newId(idPrefixes.auditEvent);
  await db.insert(auditEvent).values({
    id,
    organisationId: input.organisationId,
    projectId: input.projectId ?? null,
    actorType: by.kind === "token" ? "token" : "user",
    actorUserId: by.userId,
    actorTokenId: by.kind === "token" ? by.tokenId : null,
    origin: by.kind === "server" ? "server" : "api",
    action: input.action,
    targetType: input.target.type,
    targetId: input.target.id,
    detail: stripSecrets(input.detail ?? {}) as Record<string, unknown>,
    ip: input.ip ?? null,
    createdAt: new Date(), // JS clock, millisecond precision, so a cursor round-trips exactly
  });
  return id;
}

export interface ListAuditQuery {
  organisationId: string;
  projectId?: string;
  actorUserId?: string;
  limit: number;
  cursor?: string;
}

const encodeCursor = (createdAt: Date, id: string) => Buffer.from(JSON.stringify([createdAt.toISOString(), id])).toString("base64url");
function decodeCursor(cursor: string): [Date, string] {
  try {
    const [iso, id] = JSON.parse(Buffer.from(cursor, "base64url").toString()) as [string, string];
    const at = new Date(iso);
    if (typeof id === "string" && !Number.isNaN(at.getTime())) return [at, id];
  } catch { /* fall through */ }
  throw new ApiException(apiError("validation_failed", { field: "cursor" }, { message: "The cursor is not valid.", hint: "Start again without a cursor." }));
}

/** Newest first. `nextCursor` is null on the last page. */
export async function listAudit(db: DbOrTx, q: ListAuditQuery): Promise<{ items: AuditEvent[]; nextCursor: string | null }> {
  const where: (SQL | undefined)[] = [eq(auditEvent.organisationId, q.organisationId)];
  if (q.projectId) where.push(eq(auditEvent.projectId, q.projectId));
  if (q.actorUserId) where.push(eq(auditEvent.actorUserId, q.actorUserId));
  if (q.cursor) {
    const [at, id] = decodeCursor(q.cursor);
    where.push(or(lt(auditEvent.createdAt, at), and(eq(auditEvent.createdAt, at), lt(auditEvent.id, id))));
  }
  const rows = await db.select().from(auditEvent).where(and(...where))
    .orderBy(desc(auditEvent.createdAt), desc(auditEvent.id)).limit(q.limit + 1);
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    items: page.map((r) => ({
      id: r.id as AuditEvent["id"],
      organisationId: r.organisationId as AuditEvent["organisationId"],
      projectId: r.projectId as AuditEvent["projectId"],
      actor: r.actorType === "token"
        ? { type: "token" as const, tokenId: r.actorTokenId as `tok_${string}`, userId: r.actorUserId as `usr_${string}` | null }
        : { type: "user" as const, userId: r.actorUserId as `usr_${string}` | null },
      origin: r.origin,
      action: r.action,
      target: r.targetType && r.targetId ? { type: r.targetType, id: r.targetId } : null,
      detail: r.detail as AuditEvent["detail"],
      ip: r.ip,
      createdAt: r.createdAt.toISOString(),
    })),
    nextCursor: rows.length > q.limit && last ? encodeCursor(last.createdAt, last.id) : null,
  };
}
