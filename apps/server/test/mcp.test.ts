import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { uploadPath } from "../src/build/upload.ts";
import { auditEvent, deployment, envVar } from "../src/db/schema.ts";
import { seedDeployable, seedDeployment, seedUploadRow } from "./deploy-seed.ts";
import { withTestApp } from "./app.ts";

// The rollback plan checks that the old image is on the server; there is no Docker in this test.
vi.mock("../src/docker/images.ts", async (original) => ({ ...(await original<typeof import("../src/docker/images.ts")>()), inspectImage: async () => ({}) }));

// A real MCP client (Streamable HTTP, a bearer token) against the real server: /mcp (task 3.5).
const t = withTestApp();
const open: Client[] = [];
let listening: Promise<string> | undefined;
const listen = () => (listening ??= t.listen());

async function connect(secret: string) {
  const base = await listen();
  const mcp = new Client({ name: "test", version: "0.0.0" });
  await mcp.connect(new StreamableHTTPClientTransport(new URL("/mcp", base), { authProvider: { token: async () => secret } }));
  open.push(mcp);
  return mcp;
}
const call = (mcp: Client, name: string, args: Record<string, unknown>) => mcp.callTool({ name, arguments: args });

async function setup() {
  const owner = await t.signedInOwner();
  const s = await seedDeployable(t.db, owner.organisationId);
  const token = await t.tokenFor(owner);
  return { owner, s, token, args: { project: "proj", app: "web" } };
}

const rpc = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
const rpcHeaders = { "content-type": "application/json", accept: "application/json, text/event-stream" };

describe("the /mcp endpoint", () => {
  beforeEach(() => t.reset());
  afterEach(async () => { await Promise.all(open.splice(0).map((c) => c.close().catch(() => undefined))); });

  it("lists the tools (never deploy_folder) and answers whoami and list_projects", async () => {
    const { token } = await setup();
    const mcp = await connect(token.secret);
    const names = (await mcp.listTools()).tools.map((x) => x.name);
    expect(names).toContain("rollback");
    expect(names).not.toContain("deploy_folder");
    const me = await call(mcp, "whoami", {});
    expect(me.isError).toBeFalsy();
    expect(me.structuredContent).toMatchObject({ token: { scopes: ["deploy", "logs:read", "rollback"] } });
    const projects = await call(mcp, "list_projects", {});
    expect(projects.isError).toBeFalsy();
    expect(JSON.stringify(projects.structuredContent)).toContain("proj");
  });

  it("a dry-run rollback returns the plan and changes nothing", async () => {
    const { owner, s, token, args } = await setup();
    await seedDeployment(t.db, s, owner.userId, { status: "superseded", image: "nomad/x:old", index: 0, steps: [{ name: "switch_traffic", status: "succeeded", startedAt: null, finishedAt: null }] });
    await seedDeployment(t.db, s, owner.userId, { status: "live", image: "nomad/x:new", index: 1 });
    const r = await call(await connect(token.secret), "rollback", { ...args, dry_run: true });
    expect(r.isError, JSON.stringify(r)).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ dryRun: true, plan: { wouldDo: expect.any(Array) } });
    expect(await t.db.select().from(deployment).where(eq(deployment.status, "live"))).toHaveLength(1);
    expect(await t.db.select().from(auditEvent).where(eq(auditEvent.action, "app.rollback"))).toHaveLength(0);
  });

  it("a real set_env_vars and redeploy change things and are audited as the token", async () => {
    const { owner, s, token, args } = await setup();
    const up = await seedUploadRow(t.db, s);
    await mkdir(join(t.deps.config.dataDir, "uploads"), { recursive: true });
    await writeFile(uploadPath(t.deps.config.dataDir, up.id), "archive");
    await seedDeployment(t.db, s, owner.userId, { status: "live", index: 0, sourceUploadId: up.id, ref: up.id });
    const mcp = await connect(token.secret);

    const env = await call(mcp, "set_env_vars", { ...args, environment: "production", variables: [{ key: "GREETING", value: "hi" }] });
    expect(env.isError, JSON.stringify(env)).toBeFalsy();
    expect(await t.db.select().from(envVar).where(eq(envVar.key, "GREETING"))).toHaveLength(1);

    const re = await call(mcp, "redeploy", args);
    expect(re.isError, JSON.stringify(re)).toBeFalsy();
    expect(await t.db.select().from(deployment)).toHaveLength(2);

    const events = (await t.db.select().from(auditEvent)).filter((e) => e.actorTokenId === token.tokenId);
    expect(events.map((e) => e.action)).toEqual(expect.arrayContaining(["deployment.create"]));
    expect(events.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(events)).not.toContain(token.secret);
  });

  it("a token without the scope gets missing_scope as a tool error", async () => {
    const { token, args } = await setup();
    const mcp = await connect(token.secret);
    const del = await call(mcp, "remove_domain", { ...args, domain: "shop.example.com" });
    expect(del.isError).toBe(true);
    expect(JSON.stringify(del)).toContain("missing_scope");
    const dom = await call(mcp, "add_domain", { ...args, hostname: "shop.example.com" });
    expect(dom.isError).toBe(true);
    expect(JSON.stringify(dom)).toContain("missing_scope");
  });

  it("a bad or missing token is a 401 with a WWW-Authenticate challenge", async () => {
    const base = await listen();
    for (const authorization of [undefined, "Bearer camp_not-a-token"]) {
      const res = await fetch(new URL("/mcp", base), { method: "POST", headers: { ...rpcHeaders, ...(authorization && { authorization }) }, body: rpc });
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe('Bearer realm="Nomad Basecamp"');
    }
  });

  it("a session cookie alone is not accepted", async () => {
    const owner = await t.signedInOwner();
    const base = await listen();
    const res = await fetch(new URL("/mcp", base), { method: "POST", headers: { ...rpcHeaders, cookie: owner.cookie, origin: base }, body: rpc });
    expect(res.status).toBe(401);
  });

  it("GET and DELETE answer 405", async () => {
    const { token } = await setup();
    const base = await listen();
    for (const method of ["GET", "DELETE"]) {
      const res = await fetch(new URL("/mcp", base), { method, headers: { authorization: `Bearer ${token.secret}` } });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
    }
  });
});
