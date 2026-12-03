import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { idPrefixes, newId } from "@nomad-deploy/schema/ids";
import { fillPath } from "@nomad-deploy/schema/routes/define";
import { routes } from "@nomad-deploy/schema/routes/registry";
import { app, auditEvent, projectMember, sourceUpload } from "../src/db/schema.ts";
import { seedProject, seedServer } from "./db.ts";
import { rawTar } from "./tarfix.ts";
import { withTestApp, type Credentials } from "./app.ts";

const t = withTestApp({ config: { maxUploadBytes: 64 * 1024 } });
const archive = rawTar([{ path: "package.json", body: "{}" }, { path: "src/index.js", body: "1" }]);

function multipart(file: Buffer, field = "file") {
  const boundary = "----ndtest" + randomBytes(6).toString("hex");
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="src.tar.gz"\r\nContent-Type: application/gzip\r\n\r\n`),
    file, Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { payload, "content-type": `multipart/form-data; boundary=${boundary}` };
}

async function seedApp(organisationId: string) {
  const server = await seedServer(t.db, organisationId);
  const project = await seedProject(t.db, organisationId);
  const [a] = await t.db.insert(app).values({
    id: newId(idPrefixes.app), organisationId, projectId: project.id, serverId: server.id, name: "A", slug: "a",
    source: { type: "upload" }, buildSettings: { builder: "auto", rootDirectory: ".", installCommand: null, buildCommand: null, startCommand: null },
  }).returning();
  return { project, app: a! };
}

const upload = (as: Credentials, p: { project: string; app: string }, body: Buffer = archive, opts: { query?: string; field?: string } = {}) => {
  const m = multipart(body, opts.field);
  return t.app.inject({
    method: "POST", url: fillPath(routes.uploadsCreate.path, p) + (opts.query ?? ""),
    headers: { ...as.headers, "content-type": m["content-type"] }, payload: m.payload,
  });
};
const files = () => { const d = join(t.deps.config.dataDir, "uploads"); return existsSync(d) ? readdirSync(d) : []; };

describe("POST uploads", () => {
  beforeEach(async () => { await t.reset(); rmSync(join(t.deps.config.dataDir, "uploads"), { recursive: true, force: true }); });

  it("stores an upload for an owner session, by slug", async () => {
    const owner = await t.signedInOwner();
    const s = await seedApp(owner.organisationId);
    const res = await upload(owner, { project: s.project.slug, app: "a" });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ organisationId: owner.organisationId, appId: s.app.id, fileCount: 2 });
    expect(files()).toEqual([`${res.json().id}.tar.gz`]);
    const [row] = await t.db.select().from(sourceUpload);
    expect(row).toMatchObject({ id: res.json().id, sizeBytes: archive.length, uploadedByUserId: owner.userId, uploadedByTokenId: null });
    const [audit] = await t.db.select().from(auditEvent);
    expect(audit).toMatchObject({ action: "upload.create", targetId: row!.id, projectId: s.project.id });
  });

  it("accepts a token with the deploy scope and refuses one without", async () => {
    const owner = await t.signedInOwner();
    const s = await seedApp(owner.organisationId);
    const ok = await t.tokenFor(owner, { scopes: ["deploy"] });
    const res = await upload(ok, { project: s.project.id, app: s.app.id });
    expect(res.statusCode).toBe(201);
    expect((await t.db.select().from(sourceUpload))[0]!.uploadedByTokenId).toBe(ok.tokenId);

    const bad = await t.tokenFor(owner, { scopes: ["logs:read"] });
    const denied = await upload(bad, { project: s.project.id, app: s.app.id });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().code).toBe("missing_scope");
    expect(files()).toHaveLength(1);
  });

  it("forbids a viewer", async () => {
    const owner = await t.signedInOwner();
    const s = await seedApp(owner.organisationId);
    const viewer = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId: s.project.id, userId: viewer.userId, role: "viewer" });
    const res = await upload(viewer, { project: s.project.id, app: s.app.id });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe("forbidden");
    expect(files()).toEqual([]);
  });

  it("treats another organisation's app as not found", async () => {
    const owner = await t.signedInOwner();
    const other = await t.signedInOwner();
    const s = await seedApp(other.organisationId);
    const res = await upload(owner, { project: s.project.id, app: s.app.id });
    expect(res.statusCode).toBe(404);
    expect(files()).toEqual([]);
  });

  it("a dry run stores nothing", async () => {
    const owner = await t.signedInOwner();
    const s = await seedApp(owner.organisationId);
    const res = await upload(owner, { project: s.project.id, app: s.app.id }, archive, { query: "?dryRun=true" });
    expect(res.statusCode).toBe(200);
    expect(res.json().dryRun).toBe(true);
    expect(files()).toEqual([]);
    expect(await t.db.select().from(sourceUpload)).toEqual([]);
  });

  it("answers validation_failed when the file part is missing", async () => {
    const owner = await t.signedInOwner();
    const s = await seedApp(owner.organisationId);
    const res = await upload(owner, { project: s.project.id, app: s.app.id }, archive, { field: "other" });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("validation_failed");
  });

  it("refuses an oversize upload and leaves no file", async () => {
    const owner = await t.signedInOwner();
    const s = await seedApp(owner.organisationId);
    const res = await upload(owner, { project: s.project.id, app: s.app.id }, Buffer.concat([Buffer.from([0x1f, 0x8b]), randomBytes(200 * 1024)]));
    expect(res.statusCode).toBe(413);
    expect(res.json().code).toBe("upload_too_large");
    expect(files()).toEqual([]);
    expect(await t.db.select().from(sourceUpload)).toEqual([]);
  });

  it("refuses a hostile archive with upload_unsafe", async () => {
    const owner = await t.signedInOwner();
    const s = await seedApp(owner.organisationId);
    const res = await upload(owner, { project: s.project.id, app: s.app.id }, rawTar([{ path: "../x", body: "1" }]));
    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe("upload_unsafe");
    expect(files()).toEqual([]);
  });
});
