import { afterAll, afterEach, describe, expect, it } from "vitest";
import { apiError } from "@onenomad/schema/errors";
import { brand } from "@onenomad/schema/brand";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { cleanTempDirs, runCli, sendJson, startFakeServer } from "../src/testing.ts";

// `camp buckets`, through the real SDK against a fake server that records every request.

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

const nd = brand.cliCommand;
const TOKEN = `${brand.tokenPrefix}logintokenforthecli00000001`;
const stamp = "2026-01-01T00:00:00.000Z";
const bktId = newId(idPrefixes.bucket);
const appId = newId(idPrefixes.app);
const SECRET = "do-not-print-me-0000000000000000";
const actor = { type: "user", userId: newId(idPrefixes.user), label: "a@example.com" };
const projId = newId(idPrefixes.project);
const attachment = { appId, app: "web", projectId: projId, project: "site", prefix: "S3", accessKeyId: "GKabc", environments: ["production", "preview"], sensitive: true };
const bucketOf = (over: Record<string, unknown> = {}) => ({
  id: bktId, projects: [{ id: projId, slug: "site", name: "Site" }], name: "uploads", public: false, maxSizeMb: null, status: "running", statusReason: null,
  attachments: [attachment], createdAt: stamp, updatedAt: stamp, updatedBy: actor, ...over,
});
const access = { endpoint: "https://s3.example.com", region: "garage", bucket: "nd-abc", publicUrl: null, usage: { objects: 3, bytes: 3 * 1024 * 1024 } };
const plan = { dryRun: true, summary: "Would do it.", wouldDo: [{ action: "x", target: "site/uploads" }], warnings: [] };

interface Call { method: string; path: string; query: URLSearchParams; body: unknown }

async function fake(handler: (c: Call) => [number, unknown]) {
  const calls: Call[] = [];
  const s = await startFakeServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += String(c);
    const u = new URL(req.url ?? "/", "http://x");
    const call: Call = { method: req.method ?? "", path: u.pathname, query: u.searchParams, body: raw ? JSON.parse(raw) : undefined };
    calls.push(call);
    const [status, body] = handler(call);
    sendJson(res, status, body);
  });
  closers.push(s.close);
  const cli = (argv: string[]) => runCli(["--project", "site", ...argv], { env: { CAMP_SERVER: s.url, CAMP_TOKEN: TOKEN } });
  return { cli, calls };
}

const base = "/v1/storage/buckets";

describe("buckets list", () => {
  it("shows name, access, status, limit and what it is attached to; --json is the API's list", async () => {
    const buckets = [bucketOf(), bucketOf({ id: newId(idPrefixes.bucket), name: "assets", public: true, maxSizeMb: 500, attachments: [] })];
    const s = await fake(() => [200, { services: [], buckets }]);
    const r = await s.cli(["buckets", "list"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "GET", path: "/v1/storage" });
    expect(s.calls[0]!.query.get("project")).toBe("site");
    expect(r.stdout).toMatch(/NAME\s+ACCESS\s+STATUS\s+LIMIT\s+CONNECTED TO/);
    expect(r.stdout).toContain("site/web (S3_*)");
    expect(r.stdout).toContain("500 MiB");
    expect((await s.cli(["buckets", "list", "--json"])).json()).toEqual({ items: buckets });
  });

  it("says how to make the first one", async () => {
    const s = await fake(() => [200, { services: [], buckets: [] }]);
    expect((await s.cli(["buckets", "list"])).stdout).toContain(`${nd} buckets create`);
  });
});

describe("buckets create", () => {
  it("sends the name, and public and the size limit when given, and says it is being made", async () => {
    const s = await fake(() => [202, bucketOf({ status: "creating", attachments: [] })]);
    const r = await s.cli(["buckets", "create", "uploads", "--public", "--max-size", "500"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "POST", path: base, body: { name: "uploads", public: true, maxSizeMb: 500 } });
    expect(r.stdout).toContain("Creating uploads");
    expect(r.stdout).toContain(`${nd} buckets attach uploads --app`);
    await s.cli(["buckets", "create", "uploads"]);
    expect(s.calls[1]!.body).toEqual({ name: "uploads" });
  });

  it("refuses a bad size before sending; a dry run shows the plan; a taken name is exit 11", async () => {
    const s = await fake((c) => (c.query.get("dryRun") ? [200, plan] : [409, apiError("conflict", { reason: "bucket_exists" })]));
    expect((await s.cli(["buckets", "create", "x", "--max-size", "0"])).code).toBe(2);
    expect((await s.cli(["buckets", "create", "x", "--max-size", "1.5"])).code).toBe(2);
    expect(s.calls).toHaveLength(0);
    expect((await s.cli(["buckets", "create", "x", "--dry-run"])).code).toBe(0);
    expect(s.calls[0]!.query.get("dryRun")).toBe("true");
    expect((await s.cli(["buckets", "create", "x"])).code).toBe(11);
  });
});

describe("buckets get", () => {
  it("prints the endpoint, usage and the access keys for someone who may read them, and says why not for someone who may not", async () => {
    const withKeys = await fake(() => [200, { ...bucketOf({ public: true }), access: { ...access, publicUrl: "https://s3.example.com/public/nd-abc" }, credentials: [{ app: "web", accessKeyId: "GKabc", secretAccessKey: SECRET }] }]);
    const r = await withKeys.cli(["buckets", "get", "uploads"]);
    expect(r.code, r.stderr).toBe(0);
    expect(withKeys.calls[0]).toMatchObject({ method: "GET", path: `${base}/uploads` });
    expect(r.stdout).toContain("https://s3.example.com");
    expect(r.stdout).toContain("Holds 3 object(s), 3.0 MiB");
    expect(r.stdout).toContain("https://s3.example.com/public/nd-abc/<key>");
    expect(r.stdout).toContain(`GKabc / ${SECRET}`);
    const without = await fake(() => [200, { ...bucketOf(), access, credentials: null }]);
    const r2 = await without.cli(["buckets", "get", "uploads"]);
    expect(r2.stdout).not.toContain(SECRET);
    expect(r2.stdout).toContain("secrets:read");
    expect((await (await fake(() => [404, apiError("not_found")])).cli(["buckets", "get", "nope"])).code).toBe(5);
  });
});

describe("buckets update", () => {
  it("sends only what was asked: public, private, a limit or no limit", async () => {
    const s = await fake(() => [200, bucketOf({ public: true, maxSizeMb: 100 })]);
    expect((await s.cli(["buckets", "update", "uploads", "--public", "--max-size", "100"])).code).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "PATCH", path: `${base}/uploads`, body: { public: true, maxSizeMb: 100 } });
    await s.cli(["buckets", "update", "uploads", "--private"]);
    expect(s.calls[1]!.body).toEqual({ public: false });
    await s.cli(["buckets", "update", "uploads", "--no-limit"]);
    expect(s.calls[2]!.body).toEqual({ maxSizeMb: null });
  });

  it("refuses an empty change, both public and private, and a limit and no limit together, without calling", async () => {
    const s = await fake(() => [200, bucketOf()]);
    for (const argv of [["buckets", "update", "uploads"], ["buckets", "update", "uploads", "--public", "--private"], ["buckets", "update", "uploads", "--max-size", "5", "--no-limit"]]) expect((await s.cli(argv)).code, argv.join(" ")).toBe(2);
    expect(s.calls).toHaveLength(0);
  });
});

describe("buckets attach and detach", () => {
  it("attaches with the default prefix or --as, and prints the variables and the next-deploy note", async () => {
    const s = await fake(() => [201, { bucket: bucketOf(), attachment, variables: ["S3_ENDPOINT", "S3_BUCKET"], appliesOnNextDeploy: true, note: "This takes effect on the app's next deploy." }]);
    const r = await s.cli(["buckets", "attach", "uploads", "--app", "web"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "POST", path: `${base}/uploads/attachments`, body: { app: "web", project: "site" } });
    expect(r.stdout).toContain("S3_ENDPOINT, S3_BUCKET");
    expect(r.stdout).toContain("next deploy");
    await s.cli(["buckets", "attach", "uploads", "--app", "web", "--as", "MEDIA"]);
    expect(s.calls[1]!.body).toEqual({ app: "web", project: "site", prefix: "MEDIA" });
    await s.cli(["buckets", "attach", "uploads", "--app", "web", "--environments", "preview,production", "--not-secret"]);
    expect(s.calls[2]!.body).toEqual({ app: "web", project: "site", environments: ["preview", "production"], sensitive: false });
    expect((await s.cli(["buckets", "attach", "uploads"])).code).toBe(2); // --app is required
  });

  it("detaches, and a dry run changes nothing; a prefix clash is exit 11", async () => {
    const s = await fake((c) => [200, c.query.get("dryRun") ? plan : { id: bktId, appId, detached: true, appliesOnNextDeploy: true, note: "next deploy" }]);
    const r = await s.cli(["buckets", "detach", "uploads", "--app", "web"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "DELETE", path: `${base}/uploads/attachments/web` });
    expect(s.calls[0]!.query.get("project")).toBe("site");
    expect((await s.cli(["buckets", "detach", "uploads", "--app", "web", "--dry-run"])).code).toBe(0);
    expect(s.calls[1]!.query.get("dryRun")).toBe("true");
    const clash = await fake(() => [409, apiError("conflict", { reason: "bucket_prefix_taken", prefix: "S3" })]);
    expect((await clash.cli(["buckets", "attach", "uploads", "--app", "web"])).code).toBe(11);
  });
});

describe("buckets rm", () => {
  const handler = (c: Call): [number, unknown] => [200, c.query.get("dryRun") ? plan : { id: bktId, deleted: true }];

  it("needs --yes without a terminal and calls nothing without it", async () => {
    const s = await fake(handler);
    const r = await s.cli(["buckets", "rm", "uploads"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--yes");
    expect(s.calls).toHaveLength(0);
  });

  it("deletes with --yes, passes --force, shows the plan on --dry-run, and an attached bucket is exit 11", async () => {
    const s = await fake(handler);
    const r = await s.cli(["buckets", "rm", "uploads", "--yes"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "DELETE", path: `${base}/uploads` });
    expect(s.calls[0]!.query.get("force")).toBeNull();
    expect(r.stdout).toContain("Deleted uploads");
    await s.cli(["buckets", "rm", "uploads", "--yes", "--force"]);
    expect(s.calls[1]!.query.get("force")).toBe("true");
    expect((await s.cli(["buckets", "rm", "uploads", "--dry-run", "--force"])).code).toBe(0);
    expect(s.calls[2]!.query.get("dryRun")).toBe("true");
    expect(s.calls[2]!.query.get("force")).toBe("true");
    const attached = await fake(() => [409, apiError("conflict", { reason: "bucket_attached", apps: ["web"] })]);
    expect((await attached.cli(["buckets", "rm", "uploads", "--yes"])).code).toBe(11);
  });
});
