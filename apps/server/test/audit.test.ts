import { sql } from "drizzle-orm";
import { beforeEach, expect, expectTypeOf, test } from "vitest";
import { auditEventSchema } from "@onenomad/schema/entities/audit-event";
import { newId } from "@onenomad/schema/ids";
import { routeList } from "@onenomad/schema/routes/registry";
import { auditActions, listAudit, recordAudit, routeAuditAction, serverOrigin, stripSecrets } from "../src/audit.ts";
import type { Principal } from "../src/auth/authorize.ts";
import * as schema from "../src/db/schema.ts";
import { seedOrganisation, seedProject, seedUser, withTestDb } from "./db.ts";

const t = withTestDb();
beforeEach(() => t.reset());

async function setup() {
  const org = await seedOrganisation(t.db);
  const owner = await seedUser(t.db, org.id, "x", { isOwner: true });
  const project = await seedProject(t.db, org.id);
  const session: Principal = { kind: "session", userId: owner.id, organisationId: org.id, isOwner: true };
  return { org, owner, project, session };
}

test("a session principal is recorded as a user actor", async () => {
  const { org, owner, project, session } = await setup();
  const id = await recordAudit(t.db, {
    by: session, action: "project.update", target: { type: "project", id: project.id },
    organisationId: org.id, projectId: project.id, detail: { name: "New" }, ip: "198.51.100.7",
  });
  const { items } = await listAudit(t.db, { organisationId: org.id, limit: 10 });
  expect(items).toHaveLength(1);
  expect(auditEventSchema.parse(items[0])).toMatchObject({
    id, actor: { type: "user", userId: owner.id, label: owner.email }, origin: "api", action: "project.update",
    target: { type: "project", id: project.id, label: "New" }, project: { id: project.id, slug: project.slug }, detail: { name: "New" }, ip: null, // the address is the owner's: the route passes withIp
  });
});

test("a token principal is recorded with the token and its owner", async () => {
  const { org, owner } = await setup();
  const tokenId = newId("tok");
  const by: Principal = { kind: "token", userId: owner.id, organisationId: org.id, isOwner: true, tokenId, scopes: ["deploy"], projectIds: null };
  await recordAudit(t.db, { by, action: "deployment.create", target: { type: "deployment", id: newId("dep") }, organisationId: org.id });
  const { items } = await listAudit(t.db, { organisationId: org.id, limit: 10 });
  // The token is not in the table (an audit row keeps the id of one that was deleted): no label, the ids stay.
  expect(auditEventSchema.parse(items[0]).actor).toEqual({ type: "token", tokenId, userId: owner.id, label: null });
  expect(items[0]!.origin).toBe("api");
});

test("the server-only command is recorded with origin server and the owner as the user", async () => {
  const { org, owner } = await setup();
  await recordAudit(t.db, {
    by: serverOrigin(org.id, owner.id), action: "token.create", target: { type: "token", id: newId("tok") }, organisationId: org.id,
  });
  const { items } = await listAudit(t.db, { organisationId: org.id, limit: 10 });
  expect(auditEventSchema.parse(items[0])).toMatchObject({ origin: "server", actor: { type: "user", userId: owner.id } });
});

test("an actor from another organisation is refused", async () => {
  const { session } = await setup();
  const other = await seedOrganisation(t.db, "Other");
  await expect(recordAudit(t.db, { by: session, action: "app.create", target: { type: "app", id: "x" }, organisationId: other.id })).rejects.toThrow(/different organisations/);
});

test("the audit row commits and rolls back with its transaction", async () => {
  const { org, session } = await setup();
  const input = { by: session, action: "app.create" as const, target: { type: "app", id: "a" }, organisationId: org.id };
  await expect(t.db.transaction(async (tx) => {
    await recordAudit(tx, input);
    throw new Error("the change failed");
  })).rejects.toThrow("the change failed");
  expect((await listAudit(t.db, { organisationId: org.id, limit: 10 })).items).toHaveLength(0);

  await t.db.transaction((tx) => recordAudit(tx, input));
  expect((await listAudit(t.db, { organisationId: org.id, limit: 10 })).items).toHaveLength(1);
});

test("secret-looking keys are stripped at any depth, ids that mention them are kept", async () => {
  expect(stripSecrets({
    name: "a", password: "p", apiKey: "k", nested: { Secret: 1, ok: 2, list: [{ tokenHash: "h", keep: true }] },
    tokenId: "tok_1", scopes: ["deploy"], key_ids: [1],
  })).toEqual({ name: "a", nested: { ok: 2, list: [{ keep: true }] }, tokenId: "tok_1", scopes: ["deploy"], key_ids: [1] });

  const { org, session } = await setup();
  await recordAudit(t.db, {
    by: session, action: "token.create", target: { type: "token", id: "t" }, organisationId: org.id,
    detail: { scopes: ["deploy"], secret: "s", deep: { passwordHash: "x", label: "ci" } },
  });
  expect((await listAudit(t.db, { organisationId: org.id, limit: 1 })).items[0]!.detail).toEqual({ scopes: ["deploy"], deep: { label: "ci" } });
});

test("listing is newest first, filtered, paged by cursor and scoped to the organisation", async () => {
  const { org, project, session } = await setup();
  const second = await seedUser(t.db, org.id, "x");
  const otherSession: Principal = { kind: "session", userId: second.id, organisationId: org.id, isOwner: false };
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) {
    ids.push(await recordAudit(t.db, {
      by: i % 2 ? otherSession : session, action: "app.update", target: { type: "app", id: `a${i}` },
      organisationId: org.id, projectId: i < 3 ? project.id : null,
    }));
    await new Promise((r) => setTimeout(r, 3));
  }
  const foreignOrg = await seedOrganisation(t.db, "Other");
  const foreignOwner = await seedUser(t.db, foreignOrg.id, "x");
  await recordAudit(t.db, { by: serverOrigin(foreignOrg.id, foreignOwner.id), action: "token.create", target: { type: "token", id: "t" }, organisationId: foreignOrg.id });

  const all = await listAudit(t.db, { organisationId: org.id, limit: 50 });
  expect(all.items.map((e) => e.id)).toEqual([...ids].reverse());
  expect(all.nextCursor).toBeNull();

  const p1 = await listAudit(t.db, { organisationId: org.id, limit: 2 });
  const p2 = await listAudit(t.db, { organisationId: org.id, limit: 2, cursor: p1.nextCursor! });
  const p3 = await listAudit(t.db, { organisationId: org.id, limit: 2, cursor: p2.nextCursor! });
  expect([...p1.items, ...p2.items, ...p3.items].map((e) => e.id)).toEqual([...ids].reverse());
  expect(p3.nextCursor).toBeNull();

  expect((await listAudit(t.db, { organisationId: org.id, projectId: project.id, limit: 50 })).items).toHaveLength(3);
  const byOther = await listAudit(t.db, { organisationId: org.id, actorUserId: second.id, limit: 50 });
  expect(byOther.items.map((e) => e.id)).toEqual([ids[3], ids[1]]);
  await expect(listAudit(t.db, { organisationId: org.id, limit: 1, cursor: "nonsense" })).rejects.toMatchObject({ error: { code: "validation_failed" } });
});

test("every state-changing route has an audit action, or is a known unaudited public step", () => {
  const unaudited = new Set(["cliLoginStart", "cliLoginPoll", "invitesPreview", "flagsEvaluate"]);
  const auditedReads = new Set(["cronSecretGet", "flagsTokenGet"]); // a read that shows a secret
  for (const r of routeList) {
    const action = routeAuditAction[r.operationId];
    if ((r.method === "GET" && !auditedReads.has(r.operationId)) || unaudited.has(r.operationId)) {
      expect(action, r.operationId).toBeNull();
    } else {
      expect(auditActions, r.operationId).toContain(action);
    }
  }
  expect(Object.keys(routeAuditAction).sort()).toEqual(routeList.map((r) => r.operationId).sort());
  expect(new Set(auditActions).size).toBe(auditActions.length);
});

// A11: the table's literals are known to the type checker, so call sites need no `!` (checked by `pnpm typecheck`).
test("the audit action table keeps its literal types", () => {
  expectTypeOf(routeAuditAction.projectsCreate).toEqualTypeOf<"project.create">();
  expectTypeOf(routeAuditAction.authMe).toEqualTypeOf<null>();
});

test("an audit row cannot be updated or deleted through the database", async () => {
  const { org, session } = await setup();
  const id = await recordAudit(t.db, { by: session, action: "app.create", target: { type: "app", id: "a" }, organisationId: org.id });
  const append = { cause: { message: expect.stringMatching(/append-only/) } };
  await expect(t.db.execute(sql`update audit_event set action = 'x' where id = ${id}`)).rejects.toMatchObject(append);
  await expect(t.db.execute(sql`delete from audit_event where id = ${id}`)).rejects.toMatchObject(append);
  expect(await t.db.select().from(schema.auditEvent)).toHaveLength(1);
});
