import { afterEach, describe, expect, it } from "vitest";
import { apiError } from "@nomad-deploy/schema/errors";
import { idPrefixes, newId } from "@nomad-deploy/schema/ids";
import { routeList } from "@nomad-deploy/schema/routes/registry";
import { createClient } from "../src/client.ts";
import {
  isNomadApiError, isNomadContractError, isNomadNetworkError, isNomadTimeoutError, isNomadUnexpectedResponseError, NomadApiError, type NomadTimeoutError,
} from "../src/errors.ts";
import type { UploadSource } from "../src/multipart.ts";
import { parseSse } from "../src/sse.ts";
import { json, startWire, type Handler } from "./wire.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(cleanups.splice(0).map((c) => c())); });

async function setup(handler: Handler, options: Parameters<typeof createClient>[0] extends infer O ? Partial<O> : never = {}) {
  const wire = await startWire(handler);
  cleanups.push(wire.close);
  return { wire, client: createClient({ baseUrl: wire.url, token: "nd_test_token", ...options }) };
}

const project = () => ({
  id: newId(idPrefixes.project), organisationId: newId(idPrefixes.organisation),
  name: "Shop", slug: "shop", createdAt: new Date().toISOString(),
});

describe("the client surface", () => {
  it("has a method for every operation id in the contract and no others", () => {
    const client = createClient({ baseUrl: "http://x" });
    expect(Object.keys(client).sort()).toEqual(routeList.map((r) => r.operationId).sort());
  });

});

describe("JSON calls", () => {
  it("sends params, query, body, token and user agent, and returns the validated response", async () => {
    const created = project();
    const { client, wire } = await setup((_req, res) => json(res, 201, created, { "x-request-id": "r1" }));
    const out = await client.projectsCreate({ body: { name: "Shop" } });
    expect(out).toEqual(created);
    const [req] = wire.seen;
    expect(req?.method).toBe("POST");
    expect(req?.url).toBe("/v1/projects");
    expect(req?.headers.authorization).toBe("Bearer nd_test_token");
    expect(req?.headers["content-type"]).toBe("application/json");
    expect(req?.headers["user-agent"]).toBe("nomad-deploy-sdk");
    expect(JSON.parse(req?.body.toString() ?? "")).toEqual({ name: "Shop" });
  });

  it("fills path params (url-encoded) and sends query values", async () => {
    const { client, wire } = await setup((_req, res) => json(res, 200, { items: [], nextCursor: null }));
    await client.deploymentsList({ params: { project: "my shop", app: "web" }, query: { limit: 5, status: "live" } });
    expect(wire.seen[0]?.url).toBe("/v1/projects/my%20shop/apps/web/deployments?limit=5&status=live");
  });

  it("takes a custom user agent and trims a trailing slash on the base url", async () => {
    const { wire } = await setup((_req, res) => json(res, 200, { status: "ok", version: "1", checks: {} }));
    const client = createClient({ baseUrl: `${wire.url}/`, userAgent: "nd-cli/1" });
    await client.health();
    expect(wire.seen[0]?.url).toBe("/v1/health");
    expect(wire.seen[0]?.headers["user-agent"]).toBe("nd-cli/1");
    expect(wire.seen[0]?.headers.authorization).toBeUndefined();
  });

  it("dry run sends ?dryRun=true and returns the plan", async () => {
    const plan = { dryRun: true, summary: "Would delete project", wouldDo: [{ action: "delete project", target: "shop" }], warnings: [] };
    const { client, wire } = await setup((_req, res) => json(res, 200, plan));
    const out = await client.projectsDelete({ params: { project: "shop" }, dryRun: true });
    expect(out.wouldDo[0]?.action).toBe("delete project");
    expect(wire.seen[0]?.method).toBe("DELETE");
    expect(wire.seen[0]?.url).toBe("/v1/projects/shop?dryRun=true");
  });
});

describe("errors", () => {
  it("throws a NomadApiError carrying the ApiError and the request id", async () => {
    const err = apiError("not_found");
    const { client } = await setup((_req, res) => json(res, 404, err, { "x-request-id": "req-42" }));
    const thrown = await client.projectsGet({ params: { project: "nope" } }).catch((e: unknown) => e);
    expect(isNomadApiError(thrown)).toBe(true);
    const e = thrown as NomadApiError;
    expect(e.code).toBe("not_found");
    expect(e.status).toBe(404);
    expect(e.hint).toBe(err.hint);
    expect(e.requestId).toBe("req-42");
    expect(e.error).toEqual(err);
  });

  it("throws a NomadUnexpectedResponseError for HTML from a proxy", async () => {
    const { client } = await setup((_req, res) => { res.writeHead(502, { "content-type": "text/html" }); res.end("<html><body>Bad Gateway</body></html>"); });
    const thrown = await client.health().catch((e: unknown) => e);
    expect(isNomadUnexpectedResponseError(thrown)).toBe(true);
    expect(isNomadApiError(thrown)).toBe(false);
    expect(thrown).toMatchObject({ status: 502 });
    expect((thrown as Error).message).toContain("Bad Gateway");
  });

  it("throws a NomadUnexpectedResponseError for invalid JSON on success", async () => {
    const { client } = await setup((_req, res) => { res.writeHead(200); res.end("{not json"); });
    const thrown = await client.health().catch((e: unknown) => e);
    expect(isNomadUnexpectedResponseError(thrown)).toBe(true);
  });

  it("throws a NomadNetworkError when nothing answers", async () => {
    const wire = await startWire(() => {});
    const url = wire.url;
    await wire.close();
    const thrown = await createClient({ baseUrl: url }).health().catch((e: unknown) => e);
    expect(isNomadNetworkError(thrown)).toBe(true);
    expect(thrown).not.toBeInstanceOf(TypeError);
    expect((thrown as Error).message).toContain(url);
  });

  describe("timeouts", () => {
    const never: Handler = () => {}; // a server that takes the request and never answers

    it("a per-call timeoutMs ends a request nothing answers, with a NomadTimeoutError (a NomadNetworkError) that says so", async () => {
      const { client } = await setup(never);
      const started = Date.now();
      const thrown = await client.health({ timeoutMs: 100 }).catch((e: unknown) => e);
      expect(Date.now() - started).toBeLessThan(3000);
      expect(isNomadTimeoutError(thrown)).toBe(true);
      expect(isNomadNetworkError(thrown)).toBe(true);
      expect((thrown as Error).message).toMatch(/no answer within \d+ seconds/);
      expect((thrown as NomadTimeoutError).timeoutMs).toBe(100);
    });

    it("the client-wide default applies, and a call's own value wins", async () => {
      const { client, wire } = await setup(never, { timeoutMs: 100 });
      expect(isNomadTimeoutError(await client.health().catch((e: unknown) => e))).toBe(true);
      const slow = client.health({ timeoutMs: 700 }).catch((e: unknown) => e);
      await new Promise((r) => setTimeout(r, 300));
      expect(wire.seen.length).toBe(2); // still waiting at 300 ms: the default did not cut it short
      expect(isNomadTimeoutError(await slow)).toBe(true);
    });

    it("covers a body that stops part-way, and leaves a fast answer alone", async () => {
      const { client } = await setup((req, res) => {
        if (req.url.endsWith("/health")) { res.writeHead(200, { "content-type": "application/json" }); res.write('{"status":'); return; }
        json(res, 200, project());
      });
      expect(isNomadTimeoutError(await client.health({ timeoutMs: 150 }).catch((e: unknown) => e))).toBe(true);
      expect(await client.projectsList({ timeoutMs: 5000 }).catch((e: unknown) => e)).not.toSatisfy(isNomadTimeoutError);
    });

    it("an abort by the caller is still the caller's abort, not a timeout", async () => {
      const { client } = await setup(never);
      const ac = new AbortController();
      const pending = client.health({ timeoutMs: 5000, signal: ac.signal }).catch((e: unknown) => e);
      setTimeout(() => ac.abort(), 50);
      expect(isNomadTimeoutError(await pending)).toBe(false);
    });

    it("never times out a stream", async () => {
      const { client } = await setup(async (_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        await new Promise((r) => setTimeout(r, 400));
        res.write(`event: end\ndata: ${JSON.stringify({ reason: "finished" })}\n\n`);
        res.end();
      }, { timeoutMs: 100 });
      const events = [];
      for await (const e of client.deploymentLogStream({ params: { deploymentId: newId(idPrefixes.deployment) } })) events.push(e.event);
      expect(events).toEqual(["end"]);
    });
  });

  it("fails loudly when the response does not match the contract, and validation can be switched off", async () => {
    const { client, wire } = await setup((_req, res) => json(res, 200, { status: "fine" }, { "x-request-id": "r9" }));
    const thrown = await client.health().catch((e: unknown) => e);
    expect(isNomadContractError(thrown)).toBe(true);
    expect((thrown as Error).message).toContain("health");
    expect(thrown).toMatchObject({ requestId: "r9" });

    const lax = createClient({ baseUrl: wire.url, validate: false });
    expect(await lax.health()).toEqual({ status: "fine" });
    expect(await client.health({ validate: false })).toEqual({ status: "fine" });
  });
});

describe("uploads", () => {
  const bytes = new Uint8Array(300_000).map((_, i) => (i * 31) % 251);
  const upload = { id: newId(idPrefixes.sourceUpload), organisationId: newId(idPrefixes.organisation), appId: newId(idPrefixes.app), sizeBytes: bytes.length, fileCount: 1, createdAt: new Date().toISOString() };

  const run = async (file: UploadSource) => {
    let received: { name: string; data: Uint8Array } | undefined;
    const { client, wire } = await setup(async (req, res) => {
      const form = await new Response(req.body, { headers: { "content-type": String(req.headers["content-type"]) } }).formData();
      const f = form.get("file") as File;
      received = { name: f.name, data: new Uint8Array(await f.arrayBuffer()) };
      json(res, 201, upload);
    });
    const out = await client.uploadsCreate({ params: { project: "shop", app: "web" }, body: { file, filename: "src.tar.gz" } });
    expect(out.sizeBytes).toBe(bytes.length);
    expect(wire.seen[0]?.url).toBe("/v1/projects/shop/apps/web/uploads");
    expect(received?.name).toBe("src.tar.gz");
    expect(Buffer.from(received?.data ?? []).equals(Buffer.from(bytes))).toBe(true);
  };

  it("sends a Blob", () => run(new Blob([bytes])));
  it("sends a Uint8Array", () => run(bytes));
  it("sends a ReadableStream in pieces", () => {
    let i = 0;
    return run(new ReadableStream<Uint8Array>({
      pull(c) {
        if (i >= bytes.length) return c.close();
        c.enqueue(bytes.subarray(i, i + 65_536));
        i += 65_536;
      },
    }));
  });
  it("sends an async iterable", () => run((async function* () { yield bytes.subarray(0, 1000); yield bytes.subarray(1000); })()));
});

const logLine = (line: string) => ({ timestamp: new Date().toISOString(), stream: "stdout", line });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("streams", () => {
  it("yields typed events across mid-line chunks and heartbeats, and stops on the end event", async () => {
    const { client, wire } = await setup(async (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": connected\n\n");
      const a = `event: log\ndata: ${JSON.stringify(logLine("one"))}\n\n`;
      res.write(a.slice(0, 9)); await sleep(15);
      res.write(a.slice(9, 30)); await sleep(15);
      res.write(`${a.slice(30)}: ping\n\n`); await sleep(15);
      res.write(`event: log\r\ndata: ${JSON.stringify(logLine("two"))}\r\n\r\n`);
      res.write(`event: end\ndata: ${JSON.stringify({ reason: "finished" })}\n\n`);
      res.write(`event: log\ndata: ${JSON.stringify(logLine("after the end"))}\n\n`);
      await sleep(5000); // the client must not wait for this
      res.end();
    });
    const started = Date.now();
    const events = [];
    for await (const e of client.deploymentLogStream({ params: { deploymentId: newId(idPrefixes.deployment) }, query: { since: "2026-01-01T00:00:00.000Z" } })) events.push(e);
    expect(Date.now() - started).toBeLessThan(4000);
    expect(events.map((e) => (e.event === "log" ? e.data.line : e.data.reason))).toEqual(["one", "two", "finished"]);
    expect(wire.seen[0]?.headers.accept).toBe("text/event-stream");
    expect(wire.seen[0]?.url).toContain("/logs/stream?since=2026-01-01T00%3A00%3A00.000Z");
  });

  it("ends quietly when the caller aborts", async () => {
    const { client } = await setup((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`event: log\ndata: ${JSON.stringify(logLine("first"))}\n\n`);
    });
    const ac = new AbortController();
    const lines: string[] = [];
    for await (const e of client.runtimeLogStream({ params: { project: "shop", app: "web" }, signal: ac.signal })) {
      if (e.event === "log") lines.push(e.data.line);
      ac.abort();
    }
    expect(lines).toEqual(["first"]);
  });

  it("ends quietly when aborted before any event arrives", async () => {
    const { client } = await setup((_req, res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.write(": hi\n\n"); });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const events = [];
    for await (const e of client.runtimeLogStream({ params: { project: "shop", app: "web" }, signal: ac.signal })) events.push(e);
    expect(events).toEqual([]);
  });

  it("throws the typed error when the stream request is refused", async () => {
    const { client } = await setup((_req, res) => json(res, 403, apiError("missing_scope", { scope: "logs:read" })));
    await expect((async () => { for await (const e of client.runtimeLogStream({ params: { project: "shop", app: "web" } })) void e; })())
      .rejects.toMatchObject({ code: "missing_scope" });
  });
});

describe("upload idle limit (C9)", () => {
  const slowChunks = (count: number, gapMs: number, stallAfter = Infinity) =>
    (async function* () {
      for (let i = 0; i < count; i++) {
        if (i === stallAfter) await new Promise((r) => setTimeout(r, 2000));
        await new Promise((r) => setTimeout(r, gapMs));
        yield new Uint8Array(1024);
      }
    })();
  const accept = (_req: unknown, res: Parameters<Handler>[1]) => json(res, 201, { ok: true });
  const params = { project: "p", app: "a" };

  it("never cuts off an upload while bytes keep moving, however long it takes in all", async () => {
    const { client } = await setup(accept, { uploadIdleTimeoutMs: 150, timeoutMs: 100, validate: false });
    const started = Date.now();
    await client.uploadsCreate({ params, body: { file: slowChunks(12, 40), filename: "a.tar.gz" } });
    expect(Date.now() - started).toBeGreaterThan(400); // much longer than either limit
  });

  it("gives up when the upload stalls, with a timeout error that says it was the idle limit", async () => {
    const { client } = await setup(accept, { uploadIdleTimeoutMs: 150, validate: false });
    const e = await client.uploadsCreate({ params, body: { file: slowChunks(5, 10, 2), filename: "a.tar.gz" } }).catch((x: unknown) => x);
    expect(isNomadTimeoutError(e)).toBe(true);
    expect((e as NomadTimeoutError).idle).toBe(true);
  });

  it("ordinary calls keep the total limit", async () => {
    const { client } = await setup(() => {}, { timeoutMs: 100, uploadIdleTimeoutMs: 5000 });
    expect(isNomadTimeoutError(await client.projectsList().catch((x: unknown) => x))).toBe(true);
  });
});

describe("parseSse", () => {
  const parse = async (chunks: string[]) => {
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({ start(c) { for (const ch of chunks) c.enqueue(enc.encode(ch)); c.close(); } });
    const out = [];
    for await (const m of parseSse(body)) out.push(m);
    return out;
  };

  it("joins multi-line data, defaults the event name and ignores comments and unknown fields", async () => {
    expect(await parse([": hi\n\nid: 7\nretry: 5\ndata: a\ndata: b\n\nevent: x\ndata:c\n\n"])).toEqual([
      { event: "message", data: "a\nb" },
      { event: "x", data: "c" },
    ]);
  });

  it("handles \\r\\n split between chunks and drops a half-received event", async () => {
    expect(await parse(["event: a\r", "\ndata: 1\r", "\n\r", "\nevent: b\ndata: 2"])).toEqual([{ event: "a", data: "1" }]);
  });

  it("does not break a multi-byte character split across chunks", async () => {
    const bytes = new TextEncoder().encode("data: é\n\n");
    const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes.slice(0, 7)); c.enqueue(bytes.slice(7)); c.close(); } });
    const out = [];
    for await (const m of parseSse(body)) out.push(m);
    expect(out).toEqual([{ event: "message", data: "é" }]);
  });
});
