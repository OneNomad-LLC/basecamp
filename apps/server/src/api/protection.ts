import { eq } from "drizzle-orm";
import type { Protection } from "@onenomad/schema/entities/protection";
import { ApiException, apiError } from "@onenomad/schema/errors";
import type { ConflictReason } from "@onenomad/schema/error-details";
import { routes } from "@onenomad/schema/routes/registry";
import { recordAudit, routeAuditAction } from "../audit.ts";
import { hashPassword } from "../auth/password.ts";
import { project } from "../db/schema.ts";
import { policyChanged } from "../gate/index.ts";
import type { Registrar } from "../http/handle.ts";
import { findProject, type ProjectRow } from "../projects/lookup.ts";
import { gateAvailable } from "../proxy/caddy.ts";

// Deployment protection (task 10.2, Q-27): a project's admins choose what is protected (previews, or previews and production) and how a visitor gets in (a project member signs
// in, or a shared password). The gate's check is gate/protection.ts, the visitor's pages are protection/pages.ts; this is the setting. The password is stored as an Argon2id
// hash and never shown, logged or put in the audit trail.

const conflict = (reason: ConflictReason, message: string, hint: string) => new ApiException(apiError("conflict", { reason }, { message, hint }));

const view = (r: Pick<ProjectRow, "protectionMode" | "protectionMethod" | "protectionPasswordHash" | "protectionUpdatedAt">): Protection => ({
  mode: r.protectionMode, method: r.protectionMethod, passwordSet: r.protectionPasswordHash !== null, available: gateAvailable(), updatedAt: r.protectionUpdatedAt?.toISOString() ?? null,
});

export default (handle: Registrar) => {
  handle(routes.protectionGet, async (ctx) => {
    const row = await findProject(ctx.deps.db, ctx.principal!.organisationId, ctx.params.project);
    await ctx.authorize({ organisationId: row.organisationId, projectId: row.id });
    return view(row);
  });

  handle(routes.protectionSet, async (ctx) => {
    const { db, clock } = ctx.deps;
    const row = await findProject(db, ctx.principal!.organisationId, ctx.params.project);
    const principal = await ctx.authorize({ organisationId: row.organisationId, projectId: row.id });
    const b = ctx.body;
    const next = { mode: b.mode ?? row.protectionMode, method: b.method ?? row.protectionMethod };
    const hasPassword = b.password !== undefined || row.protectionPasswordHash !== null;

    if (b.mode !== undefined && b.mode !== "off" && !gateAvailable()) {
      throw conflict("protection_unavailable", "This server cannot enforce deployment protection yet: it does not know its own address for the proxy.", "The server was installed before the edge gate existed. Run the upgrade (`camp-admin upgrade --version <version>`, or the installer again), then turn protection on.");
    }
    if (next.mode !== "off" && next.method === "password" && !hasPassword) {
      throw conflict("protection_needs_password", "The password method needs a shared password.", "Send `password` with the change (at least 8 characters), or choose the sign-in method.");
    }

    const changes: Record<string, { from: string; to: string }> = {};
    if (next.mode !== row.protectionMode) changes.mode = { from: row.protectionMode, to: next.mode };
    if (next.method !== row.protectionMethod) changes.method = { from: row.protectionMethod, to: next.method };
    const passwordChanged = b.password !== undefined;
    const changed = Object.keys(changes).length > 0 || passwordChanged;

    if (ctx.dryRun) {
      const warnings: string[] = [];
      if (next.mode !== "off" && (changes.method || passwordChanged)) warnings.push("Everyone who is let in now is signed out of the protected addresses.");
      if (next.mode === "all" && row.protectionMode !== "all") warnings.push("Production, and its custom domains, would ask visitors to get in too: anything that calls the app without a browser (webhooks, health checks from outside) would be turned away.");
      if (next.mode !== "off" && next.method === "signin") warnings.push("Visitors must be members of the project (the owner counts).");
      return ctx.plan({
        summary: changed ? `Would change the protection of ${row.slug}: ${next.mode === "off" ? "off" : `${next.mode === "all" ? "previews and production" : "previews"}, by ${next.method === "signin" ? "sign-in" : "a shared password"}`}.` : `The protection of ${row.slug} would stay as it is.`,
        wouldDo: changed ? [{ action: "change deployment protection", target: row.slug, detail: { ...changes, ...(passwordChanged ? { password: "a new shared password would be saved (stored hashed)" } : {}) } }] : [],
        warnings,
      });
    }
    if (!changed) return view(row);

    const hash = passwordChanged ? await hashPassword(b.password!) : null;
    const saved = await db.transaction(async (tx) => {
      const [r] = await tx.update(project).set({
        protectionMode: next.mode, protectionMethod: next.method, protectionUpdatedAt: clock(), ...(hash ? { protectionPasswordHash: hash } : {}),
      }).where(eq(project.id, row.id)).returning();
      // `entryReplaced`, not `password...`: the audit trail drops keys that look like secrets, and this one is only a fact.
      await recordAudit(tx, { by: principal, action: routeAuditAction.protectionSet!, target: { type: "project", id: row.id }, organisationId: row.organisationId, projectId: row.id, detail: { changes, ...(passwordChanged ? { entryReplaced: true } : {}) }, ip: ctx.ip });
      return r!;
    });
    await policyChanged(); // the gate reads the new setting and Caddy's routes get (or lose) the gate
    return view(saved);
  });
};
