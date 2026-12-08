import { beforeEach, describe, expect, it } from "vitest";
import { doctorReportSchema } from "@onenomad/schema/entities/doctor";
import { routes } from "@onenomad/schema/routes/registry";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { backup } from "../src/db/schema.ts";
import { seedDeployable } from "./deploy-seed.ts";
import { withTestApp } from "./app.ts";

// GET /v1/server/doctor (F26): the owner's report. The thresholds are in src/admin/doctor.test.ts; this is the route, who may call it, and the checks that read the database.
const t = withTestApp();
beforeEach(() => t.reset());

const names = ["disk", "memory", "docker", "builder_image", "certificates", "backup", "off_server", "version", "migrations", "services", "storage", "compose", "host"];

describe("the server doctor route", () => {
  it("gives the owner every check, in the shape the contract says, on a server that was just made", async () => {
    const owner = await t.signedInOwner();
    const res = await t.call(routes.serverDoctor, { as: owner });
    expect(res.statusCode, res.body).toBe(200);
    const report = doctorReportSchema.parse(res.json());
    expect(report.checks.map((c) => c.name)).toEqual(names);
    expect(report.version).toBe("0.0.0-test");
    const by = Object.fromEntries(report.checks.map((c) => [c.name, c]));
    // The ones that depend only on the database and the plain-http setup of the test server.
    expect(by["migrations"]).toMatchObject({ status: "ok" });
    expect(by["certificates"]).toMatchObject({ status: "ok" });
    expect(by["backup"]).toMatchObject({ status: "warn" }); // none was ever made
    expect(by["off_server"]).toMatchObject({ status: "ok" });
    expect(by["services"]).toMatchObject({ status: "ok" });
    expect(by["version"]).toMatchObject({ status: "ok" });
    expect(by["storage"]).toMatchObject({ status: "ok" });
    // `ok` is false exactly when a check failed (disk, memory and Docker belong to the machine the test runs on).
    expect(report.ok).toBe(!report.checks.some((c) => c.status === "fail"));
    for (const c of report.checks) expect(c.fix === null, c.name).toBe(c.status === "ok");
  });

  it("sees the latest platform backup: succeeded is ok, failed fails with the reason", async () => {
    const owner = await t.signedInOwner();
    const insert = (over: Record<string, unknown>) => t.db.insert(backup).values({
      id: newId(idPrefixes.backup), organisationId: owner.organisationId, kind: "platform", target: "platform", trigger: "manual", status: "succeeded",
      startedAt: new Date(Date.now() - 60_000), finishedAt: new Date(Date.now() - 30_000), ...over,
    } as never);
    await insert({});
    const get = async () => (doctorReportSchema.parse((await t.call(routes.serverDoctor, { as: owner })).json()).checks.find((c) => c.name === "backup")!);
    expect(await get()).toMatchObject({ status: "ok" });
    await insert({ status: "failed", error: "pg_dump failed (exit 1)", startedAt: new Date(), finishedAt: new Date() });
    const failed = await get();
    expect(failed.status).toBe("fail");
    expect(failed.message).toContain("pg_dump failed (exit 1)");
  });

  it("is the owner's: a project admin, a developer and a token without the scope are refused", async () => {
    const owner = await t.signedInOwner();
    await seedDeployable(t.db, owner.organisationId, { projectSlug: "shop", appSlug: "web" });
    const other = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    expect((await t.call(routes.serverDoctor, { as: other })).statusCode).toBe(403);
    expect((await t.call(routes.serverDoctor, { as: await t.tokenFor(owner, { scopes: ["logs:read"] }) })).statusCode).toBe(403);
    expect((await t.call(routes.serverDoctor, { as: await t.tokenFor(owner, { scopes: ["deploy"] }) })).statusCode).toBe(200);
    expect((await t.call(routes.serverDoctor, { as: undefined as never })).statusCode).toBe(401);
  });
});
