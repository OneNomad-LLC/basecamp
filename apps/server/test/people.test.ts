import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { ProjectRole } from "@onenomad/schema/entities/project-role";
import { routes } from "@onenomad/schema/routes/registry";
import type { Route } from "@onenomad/schema/routes/define";
import { hashPassword } from "../src/auth/password.ts";
import { createSession } from "../src/auth/sessions.ts";
import { createToken } from "../src/auth/tokens.ts";
import { auditEvent, invite, project, projectMember, session, token, user } from "../src/db/schema.ts";
import { seedDeployable } from "./deploy-seed.ts";
import { seedProject } from "./db.ts";
import { TEST_BASE_URL, withTestApp, type Credentials, type SignedIn } from "./app.ts";

// F2 / task 7.1: invites, members, users and the account. Each rule is checked through the HTTP routes.

const t = withTestApp({ config: { trustProxy: true } });
beforeEach(() => t.reset());

const PASSWORD = "correct horse battery";
const freshIp = () => `10.${randomBytes(1)[0]}.${randomBytes(1)[0]}.${randomBytes(1)[0]}`;
const json = (res: { json: () => unknown }) => res.json() as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const call = (route: Route, opts: { as?: Credentials; params?: Record<string, string>; body?: unknown; query?: Record<string, unknown> } = {}) =>
  t.call(route, { as: opts.as, params: opts.params as never, body: opts.body as never, query: opts.query as never, headers: { "x-forwarded-for": freshIp() } });
const cookieOf = (res: { headers: Record<string, unknown> }): string => {
  const raw = res.headers["set-cookie"];
  return ((Array.isArray(raw) ? raw[0] : raw) as string).split(";")[0]!;
};
const asCookie = (cookie: string): Credentials => ({ userId: "", organisationId: "", headers: { cookie, origin: TEST_BASE_URL } });
const tokenHeaders = (secret: string): Credentials => ({ userId: "", organisationId: "", headers: { authorization: `Bearer ${secret}` } });

interface World { owner: SignedIn; a: typeof project.$inferSelect; b: typeof project.$inferSelect }
async function world(): Promise<World> {
  const owner = await t.signedInOwner();
  return { owner, a: await seedProject(t.db, owner.organisationId, { name: "Alpha" }), b: await seedProject(t.db, owner.organisationId, { name: "Beta" }) };
}
async function memberOf(w: World, memberships: [typeof project.$inferSelect, ProjectRole][], email?: string): Promise<SignedIn> {
  const p = await t.signedIn({ organisationId: w.owner.organisationId, isOwner: false, email });
  for (const [proj, role] of memberships) await t.db.insert(projectMember).values({ organisationId: w.owner.organisationId, projectId: proj.id, userId: p.userId, role });
  return p;
}
async function tokenOf(p: SignedIn, scopes: string[], projectIds: string[] | null = null): Promise<Credentials & { tokenId: string }> {
  const made = await createToken(t.db, { organisationId: p.organisationId, userId: p.userId, name: "t", scopes, projectIds, expiresAt: null, createdFrom: "api" });
  return { ...tokenHeaders(made.secret), userId: p.userId, organisationId: p.organisationId, tokenId: made.id };
}
const tokenInLink = (link: string) => new URL(link).hash.slice("#token=".length);
const invitePost = (as: Credentials, email: string, projects: { project: string; role: string }[]) => call(routes.invitesCreate, { as, body: { email, projects } });
const accept = (token: string, password: string) => call(routes.invitesAccept, { body: { token, password } });
const projectsSeen = async (c: Credentials) => (json(await call(routes.projectsList, { as: c })).items as { slug: string }[]).map((p) => p.slug).sort();
const status = async (res: Promise<{ statusCode: number }>) => (await res).statusCode;

describe("invites: create", () => {
  it("returns a link once, stores only its hash, and audits without the secret", async () => {
    const { owner, a } = await world();
    const res = await invitePost(owner, "New@Example.test", [{ project: a.slug, role: "developer" }]);
    expect(res.statusCode).toBe(201);
    const body = json(res);
    expect(body).toMatchObject({ email: "new@example.test", projects: [{ project: { slug: a.slug }, role: "developer" }], createdBy: { id: owner.userId } });
    const link = new URL(body.link);
    expect(link.origin + link.pathname).toBe(`${TEST_BASE_URL}/invite`);
    const secret = tokenInLink(body.link);
    expect(secret.length).toBeGreaterThan(30);
    const [row] = await t.db.select().from(invite);
    expect(JSON.stringify(row)).not.toContain(secret);
    expect(row!.expiresAt.getTime() - row!.createdAt.getTime()).toBe(7 * 24 * 60 * 60 * 1000);
    const audits = (await t.db.select().from(auditEvent)).filter((x) => x.action === "invite.create");
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits[0])).not.toContain(secret);
    expect(audits[0]).toMatchObject({ actorUserId: owner.userId, projectId: a.id });
    // the link is not in the list
    expect(JSON.stringify(json(await call(routes.invitesList, { as: owner })))).not.toContain(secret);
  });

  it("a dry run creates nothing", async () => {
    const { owner, a } = await world();
    const res = await call(routes.invitesCreate, { as: owner, query: { dryRun: true }, body: { email: "x@example.test", projects: [{ project: a.slug, role: "viewer" }] } });
    expect(res.statusCode).toBe(200);
    expect(json(res).dryRun).toBe(true);
    expect(await t.db.select().from(invite)).toHaveLength(0);
  });

  it("the owner may invite to any project as any role; an admin only to their own projects, as developer or viewer", async () => {
    const w = await world();
    const admin = await memberOf(w, [[w.a, "admin"]]);
    const dev = await memberOf(w, [[w.a, "developer"]]);
    expect(await status(invitePost(w.owner, "o@example.test", [{ project: w.a.slug, role: "admin" }, { project: w.b.slug, role: "viewer" }]))).toBe(201);
    expect(await status(invitePost(admin, "d@example.test", [{ project: w.a.slug, role: "developer" }]))).toBe(201);
    expect(await status(invitePost(admin, "v@example.test", [{ project: w.a.slug, role: "viewer" }]))).toBe(201);
    const asAdmin = await invitePost(admin, "adm@example.test", [{ project: w.a.slug, role: "admin" }]);
    expect(asAdmin.statusCode).toBe(403);
    expect(json(asAdmin).detail).toMatchObject({ reason: "owner_only" });
    expect(await status(invitePost(admin, "other@example.test", [{ project: w.b.slug, role: "viewer" }]))).toBe(404); // not their project: it is not there for them
    expect(await status(invitePost(admin, "mix@example.test", [{ project: w.a.slug, role: "viewer" }, { project: w.b.slug, role: "viewer" }]))).toBe(404);
    expect(await status(invitePost(dev, "dev@example.test", [{ project: w.a.slug, role: "viewer" }]))).toBe(403);
    expect(await t.db.select().from(invite)).toHaveLength(3);
  });

  it("refuses a project named twice and an unknown project", async () => {
    const { owner, a } = await world();
    expect(await status(invitePost(owner, "x@example.test", [{ project: a.slug, role: "viewer" }, { project: a.id, role: "developer" }]))).toBe(400);
    expect(await status(invitePost(owner, "x@example.test", [{ project: "nope", role: "viewer" }]))).toBe(404);
  });

  it("a token needs members:manage, and a project-limited one only reaches its own projects", async () => {
    const w = await world();
    const plain = await tokenOf(w.owner, ["deploy"]);
    const res = await invitePost(plain, "x@example.test", [{ project: w.a.slug, role: "viewer" }]);
    expect(res.statusCode).toBe(403);
    expect(json(res)).toMatchObject({ code: "missing_scope", detail: { scope: "members:manage" } });
    const limited = await tokenOf(w.owner, ["members:manage"], [w.a.id]);
    expect(await status(invitePost(limited, "x@example.test", [{ project: w.a.slug, role: "viewer" }]))).toBe(201);
    expect(await status(invitePost(limited, "y@example.test", [{ project: w.b.slug, role: "viewer" }]))).toBe(403);
    expect(await status(call(routes.usersList, { as: limited }))).toBe(403);
  });
});

describe("invites: accept", () => {
  async function invited(w: World, email = "new@example.test", projects: { project: string; role: string }[] = [{ project: w.a.slug, role: "developer" }]) {
    const res = await invitePost(w.owner, email, projects);
    return { token: tokenInLink(json(res).link), id: json(res).id as string };
  }

  it("shows what the link offers, then creates the login, joins the project, signs in and audits", async () => {
    const w = await world();
    const { token: secret, id } = await invited(w);
    const preview = await call(routes.invitesPreview, { body: { token: secret } });
    expect(json(preview)).toMatchObject({ email: "new@example.test", accountExists: false, projects: [{ slug: w.a.slug, role: "developer" }] });
    const res = await accept(secret, PASSWORD);
    expect(res.statusCode).toBe(201);
    expect(json(res).user).toMatchObject({ email: "new@example.test", isOwner: false });
    expect(JSON.stringify(json(res))).not.toMatch(/hash|argon/i);
    const me = await call(routes.authMe, { as: asCookie(cookieOf(res)) });
    expect(json(me).user.email).toBe("new@example.test");
    // the new person sees only the project they were invited to
    expect(await projectsSeen(asCookie(cookieOf(res)))).toEqual([w.a.slug]);
    const [made] = await t.db.select().from(user).where(eq(user.email, "new@example.test"));
    expect(made!.passwordHash).not.toContain(PASSWORD);
    const [m] = await t.db.select().from(projectMember).where(eq(projectMember.userId, made!.id));
    expect(m).toMatchObject({ projectId: w.a.id, role: "developer" });
    const audits = (await t.db.select().from(auditEvent)).filter((x) => x.action === "invite.accept");
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorUserId: made!.id, targetId: id });
    expect(JSON.stringify(audits[0])).not.toContain(secret);
    expect(JSON.stringify(audits[0])).not.toContain(PASSWORD);
  });

  it("applies the password rules of setup and leaves the link unused on a refusal", async () => {
    const w = await world();
    const { token: secret } = await invited(w);
    const weak = await accept(secret, "short");
    expect(weak.statusCode).toBe(400);
    expect(json(weak).detail).toMatchObject({ reason: "password_policy" });
    expect(await t.db.select().from(user).where(eq(user.email, "new@example.test"))).toHaveLength(0);
    expect(await status(accept(secret, PASSWORD))).toBe(201);
  });

  it("works once: a second use, and a preview after it, are invite_invalid", async () => {
    const w = await world();
    const { token: secret } = await invited(w);
    expect(await status(accept(secret, PASSWORD))).toBe(201);
    const again = await accept(secret, PASSWORD);
    expect(again.statusCode).toBe(410);
    expect(json(again).code).toBe("invite_invalid");
    expect(await status(call(routes.invitesPreview, { body: { token: secret } }))).toBe(410);
    expect(await t.db.select().from(user).where(eq(user.email, "new@example.test"))).toHaveLength(1);
  });

  it("two simultaneous uses make one login", async () => {
    const w = await world();
    const { token: secret } = await invited(w);
    const results = await Promise.all([accept(secret, PASSWORD), accept(secret, PASSWORD)]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 410]);
    expect(await t.db.select().from(user).where(eq(user.email, "new@example.test"))).toHaveLength(1);
  });

  it("is invite_invalid once it has expired, for the preview and for accepting, and the same for an unknown secret", async () => {
    const w = await world();
    const { token: secret, id } = await invited(w);
    await t.db.update(invite).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(invite.id, id));
    expect(json(await call(routes.invitesPreview, { body: { token: secret } })).code).toBe("invite_invalid");
    expect(json(await accept(secret, PASSWORD)).code).toBe("invite_invalid");
    expect(json(await accept("not-a-real-secret", PASSWORD)).code).toBe("invite_invalid");
    expect(await t.db.select().from(user).where(eq(user.email, "new@example.test"))).toHaveLength(0);
    // and an expired one is no longer listed
    expect(json(await call(routes.invitesList, { as: w.owner })).items).toHaveLength(0);
  });

  it("an email that already has a login joins the projects with its own password, and keeps a role it already had", async () => {
    const w = await world();
    const existing = await memberOf(w, [[w.a, "admin"]], "old@example.test");
    await t.db.update(user).set({ passwordHash: await hashPassword(PASSWORD) }).where(eq(user.id, existing.userId));
    const { token: secret } = await invited(w, "old@example.test", [{ project: w.a.slug, role: "viewer" }, { project: w.b.slug, role: "developer" }]);
    expect(json(await call(routes.invitesPreview, { body: { token: secret } })).accountExists).toBe(true);
    const wrong = await accept(secret, "not the password");
    expect(wrong.statusCode).toBe(401);
    expect(json(wrong).code).toBe("invalid_credentials");
    const res = await accept(secret, PASSWORD);
    expect(res.statusCode).toBe(201);
    expect(json(res).user.id).toBe(existing.userId);
    const roles = await t.db.select().from(projectMember).where(eq(projectMember.userId, existing.userId));
    expect(Object.fromEntries(roles.map((r) => [r.projectId, r.role]))).toEqual({ [w.a.id]: "admin", [w.b.id]: "developer" });
    expect(await t.db.select().from(user).where(eq(user.email, "old@example.test"))).toHaveLength(1);
  });
});

describe("invites: list and revoke", () => {
  it("the owner lists and revokes any; an admin only those that name only their projects; a revoked link stops at once", async () => {
    const w = await world();
    const admin = await memberOf(w, [[w.a, "admin"]], "admin@example.test");
    const mine = json(await invitePost(admin, "m@example.test", [{ project: w.a.slug, role: "viewer" }]));
    const both = json(await invitePost(w.owner, "both@example.test", [{ project: w.a.slug, role: "viewer" }, { project: w.b.slug, role: "viewer" }]));
    const onlyB = json(await invitePost(w.owner, "b@example.test", [{ project: w.b.slug, role: "viewer" }]));
    expect(json(await call(routes.invitesList, { as: w.owner })).items.map((i: { email: string }) => i.email).sort()).toEqual(["b@example.test", "both@example.test", "m@example.test"]);
    expect(json(await call(routes.invitesList, { as: admin })).items.map((i: { email: string }) => i.email)).toEqual(["m@example.test"]);
    for (const other of [both, onlyB]) expect(await status(call(routes.invitesRevoke, { as: admin, params: { invite: other.id } }))).toBeGreaterThanOrEqual(403);
    expect((await t.db.select().from(invite).where(eq(invite.id, both.id)))[0]!.revokedAt).toBeNull();
    // an admin revokes the one they made; its link is dead at once
    const res = await call(routes.invitesRevoke, { as: admin, params: { invite: mine.id } });
    expect(res.statusCode).toBe(200);
    expect(json(res)).toEqual({ id: mine.id, deleted: true });
    expect(json(await accept(tokenInLink(mine.link), PASSWORD)).code).toBe("invite_invalid");
    expect(await status(call(routes.invitesRevoke, { as: admin, params: { invite: mine.id } }))).toBe(404);
    // the owner revokes another
    expect(await status(call(routes.invitesRevoke, { as: w.owner, params: { invite: onlyB.id } }))).toBe(200);
    expect(json(await call(routes.invitesList, { as: w.owner })).items).toHaveLength(1);
    const audits = (await t.db.select().from(auditEvent)).filter((x) => x.action === "invite.revoke");
    expect(audits).toHaveLength(2);
  });

  it("a developer or viewer cannot list invites, and a dry-run revoke changes nothing", async () => {
    const w = await world();
    const dev = await memberOf(w, [[w.a, "developer"]]);
    const made = json(await invitePost(w.owner, "x@example.test", [{ project: w.a.slug, role: "viewer" }]));
    expect(await status(call(routes.invitesList, { as: dev }))).toBe(403);
    expect(await status(call(routes.invitesRevoke, { as: dev, params: { invite: made.id } }))).toBe(403);
    expect(await status(call(routes.invitesRevoke, { as: w.owner, params: { invite: made.id }, query: { dryRun: true } }))).toBe(200);
    expect((await t.db.select().from(invite))[0]!.revokedAt).toBeNull();
  });
});

describe("members", () => {
  it("any member lists who is in the project; a non-member does not see it", async () => {
    const w = await world();
    const viewer = await memberOf(w, [[w.a, "viewer"]], "v@example.test");
    await memberOf(w, [[w.a, "admin"]], "a@example.test");
    const res = await call(routes.membersList, { as: viewer, params: { project: w.a.slug } });
    expect(res.statusCode).toBe(200);
    expect(json(res).items.map((m: { user: { email: string }; role: string }) => [m.user.email, m.role])).toEqual([["a@example.test", "admin"], ["v@example.test", "viewer"]]);
    expect(await status(call(routes.membersList, { as: viewer, params: { project: w.b.slug } }))).toBe(404);
  });

  it("an admin changes developers and viewers, never the admin role; the owner may; it audits", async () => {
    const w = await world();
    const admin = await memberOf(w, [[w.a, "admin"]], "adm@example.test");
    const other = await memberOf(w, [[w.a, "admin"]], "adm2@example.test");
    const dev = await memberOf(w, [[w.a, "developer"]], "dev@example.test");
    const set = (as: Credentials, who: string, role: string, query: Record<string, unknown> = {}) => call(routes.membersSet, { as, params: { project: w.a.slug, user: who }, body: { role }, query });
    expect(json(await set(admin, "dev@example.test", "viewer"))).toMatchObject({ user: { email: "dev@example.test" }, role: "viewer" });
    expect((await t.db.select().from(projectMember).where(eq(projectMember.userId, dev.userId)))[0]!.role).toBe("viewer");
    expect(json(await set(admin, dev.userId, "admin")).detail).toMatchObject({ reason: "owner_only" });
    expect(await status(set(admin, other.userId, "viewer"))).toBe(403);
    expect(await status(set(admin, admin.userId, "viewer"))).toBe(403);
    expect(await status(set(dev, dev.userId, "admin"))).toBe(403);
    expect(await status(set(w.owner, dev.userId, "admin", { dryRun: true }))).toBe(200);
    expect((await t.db.select().from(projectMember).where(eq(projectMember.userId, dev.userId)))[0]!.role).toBe("viewer");
    expect(await status(set(w.owner, dev.userId, "admin"))).toBe(200);
    expect(await status(set(admin, "nobody@example.test", "viewer"))).toBe(404);
    const audits = (await t.db.select().from(auditEvent)).filter((x) => x.action === "member.set");
    expect(audits.map((x) => x.detail)).toEqual([{ email: "dev@example.test", project: w.a.slug, from: "developer", to: "viewer" }, { email: "dev@example.test", project: w.a.slug, from: "viewer", to: "admin" }]);
  });

  it("a changed role applies on the person's next request", async () => {
    const w = await world();
    const s = await seedDeployable(t.db, w.owner.organisationId);
    const dev = await t.signedIn({ organisationId: w.owner.organisationId, isOwner: false });
    await t.db.insert(projectMember).values({ organisationId: dev.organisationId, projectId: s.project.id, userId: dev.userId, role: "developer" });
    const vars = () => call(routes.envList, { as: dev, params: { project: s.project.slug, app: s.app.slug, kind: "production" } });
    expect(await status(vars())).toBe(200);
    await call(routes.membersSet, { as: w.owner, params: { project: s.project.slug, user: dev.userId }, body: { role: "viewer" } });
    expect(await status(vars())).toBe(403); // a viewer reads no variables
  });

  it("removing a member: their next request is refused, a token limited to the project is revoked, other projects and sessions stay", async () => {
    const w = await world();
    const admin = await memberOf(w, [[w.a, "admin"]]);
    const person = await memberOf(w, [[w.a, "developer"], [w.b, "viewer"]], "person@example.test");
    const onlyA = await tokenOf(person, ["deploy"], [w.a.id]);
    const aAndB = await tokenOf(person, ["deploy"], [w.a.id, w.b.id]);
    const all = await tokenOf(person, ["deploy"]);
    const getProject = (as: Credentials, p: typeof w.a) => status(call(routes.projectsGet, { as, params: { project: p.slug } }));
    expect(await getProject(person, w.a)).toBe(200);
    expect(await getProject(onlyA, w.a)).toBe(200);

    const dry = await call(routes.membersRemove, { as: admin, params: { project: w.a.slug, user: "person@example.test" }, query: { dryRun: true } });
    expect(dry.statusCode).toBe(200);
    expect(await getProject(person, w.a)).toBe(200);
    const res = await call(routes.membersRemove, { as: admin, params: { project: w.a.slug, user: "person@example.test" } });
    expect(res.statusCode).toBe(200);
    expect(json(res)).toEqual({ id: person.userId, deleted: true });

    expect(await getProject(person, w.a)).toBe(404); // the session: next request
    expect(await getProject(onlyA, w.a)).toBeGreaterThanOrEqual(401); // the token limited to A alone
    expect(await getProject(aAndB, w.a)).toBe(404);
    expect(await getProject(all, w.a)).toBe(404);
    expect(await getProject(person, w.b)).toBe(200); // the session is still valid, and B is still theirs
    expect(await getProject(aAndB, w.b)).toBe(200);
    expect(await getProject(all, w.b)).toBe(200);
    const tokens = await t.db.select().from(token).where(eq(token.userId, person.userId));
    expect(Object.fromEntries(tokens.map((x) => [x.id, x.revokedAt !== null]))).toEqual({ [onlyA.tokenId]: true, [aAndB.tokenId]: false, [all.tokenId]: false });
    const [audit] = (await t.db.select().from(auditEvent)).filter((x) => x.action === "member.remove");
    expect(audit).toMatchObject({ actorUserId: admin.userId, projectId: w.a.id, detail: { email: "person@example.test", apiAccessEnded: 1 } });
  });

  it("an invite its maker no longer stands behind stops working: they were removed from the project, stopped being its admin, or their login was removed", async () => {
    const w = await world();
    const linkFrom = async (as: Credentials, email: string, proj = w.a) => tokenInLink(json(await invitePost(as, email, [{ project: proj.slug, role: "developer" }])).link);
    const removed = await memberOf(w, [[w.a, "admin"], [w.b, "admin"]]);
    const demoted = await memberOf(w, [[w.a, "admin"]]);
    const gone = await memberOf(w, [[w.a, "admin"]]);
    const links = {
      removed: await linkFrom(removed, "second-address@example.test"), elsewhere: await linkFrom(removed, "b@example.test", w.b),
      demoted: await linkFrom(demoted, "d@example.test"), gone: await linkFrom(gone, "g@example.test"), owner: await linkFrom(w.owner, "o@example.test"),
    };
    expect(await status(call(routes.membersRemove, { as: w.owner, params: { project: w.a.slug, user: removed.userId } }))).toBe(200);
    expect(await status(call(routes.membersSet, { as: w.owner, params: { project: w.a.slug, user: demoted.userId }, body: { role: "developer" } }))).toBe(200);
    expect(await status(call(routes.usersRemove, { as: w.owner, params: { user: gone.userId } }))).toBe(200);
    for (const which of ["removed", "demoted", "gone"] as const) expect(json(await accept(links[which], PASSWORD)).code, which).toBe("invite_invalid");
    expect(await t.db.select().from(projectMember).where(eq(projectMember.projectId, w.a.id))).toHaveLength(1); // the demoted developer, and nobody new
    // What they still stand behind works, and so does the owner's.
    expect(await status(accept(links.elsewhere, PASSWORD))).toBe(201);
    expect(await status(accept(links.owner, PASSWORD))).toBe(201);
  });

  it("an admin cannot remove an admin; the owner can", async () => {
    const w = await world();
    const admin = await memberOf(w, [[w.a, "admin"]]);
    const other = await memberOf(w, [[w.a, "admin"]]);
    expect(await status(call(routes.membersRemove, { as: admin, params: { project: w.a.slug, user: other.userId } }))).toBe(403);
    expect(await status(call(routes.membersRemove, { as: w.owner, params: { project: w.a.slug, user: other.userId } }))).toBe(200);
  });

  it("a developer or viewer cannot change or remove anyone, and a token needs members:manage", async () => {
    const w = await world();
    const dev = await memberOf(w, [[w.a, "developer"]]);
    const viewer = await memberOf(w, [[w.a, "viewer"]]);
    expect(await status(call(routes.membersRemove, { as: dev, params: { project: w.a.slug, user: viewer.userId } }))).toBe(403);
    const plain = await tokenOf(w.owner, ["deploy"]);
    expect(json(await call(routes.membersRemove, { as: plain, params: { project: w.a.slug, user: viewer.userId } })).code).toBe("missing_scope");
    const managing = await tokenOf(w.owner, ["members:manage"], [w.a.id]);
    expect(await status(call(routes.membersRemove, { as: managing, params: { project: w.a.slug, user: viewer.userId } }))).toBe(200);
    expect(await status(call(routes.membersRemove, { as: managing, params: { project: w.b.slug, user: dev.userId } }))).toBe(403);
  });
});

describe("users", () => {
  it("the owner lists everyone with their projects; anyone else is refused", async () => {
    const w = await world();
    const dev = await memberOf(w, [[w.a, "developer"], [w.b, "viewer"]], "dev@example.test");
    const res = await call(routes.usersList, { as: w.owner });
    expect(res.statusCode).toBe(200);
    const items = json(res).items as { email: string; isOwner: boolean; projects: { project: { slug: string }; role: string }[] }[];
    expect(items.find((u) => u.email === "dev@example.test")!.projects.map((p) => [p.project.slug, p.role]).sort()).toEqual([[w.a.slug, "developer"], [w.b.slug, "viewer"]].sort());
    expect(items.filter((u) => u.isOwner)).toHaveLength(1);
    expect(JSON.stringify(items)).not.toMatch(/hash|argon/i);
    expect(await status(call(routes.usersList, { as: dev }))).toBe(403);
  });

  it("removing a user ends their sessions, tokens and memberships at once; the owner cannot be removed", async () => {
    const w = await world();
    const person = await memberOf(w, [[w.a, "developer"]], "gone@example.test");
    const second = await createSession(t.db, { userId: person.userId, organisationId: person.organisationId });
    const tok = await tokenOf(person, ["deploy"]);
    const me = (as: Credentials) => status(call(routes.authMe, { as }));
    expect(await me(person)).toBe(200);
    expect(await me(tok)).toBe(200);

    const dry = await call(routes.usersRemove, { as: w.owner, params: { user: person.userId }, query: { dryRun: true } });
    expect(dry.statusCode).toBe(200);
    expect(await me(person)).toBe(200);
    const res = await call(routes.usersRemove, { as: w.owner, params: { user: person.userId } });
    expect(res.statusCode).toBe(200);
    expect(json(res)).toEqual({ id: person.userId, deleted: true });
    expect(await me(person)).toBe(401);
    expect(await me(asCookie(`${t.deps.config.cookie.name}=${second.token}`))).toBe(401);
    expect(await me(tok)).toBe(401);
    expect(await t.db.select().from(projectMember).where(eq(projectMember.userId, person.userId))).toHaveLength(0);
    expect(await t.db.select().from(session).where(eq(session.userId, person.userId))).toHaveLength(0);
    const audits = (await t.db.select().from(auditEvent)).filter((x) => x.action === "user.remove");
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorUserId: w.owner.userId, targetId: person.userId, detail: { email: "gone@example.test" } });

    const refusal = await call(routes.usersRemove, { as: w.owner, params: { user: w.owner.userId } });
    expect(refusal.statusCode).toBe(409);
    expect(json(refusal).detail).toMatchObject({ reason: "owner_not_removable" });
    expect(await t.db.select().from(user).where(eq(user.id, w.owner.userId))).toHaveLength(1);
  });

  it("only the owner removes users; an admin and an unknown id are refused", async () => {
    const w = await world();
    const admin = await memberOf(w, [[w.a, "admin"]]);
    const dev = await memberOf(w, [[w.a, "developer"]]);
    expect(await status(call(routes.usersRemove, { as: admin, params: { user: dev.userId } }))).toBe(403);
    expect(await status(call(routes.usersRemove, { as: w.owner, params: { user: "usr_0123456789abcdefghjkmnpqrs" } }))).toBe(404);
    const otherOrg = await t.signedInOwner();
    expect(await status(call(routes.usersRemove, { as: w.owner, params: { user: otherOrg.userId } }))).toBe(404);
  });
});

describe("account", () => {
  async function withPassword() {
    const w = await world();
    const me = await memberOf(w, [[w.a, "developer"]], "me@example.test");
    await t.db.update(user).set({ passwordHash: await hashPassword(PASSWORD) }).where(eq(user.id, me.userId));
    return { w, me };
  }

  it("changing the password needs the current one, signs out the other sessions and keeps this one and the tokens", async () => {
    const { me } = await withPassword();
    const other = await createSession(t.db, { userId: me.userId, organisationId: me.organisationId });
    const otherCreds = asCookie(`${t.deps.config.cookie.name}=${other.token}`);
    const tok = await tokenOf(me, ["deploy"]);
    const change = (current: string, next: string, query: Record<string, unknown> = {}) => call(routes.accountPasswordChange, { as: me, body: { currentPassword: current, newPassword: next }, query });

    const wrong = await change("not the password", "a brand new password");
    expect(wrong.statusCode).toBe(400);
    expect(json(wrong).detail.issues[0]).toMatchObject({ path: "currentPassword" });
    expect(await status(change(PASSWORD, "short"))).toBe(400);
    expect(await status(change(PASSWORD, "a brand new password", { dryRun: true }))).toBe(200);
    expect(await status(call(routes.authMe, { as: otherCreds }))).toBe(200);

    const res = await change(PASSWORD, "a brand new password");
    expect(res.statusCode).toBe(200);
    expect(json(res)).toEqual({ changed: true, otherSessionsSignedOut: 1 });
    expect(await status(call(routes.authMe, { as: me }))).toBe(200); // this one stays
    expect(await status(call(routes.authMe, { as: otherCreds }))).toBe(401);
    expect(await status(call(routes.authMe, { as: tok }))).toBe(200);
    expect((await call(routes.authSignIn, { body: { email: "me@example.test", password: PASSWORD } })).statusCode).toBe(401);
    expect((await call(routes.authSignIn, { body: { email: "me@example.test", password: "a brand new password" } })).statusCode).toBe(200);
    const audits = (await t.db.select().from(auditEvent)).filter((x) => x.action === "account.password_change");
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits)).not.toMatch(/brand new|correct horse/);
  });

  it("a token cannot change a password or list sessions", async () => {
    const { me } = await withPassword();
    const tok = await tokenOf(me, ["deploy", "members:manage", "tokens:manage"]);
    expect(await status(call(routes.accountPasswordChange, { as: tok, body: { currentPassword: PASSWORD, newPassword: "a brand new password" } }))).toBe(403);
    expect(await status(call(routes.accountSessionsList, { as: tok }))).toBe(403);
    expect(await status(call(routes.accountSessionsRevokeOthers, { as: tok }))).toBe(403);
  });

  it("lists your live sessions with this one marked, and signs out the others", async () => {
    const { me } = await withPassword();
    const other = await createSession(t.db, { userId: me.userId, organisationId: me.organisationId });
    const otherCreds = asCookie(`${t.deps.config.cookie.name}=${other.token}`);
    const list = json(await call(routes.accountSessionsList, { as: me })).items as { id: string; current: boolean }[];
    expect(list).toHaveLength(2);
    expect(list.filter((s) => s.current)).toHaveLength(1);
    expect(json(await call(routes.accountSessionsList, { as: otherCreds })).items.find((s: { id: string }) => s.id === other.id).current).toBe(true);
    expect(await status(call(routes.accountSessionsRevokeOthers, { as: me, query: { dryRun: true } }))).toBe(200);
    expect(await status(call(routes.authMe, { as: otherCreds }))).toBe(200);
    expect(json(await call(routes.accountSessionsRevokeOthers, { as: me }))).toEqual({ signedOut: 1 });
    expect(await status(call(routes.authMe, { as: otherCreds }))).toBe(401);
    expect(await status(call(routes.authMe, { as: me }))).toBe(200);
    expect((json(await call(routes.accountSessionsList, { as: me })).items as unknown[]).length).toBe(1);
  });
});

describe("the invite page", () => {
  it("is served without a session, with the same strict policy as setup, and its script is a static file", async () => {
    const res = await t.app.inject({ method: "GET", url: "/invite" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(String(res.headers["content-security-policy"])).toContain("script-src 'self'");
    expect(res.body).toContain('src="/_plain/invite.js"');
    expect(res.body).not.toMatch(/<script(?![^>]*src=)/);
    expect(res.body).toMatch(/id="password"[^>]*autocomplete="new-password"/);
    const js = await t.app.inject({ method: "GET", url: "/_plain/invite.js" });
    expect(js.statusCode).toBe(200);
    expect(js.body).toContain("/v1/invites/accept");
  });
});

