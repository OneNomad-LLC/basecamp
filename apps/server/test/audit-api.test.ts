import { sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { AuditEvent } from "@onenomad/schema/entities/audit-event";
import type { ProjectRole } from "@onenomad/schema/entities/project-role";
import { pageOf } from "@onenomad/schema/routes/define";
import { auditEventSchema } from "@onenomad/schema/entities/audit-event";
import { newId } from "@onenomad/schema/ids";
import { routes } from "@onenomad/schema/routes/registry";
import { createToken } from "../src/auth/tokens.ts";
import { auditEvent, project, projectMember } from "../src/db/schema.ts";

import { withTestApp, type Credentials, type SignedIn } from "./app.ts";

// F23: GET /v1/audit. Filters, paging, who may read what, and that the log cannot be changed.

const t = withTestApp();
beforeEach(() => t.reset());

const page = pageOf(auditEventSchema);
const list = async (as: Credentials, query: Record<string, unknown> = {}) => {
  const res = await t.call(routes.auditList, { as, query: query as never });
  return { res, items: res.statusCode === 200 ? page.parse(res.json()).items : [], page: res.statusCode === 200 ? page.parse(res.json()) : null };
};
const ids = (items: AuditEvent[]) => items.map((e) => e.id);

const T0 = Date.parse("2026-12-01T10:00:00.000Z");
let n = 0;
/** One audit row at a controlled time (minutes after T0). */
async function event(owner: SignedIn, o: { minute: number; action?: string; projectId?: string | null; by?: { userId: string; tokenId?: string }; origin?: "api" | "server"; targetType?: string; targetId?: string; detail?: Record<string, unknown> }) {
  const id = newId("aud");
  await t.db.insert(auditEvent).values({
    id, organisationId: owner.organisationId, projectId: o.projectId ?? null,
    actorType: o.by?.tokenId ? "token" : "user", actorUserId: (o.by ?? owner).userId, actorTokenId: o.by?.tokenId ?? null,
    origin: o.origin ?? "api", action: o.action ?? "app.update", targetType: o.targetType ?? "app", targetId: o.targetId ?? `app_${n++}`,
    detail: o.detail ?? {}, ip: "198.51.100.7", createdAt: new Date(T0 + o.minute * 60_000),
  });
  return id;
}
async function member(owner: SignedIn, memberships: [string, ProjectRole][]): Promise<SignedIn> {
  const p = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
  for (const [projectId, role] of memberships) await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId, userId: p.userId, role });
  return p;
}
async function proj(owner: SignedIn, slug: string) {
  const [row] = await t.db.insert(project).values({ id: newId("prj"), organisationId: owner.organisationId, name: slug, slug }).returning();
  return row!;
}
const tokenOf = async (user: SignedIn, scopes: string[], projectIds: string[] | null = null) => {
  const made = await createToken(t.db, { organisationId: user.organisationId, userId: user.userId, name: "auditor", scopes, projectIds, expiresAt: null, createdFrom: "api" });
  return { ...user, tokenId: made.id, headers: { authorization: `Bearer ${made.secret}` } } as Credentials & { tokenId: string };
};

describe("the list", () => {
  it("is newest first, shaped as the entity, and pages by cursor", async () => {
    const owner = await t.signedInOwner();
    const p = await proj(owner, "shop");
    const made = [
      await event(owner, { minute: 1, projectId: p.id, targetType: "project", targetId: p.id, detail: { name: "Shop" } }),
      await event(owner, { minute: 2 }), await event(owner, { minute: 3 }), await event(owner, { minute: 4 }), await event(owner, { minute: 5 }),
    ];
    const all = await list(owner, {});
    expect(ids(all.items)).toEqual([...made].reverse());
    expect(all.page!.nextCursor).toBeNull();
    expect(all.items.at(-1)).toMatchObject({
      project: { id: p.id, slug: "shop" }, target: { type: "project", id: p.id, label: "Shop" },
      actor: { type: "user", userId: owner.userId }, createdAt: "2026-12-01T10:01:00.000Z", origin: "api",
    });
    expect(all.items[0]!.project).toBeNull();

    const p1 = await list(owner, { limit: 2 });
    const p2 = await list(owner, { limit: 2, cursor: p1.page!.nextCursor });
    const p3 = await list(owner, { limit: 2, cursor: p2.page!.nextCursor });
    expect([...p1.items, ...p2.items, ...p3.items].map((e) => e.id)).toEqual([...made].reverse());
    expect(p3.page!.nextCursor).toBeNull();
    expect((await list(owner, { cursor: "nonsense" })).res.json()).toMatchObject({ code: "validation_failed", detail: { reason: "bad_cursor" } });
  });

  it("filters by project (id or slug), actor, action or prefix, target and time; another organisation's events never show", async () => {
    const owner = await t.signedInOwner();
    const a = await proj(owner, "alpha");
    const b = await proj(owner, "beta");
    const other = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    const tok = await tokenOf(owner, ["deploy"]);
    const e1 = await event(owner, { minute: 1, projectId: a.id, action: "deployment.create", targetType: "deployment", targetId: "dep_1" });
    const e2 = await event(other, { minute: 2, projectId: b.id, action: "deployment.cancel", targetType: "deployment", targetId: "dep_2" });
    const e3 = await event(owner, { minute: 3, projectId: a.id, action: "env.set", by: { userId: owner.userId, tokenId: tok.tokenId } });
    const e4 = await event(owner, { minute: 4, action: "token.create", origin: "server", targetType: "token", targetId: "tok_1" });
    const foreign = await t.signedInOwner();
    await event(foreign, { minute: 5 });

    const only = async (q: Record<string, unknown>) => ids((await list(owner, q)).items).sort();
    expect(await only({ project: a.id })).toEqual([e1, e3].sort());
    expect(await only({ project: "beta" })).toEqual([e2]);
    expect(await only({ actorUser: other.userId })).toEqual([e2]);
    expect(await only({ actorToken: tok.tokenId })).toEqual([e3]);
    expect(await only({ actorType: "token" })).toEqual([e3]);
    expect(await only({ actorType: "server" })).toEqual([e4]);
    expect(await only({ actorType: "user" })).toEqual([e1, e2].sort());
    expect(await only({ action: "deployment.create" })).toEqual([e1]);
    expect(await only({ action: "deployment." })).toEqual([e1, e2].sort());
    expect(await only({ targetType: "deployment", targetId: "dep_2" })).toEqual([e2]);
    expect(await only({ since: "2026-12-01T10:02:00Z", until: "2026-12-01T10:04:00Z" })).toEqual([e2, e3].sort());
    expect((await list(owner, { action: "deploy" })).res.json()).toMatchObject({ code: "validation_failed" });
    expect((await list(owner, { project: "nope" })).res.statusCode).toBe(404);
  });
});

describe("who may read", () => {
  it("the owner sees everything, with addresses; a project admin sees their projects only, without addresses; others are refused", async () => {
    const owner = await t.signedInOwner();
    const a = await proj(owner, "alpha");
    const b = await proj(owner, "beta");
    const inA = await event(owner, { minute: 1, projectId: a.id });
    await event(owner, { minute: 2, projectId: b.id });
    await event(owner, { minute: 3 }); // organisation-wide
    const admin = await member(owner, [[a.id, "admin"], [b.id, "developer"]]);
    const dev = await member(owner, [[a.id, "developer"]]);
    const nobody = await member(owner, []);

    const asOwner = await list(owner);
    expect(asOwner.items).toHaveLength(3);
    expect(asOwner.items.every((e) => e.ip === "198.51.100.7")).toBe(true);

    const asAdmin = await list(admin);
    expect(ids(asAdmin.items)).toEqual([inA]);
    expect(asAdmin.items[0]!.ip).toBeNull();

    for (const who of [dev, nobody]) {
      expect((await list(who)).res.json()).toMatchObject({ code: "forbidden", detail: { reason: "role_too_low" } });
    }
    // Naming a project: a non-admin member is refused, a stranger sees nothing of it, an admin of another project too.
    expect((await list(admin, { project: "alpha" })).items).toHaveLength(1);
    expect((await list(admin, { project: "beta" })).res.json()).toMatchObject({ code: "forbidden", detail: { reason: "role_too_low" } });
    expect((await list(nobody, { project: "alpha" })).res.statusCode).toBe(404);
  });

  it("a token needs audit:read, and sees what its person sees, narrowed to its projects", async () => {
    const owner = await t.signedInOwner();
    const a = await proj(owner, "alpha");
    const b = await proj(owner, "beta");
    await event(owner, { minute: 1, projectId: a.id });
    await event(owner, { minute: 2, projectId: b.id });
    await event(owner, { minute: 3 });
    const admin = await member(owner, [[a.id, "admin"]]);

    expect((await list(await tokenOf(owner, ["deploy"]))).res.json()).toMatchObject({ code: "missing_scope", detail: { scope: "audit:read" } });
    expect((await list(await tokenOf(owner, ["audit:read"]))).items).toHaveLength(3);
    expect((await list(await tokenOf(owner, ["audit:read"]))).items.every((e) => e.ip !== null)).toBe(true);
    expect((await list(await tokenOf(owner, ["audit:read"], [b.id]))).items.map((e) => e.project?.slug)).toEqual(["beta"]);
    const adminToken = await tokenOf(admin, ["audit:read"], [a.id]);
    expect((await list(adminToken)).items.map((e) => e.project?.slug)).toEqual(["alpha"]);
    expect((await list(adminToken, { project: "beta" })).res.statusCode).toBe(404); // not a member of it
    // A token for a person with no admin role is refused like the person.
    const dev = await member(owner, [[a.id, "developer"]]);
    expect((await list(await tokenOf(dev, ["audit:read"], [a.id]))).res.statusCode).toBe(403);
  });
});

describe("immutability", () => {
  it("has no route that changes or removes an event", () => {
    const touching = Object.values(routes).filter((r) => r.path.includes("audit"));
    expect(touching.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /v1/audit"]);
  });

  it("refuses UPDATE, DELETE and TRUNCATE at the database, and keeps an event when its project is deleted", async () => {
    const owner = await t.signedInOwner();
    const p = await proj(owner, "gone");
    const id = await event(owner, { minute: 1, projectId: p.id });
    const refused = { cause: { message: expect.stringMatching(/append-only/) } };
    await expect(t.db.execute(sql`update audit_event set action = 'x' where id = ${id}`)).rejects.toMatchObject(refused);
    await expect(t.db.execute(sql`update audit_event set project_id = null where id = ${id}`)).rejects.toMatchObject(refused);
    await expect(t.db.execute(sql`delete from audit_event where id = ${id}`)).rejects.toMatchObject(refused);
    await expect(t.db.execute(sql`truncate audit_event`)).rejects.toMatchObject(refused);

    await t.db.execute(sql`delete from project where id = ${p.id}`);
    const kept = (await list(owner)).items;
    expect(kept).toHaveLength(1);
    expect(kept[0]!.project).toEqual({ id: p.id, slug: null });
  });
});
