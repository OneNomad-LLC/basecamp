import { and, desc, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { elevatedTokenScopes, type TokenListItem } from "@onenomad/schema/entities/token";
import { routes } from "@onenomad/schema/routes/registry";
import { recordAudit, routeAuditAction } from "../audit.ts";
import { createToken, revokeToken, toTokenEntity } from "../auth/tokens.ts";
import { project, projectMember, token, user } from "../db/schema.ts";
import type { Registrar } from "../http/handle.ts";
import { afterCursor, pageOfRows } from "../db/paging.ts";

// Token management is for signed-in people, or a token holding `tokens:manage` (Q-8). Nothing created here
// exceeds its creator: create checks every scope, project and the expiry against the person and, for a token, against the token.

const elevated = new Set<string>(elevatedTokenScopes);

const invalid = (field: string, message: string, hint: string) =>
  new ApiException(apiError("validation_failed", { reason: "invalid_request", issues: [{ path: field, message }] }, { message, hint }));

/** The tokens a project-limited token may list: those limited to some of its own projects (never an unlimited one). Sessions and unlimited tokens: all. */
const reachWithin = (p: { kind: string; projectIds?: readonly string[] | null }): SQL | undefined =>
  p.kind === "token" && p.projectIds ? and(isNotNull(token.projectIds), sql`${token.projectIds} <@ ${sql.raw("ARRAY[")}${sql.join(p.projectIds.map((id) => sql`${id}`), sql`, `)}${sql.raw("]::text[]")}`) : undefined;

export default (handle: Registrar) => {
  handle(routes.tokensCreate, async (ctx) => {
    const { db, clock } = ctx.deps;
    const principal = ctx.principal!;
    const body = ctx.body;
    const now = clock();
    const projectIds = body.projectIds ? [...new Set(body.projectIds)] : null;

    if (body.expiresAt && new Date(body.expiresAt) <= now) {
      throw invalid("expiresAt", "The expiry date is in the past.", "Choose a date in the future, or leave it out for a token that does not expire.");
    }
    if (projectIds && projectIds.length === 0) {
      throw invalid("projectIds", "The project list is empty.", "List at least one project, or leave it out for every project you can reach.");
    }
    // A token with tokens:manage can hand on only what it holds: its scopes, its projects, and no longer a life than its own.
    if (principal.kind === "token") {
      const missing = body.scopes.find((s) => !principal.scopes.includes(s));
      if (missing) throw new ApiException(apiError("missing_scope", { scope: missing }, {
        message: `This token does not hold the scope ${missing}, so it cannot create a token with it.`,
        hint: "Create the token with only the scopes this token holds, or ask the person to create it.",
      }));
      if (principal.projectIds && (!projectIds || projectIds.some((id) => !principal.projectIds!.includes(id)))) {
        throw new ApiException(apiError("forbidden", { reason: "token_project_limit", needs: "project" }, {
          message: "This token is limited to certain projects, so it can only create tokens limited to some of those projects.",
          hint: "List projectIds that are all on this token's project list.",
        }));
      }
      const [self] = await db.select({ expiresAt: token.expiresAt }).from(token).where(eq(token.id, principal.tokenId));
      if (self?.expiresAt && (!body.expiresAt || new Date(body.expiresAt) > self.expiresAt)) {
        throw invalid("expiresAt", "The new token would outlive this one.", `Set expiresAt no later than ${self.expiresAt.toISOString()}, when this token expires.`);
      }
    }
    // A project the person cannot see answers like one that does not exist.
    const roles = new Map<string, string>();
    if (projectIds) {
      if (principal.isOwner) {
        const rows = await db.select({ id: project.id }).from(project)
          .where(and(eq(project.organisationId, principal.organisationId), inArray(project.id, projectIds)));
        for (const r of rows) roles.set(r.id, "owner");
      } else {
        const rows = await db.select({ id: projectMember.projectId, role: projectMember.role }).from(projectMember)
          .where(and(eq(projectMember.organisationId, principal.organisationId), eq(projectMember.userId, principal.userId), inArray(projectMember.projectId, projectIds)));
        for (const r of rows) roles.set(r.id, r.role);
      }
      if (roles.size !== projectIds.length) throw new ApiException(apiError("not_found"));
    }
    const wanted = body.scopes.filter((s) => elevated.has(s));
    if (wanted.length && !principal.isOwner) {
      const list = wanted.join(", ");
      if (!projectIds) {
        throw new ApiException(apiError("forbidden", { reason: "elevated_scope", needs: "owner", scopes: wanted }, {
          message: `Only the owner can create a token with ${list} that covers every project.`,
          hint: "Limit the token to projects you are an admin of, or ask the owner to create it.",
        }));
      }
      if (projectIds.some((id) => roles.get(id) !== "admin")) {
        throw new ApiException(apiError("forbidden", { reason: "elevated_scope", needs: "admin", scopes: wanted }, {
          message: `The scope ${list} needs the admin role on every project the token covers.`,
          hint: "Remove the projects where you are not an admin, drop the elevated scope, or ask a project admin or the owner to create the token.",
        }));
      }
    }

    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would create the token "${body.name}".`,
        wouldDo: [{ action: "create token", target: body.name, detail: { scopes: body.scopes, projectIds, expiresAt: body.expiresAt } }],
        warnings: ["The secret is shown once, in the response to the real request. It cannot be shown again."],
      });
    }

    return db.transaction(async (tx) => {
      const created = await createToken(tx, {
        organisationId: principal.organisationId, userId: principal.userId, name: body.name, scopes: body.scopes,
        projectIds, expiresAt: body.expiresAt ? new Date(body.expiresAt) : null, createdFrom: "api", createdAt: now,
        createdByTokenId: principal.kind === "token" ? principal.tokenId : null,
      });
      await recordAudit(tx, {
        by: principal, action: routeAuditAction.tokensCreate, target: { type: "token", id: created.id }, organisationId: principal.organisationId,
        detail: { tokenId: created.id, name: created.name, scopes: created.scopes, projectIds: created.projectIds }, ip: ctx.ip,
      });
      return created;
    });
  });

  handle(routes.tokensList, async (ctx) => {
    const { db } = ctx.deps;
    const principal = ctx.principal!;
    // Your own tokens, unless the owner asks for everyone's. Other roles asking get forbidden: nothing leaks by saying so.
    const everyone = ctx.query.everyone === true;
    if (everyone && principal.kind === "token") {
      throw new ApiException(apiError("forbidden", { reason: "person_only", needs: "person" }, {
        message: "Only the owner, signed in to the dashboard, can list every token in the organisation.",
        hint: "Leave `everyone` out to list your own user's tokens.",
      }));
    }
    if (everyone && !principal.isOwner) {
      throw new ApiException(apiError("forbidden", { reason: "owner_only", needs: "owner" }, {
        message: "Only the owner can list every token in the organisation.",
        hint: "Leave `everyone` out to list your own tokens, or ask the owner.",
      }));
    }
    const rows = await db.select({ token, ownerEmail: user.email }).from(token).innerJoin(user, eq(user.id, token.userId))
      .where(and(eq(token.organisationId, principal.organisationId), everyone ? undefined : eq(token.userId, principal.userId), reachWithin(principal), afterCursor(token.createdAt, token.id, ctx.query.cursor)))
      .orderBy(desc(token.createdAt), desc(token.id)).limit(ctx.query.limit + 1);
    // pageOfRows pages on createdAt and id, which sit on the token.
    return pageOfRows(rows.map((r) => ({ ...r.token, ownerEmail: r.ownerEmail })), ctx.query.limit,
      (r): TokenListItem => ({ ...toTokenEntity(r), owner: { id: r.userId as TokenListItem["owner"]["id"], email: r.ownerEmail } }));
  });

  // A token ends its own access. No scope and no project: it can only ever act on itself, so it adds no power. The audit row is the same
  // "token.revoke" as any revocation, made by the token itself (`by` is the token's principal) and marked `self`.
  handle(routes.tokensRevokeCurrent, async (ctx) => {
    const { db, clock } = ctx.deps;
    const principal = ctx.principal!;
    if (principal.kind !== "token") throw new ApiException(apiError("internal")); // the shell refused a session; not reachable
    const [row] = await db.select().from(token).where(and(eq(token.id, principal.tokenId), eq(token.organisationId, principal.organisationId)));
    if (!row) throw new ApiException(apiError("token_invalid"));
    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would revoke the token "${row.name}", the one making this request.`,
        wouldDo: [{ action: "revoke token", target: row.id, detail: { name: row.name } }],
        warnings: ["This token is refused from its next request, including the next call to this route.", "Tokens this token created are revoked with it."],
      });
    }
    return db.transaction(async (tx) => {
      const revoked = await revokeToken(tx, { tokenId: row.id, userId: row.userId, organisationId: row.organisationId, now: clock() });
      await recordAudit(tx, {
        by: principal, action: routeAuditAction.tokensRevokeCurrent, target: { type: "token", id: row.id }, organisationId: row.organisationId,
        detail: { tokenId: row.id, name: row.name, ownerUserId: row.userId, self: true }, ip: ctx.ip,
      });
      return revoked;
    });
  });

  handle(routes.tokensRevoke, async (ctx) => {
    const { db } = ctx.deps;
    const caller = ctx.principal!;
    const [row] = await db.select().from(token)
      .where(and(eq(token.id, ctx.params.token), eq(token.organisationId, caller.organisationId)));
    // Someone else's token is invisible to everyone but the owner.
    // A token reaches only its own user's tokens, even for the owner's token.
    if (!row || (row.userId !== caller.userId && (!caller.isOwner || caller.kind === "token"))) throw new ApiException(apiError("not_found"));
    // A project-limited token cannot touch a token that reaches more than it does.
    if (caller.kind === "token" && caller.projectIds && (!row.projectIds || row.projectIds.some((id) => !caller.projectIds!.includes(id)))) throw new ApiException(apiError("not_found"));
    const principal = await ctx.authorize({ organisationId: row.organisationId, projectId: null });

    if (ctx.dryRun) {
      return ctx.plan({
        summary: row.revokedAt ? `The token "${row.name}" is already revoked. Nothing would change.` : `Would revoke the token "${row.name}".`,
        wouldDo: row.revokedAt ? [] : [{ action: "revoke token", target: row.id, detail: { name: row.name } }],
        warnings: row.revokedAt ? [] : ["Anything using this token is refused from its next request.", "Tokens this token created are revoked with it."],
      });
    }
    return db.transaction(async (tx) => {
      const revoked = await revokeToken(tx, { tokenId: row.id, userId: row.userId, organisationId: row.organisationId, now: ctx.deps.clock() });
      if (!row.revokedAt) {
        await recordAudit(tx, {
          by: principal, action: routeAuditAction.tokensRevoke, target: { type: "token", id: row.id }, organisationId: row.organisationId,
          detail: { tokenId: row.id, name: row.name, ownerUserId: row.userId }, ip: ctx.ip,
        });
      }
      return revoked;
    });
  });
};
