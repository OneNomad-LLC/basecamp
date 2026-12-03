import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { deploymentSchema } from "@nomad-deploy/schema/entities/deployment";
import { routes } from "@nomad-deploy/schema/routes/registry";
import { deployment, projectMember } from "../src/db/schema.ts";
import { diagnose } from "../src/deploy/diagnose.ts";
import { withTestApp, type Credentials } from "./app.ts";
import { seedDeployable, seedDeployment, type Deployable } from "./deploy-seed.ts";

// C2: the log tail in a deployment's `failure` is log content, so it goes only to a caller who may read logs: a person who is
// a member of the project (every role may), or a token with `logs:read`. Anyone else gets an empty tail and `logsHidden: true`,
// and a reason with the quoted log line left out.

const t = withTestApp();
beforeEach(() => t.reset());

const SECRET_LINE = "Error: listen EADDRINUSE: address already in use :::3000 (db password is hunter2)";
const facts = (id: string) => ({
  step: "start_container", deploymentId: id, appSlug: "web", port: 3000, memoryLimitMb: 512, liveDeploymentId: null,
  lastLines: ["booting", SECRET_LINE], container: { exited: true, exitCode: 1, oomKilled: false },
}) as const;

async function failed() {
  const owner = await t.signedInOwner();
  const s = await seedDeployable(t.db, owner.organisationId);
  const row = await seedDeployment(t.db, s, owner.userId, { status: "failed", finishedAt: new Date(), image: "nomad/x:y" });
  const failure = diagnose(facts(row.id) as never);
  await t.db.update(deployment).set({ failure }).where(eq(deployment.id, row.id));
  return { owner, s, id: row.id, failure };
}
const get = (as: Credentials, id: string) => t.call(routes.deploymentsGet, { as, params: { deploymentId: id as never } });
const list = (as: Credentials, s: Deployable) => t.call(routes.deploymentsList, { as, params: { project: s.project.slug, app: s.app.slug } });

describe("a failed deployment's log tail", () => {
  it("stores the diagnosis in both forms: with the quoted line, and without it", async () => {
    const { failure } = await failed();
    expect(failure.kind).toBe("port_in_use");
    expect(failure.reason).toContain("EADDRINUSE");
    expect((failure as { reasonWithoutLog?: string }).reasonWithoutLog).toBeDefined();
    expect((failure as { reasonWithoutLog?: string }).reasonWithoutLog).not.toContain("EADDRINUSE");
  });

  it("is returned to a token that has logs:read, with the reason as it was", async () => {
    const { owner, id } = await failed();
    const tok = await t.tokenFor(owner, { scopes: ["deploy", "logs:read"] });
    const body = (await get(tok, id)).json();
    expect(body.failure.lastLines).toEqual(["booting", SECRET_LINE]);
    expect(body.failure.reason).toContain("EADDRINUSE");
    expect(body.failure.logsHidden).toBe(false);
  });

  it("is withheld from a token with deploy but not logs:read, and says so", async () => {
    const { owner, id } = await failed();
    const tok = await t.tokenFor(owner, { scopes: ["deploy"] });
    const res = await get(tok, id);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(deploymentSchema.safeParse(body).success).toBe(true);
    expect(body.failure.lastLines).toEqual([]);
    expect(body.failure.logsHidden).toBe(true);
    // the rest of the diagnosis is not log content and stays
    expect(body.failure).toMatchObject({ step: "start_container", kind: "port_in_use" });
    expect(body.failure.nextAction).toBeTruthy();
    expect(body.failure.command).toBeNull();
    // and no part of the log reaches the caller in any field
    expect(JSON.stringify(body)).not.toMatch(/EADDRINUSE|hunter2|booting/);
  });

  it("is withheld in a list too", async () => {
    const { owner, s } = await failed();
    const tok = await t.tokenFor(owner, { scopes: ["deploy"] });
    const items = (await list(tok, s)).json().items;
    expect(items[0].failure.lastLines).toEqual([]);
    expect(items[0].failure.logsHidden).toBe(true);
    expect(JSON.stringify(items)).not.toMatch(/EADDRINUSE|hunter2/);
    const withLogs = await t.tokenFor(owner, { scopes: ["deploy", "logs:read"] });
    expect((await list(withLogs, s)).json().items[0].failure.lastLines).toHaveLength(2);
  });

  it("is returned to a person who is a member of the project, whatever the role", async () => {
    const { owner, s, id } = await failed();
    const viewer = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId: s.project.id, userId: viewer.userId, role: "viewer" });
    const body = (await get(viewer, id)).json();
    expect(body.failure.lastLines).toEqual(["booting", SECRET_LINE]);
    expect(body.failure.logsHidden).toBe(false);
    expect((await get(owner, id)).json().failure.lastLines).toHaveLength(2);
  });

  it("does not claim to have hidden anything when there was no log text to hide", async () => {
    const owner = await t.signedInOwner();
    const s = await seedDeployable(t.db, owner.organisationId);
    const row = await seedDeployment(t.db, s, owner.userId, { status: "cancelled", finishedAt: new Date() });
    await t.db.update(deployment).set({ failure: diagnose({ ...facts(row.id), cancelled: true, lastLines: [] } as never) }).where(eq(deployment.id, row.id));
    const tok = await t.tokenFor(owner, { scopes: ["deploy"] });
    const body = (await get(tok, row.id)).json();
    expect(body.failure.lastLines).toEqual([]);
    expect(body.failure.logsHidden).toBe(false);
  });
});
