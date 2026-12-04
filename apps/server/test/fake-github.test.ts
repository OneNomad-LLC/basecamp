import { createHmac, timingSafeEqual } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { extract } from "tar";
import { signAppJwt } from "../src/github/jwt.ts";
import { startFakeGitHub, type FakeGitHub } from "./fake-github.ts";

const open: { close(): unknown }[] = [];
afterEach(async () => {
  for (const c of open.splice(0)) await c.close();
});

async function fake(): Promise<FakeGitHub> {
  const f = await startFakeGitHub();
  open.push(f);
  return f;
}

interface App { id: number; slug: string; pem: string; webhook_secret: string; owner: { login: string; type: string } }
interface Hook { headers: Record<string, string | string[] | undefined>; body: string }
async function listener(status = 200): Promise<{ url: string; got: Hook[] }> {
  const got: Hook[] = [];
  const s: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      got.push({ headers: req.headers, body: Buffer.concat(chunks).toString() });
      res.writeHead(status).end("ok");
    });
  });
  await new Promise<void>((ok) => s.listen(0, "127.0.0.1", ok));
  open.push({ close: () => new Promise<void>((ok) => { s.closeAllConnections(); s.close(() => ok()); }) });
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, got };
}

const signatureOk = (secret: string, h: Hook) => {
  const want = Buffer.from(`sha256=${createHmac("sha256", secret).update(h.body).digest("hex")}`);
  const have = Buffer.from(String(h.headers["x-hub-signature-256"] ?? ""));
  return want.length === have.length && timingSafeEqual(want, have);
};

const get = (url: string, token: string, scheme = "Bearer") =>
  fetch(url, { headers: { Authorization: `${scheme} ${token}`, Accept: "application/vnd.github+json" } });
const send = (method: string, url: string, token: string, body: unknown) =>
  fetch(url, { method, headers: { Authorization: `token ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });

/** Runs the manifest flow and the install page the way a browser would, returning what the server under test would store. */
async function connect(gh: FakeGitHub, hookUrl: string, state = "s1") {
  const manifest = {
    name: "Nomad Basecamp",
    url: "https://camp.example.com",
    hook_attributes: { url: hookUrl },
    redirect_url: "https://camp.example.com/github/manifest",
    setup_url: "https://camp.example.com/github/setup",
    public: false,
    default_permissions: { contents: "read", metadata: "read", statuses: "write", pull_requests: "write" },
    default_events: ["push", "pull_request"],
  };
  const reg = await fetch(`${gh.url}/settings/apps/new?state=${state}`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ manifest: JSON.stringify(manifest) }),
  });
  expect(reg.status).toBe(302);
  const redirect = new URL(reg.headers.get("location")!);
  expect(`${redirect.origin}${redirect.pathname}`).toBe(manifest.redirect_url);
  expect(redirect.searchParams.get("state")).toBe(state);

  const conv = await fetch(`${gh.url}/app-manifests/${redirect.searchParams.get("code")}/conversions`, { method: "POST" });
  expect(conv.status).toBe(201);
  const app = (await conv.json()) as App;
  return { app, redirectCode: redirect.searchParams.get("code")! };
}

describe("fake GitHub", () => {
  it("runs the manifest flow, app auth, an installation token, a tarball, a status and a signed push webhook", async () => {
    const hook = await listener();
    const gh = await fake();
    gh.addRepository({ fullName: "acme/site", files: { "index.html": "<h1>hi</h1>", "src/a.txt": "a" } });

    // Manifest flow
    const { app, redirectCode } = await connect(gh, hook.url);
    expect(app).toMatchObject({ slug: "nomad-basecamp", name: "Nomad Basecamp", owner: { login: "fake-user" } });
    for (const k of ["id", "client_id", "client_secret", "webhook_secret", "pem", "html_url"]) expect(app).toHaveProperty(k);
    expect(app.pem).toContain("BEGIN RSA PRIVATE KEY");
    // the code is single use
    expect((await fetch(`${gh.url}/app-manifests/${redirectCode}/conversions`, { method: "POST" })).status).toBe(404);

    // Install page
    const inst = await fetch(`${gh.url}/apps/${app.slug}/installations/new?account=acme&state=x`, { redirect: "manual" });
    expect(inst.status).toBe(302);
    const setup = new URL(inst.headers.get("location")!);
    expect(setup.origin + setup.pathname).toBe("https://camp.example.com/github/setup");
    expect(setup.searchParams.get("setup_action")).toBe("install");
    const installationId = Number(setup.searchParams.get("installation_id"));
    expect(installationId).toBeGreaterThan(0);

    // App auth with a JWT signed by the pem
    const jwt = signAppJwt(app.id, app.pem);
    const me = await get(`${gh.url}/app`, jwt);
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ id: app.id, slug: app.slug });
    const list = (await (await get(`${gh.url}/app/installations`, jwt)).json()) as { id: number; account: { login: string } }[];
    expect(list).toMatchObject([{ id: installationId, account: { login: "acme" } }]);

    // bad credentials
    const other = signAppJwt(app.id, (await connect(gh, hook.url, "s2")).app.pem);
    expect((await get(`${gh.url}/app`, other)).status).toBe(401);
    expect((await get(`${gh.url}/app`, signAppJwt(app.id, app.pem, Date.now() - 3600_000))).status).toBe(401);
    const denied = await get(`${gh.url}/app`, "nope");
    expect(denied.status).toBe(401);
    expect(await denied.json()).toEqual({ message: "A JSON web token could not be decoded", documentation_url: expect.any(String) });

    // Installation token
    const tokRes = await fetch(`${gh.url}/app/installations/${installationId}/access_tokens`, {
      method: "POST",
      headers: { Authorization: `Bearer ${jwt}` },
    });
    expect(tokRes.status).toBe(201);
    const { token, expires_at } = (await tokRes.json()) as { token: string; expires_at: string };
    expect(Date.parse(expires_at)).toBeGreaterThan(Date.now());

    const repos = (await (await get(`${gh.url}/installation/repositories`, token, "token")).json()) as { total_count: number; repositories: { full_name: string }[] };
    expect(repos.total_count).toBe(1);
    expect(repos.repositories[0]!.full_name).toBe("acme/site");
    expect((await get(`${gh.url}/repos/acme/nope`, token)).status).toBe(404);
    expect((await get(`${gh.url}/repos/acme/site`, "bad-token")).status).toBe(401);

    const branch = (await (await get(`${gh.url}/repos/acme/site/branches/main`, token)).json()) as { commit: { sha: string } };
    const sha = branch.commit.sha;
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    const commit = (await (await get(`${gh.url}/repos/acme/site/commits/main`, token)).json()) as { sha: string; commit: { message: string } };
    expect(commit).toMatchObject({ sha, commit: { message: "Initial commit" } });

    // Tarball: 302 to a gzip whose top folder is owner-repo-shortsha
    const tb = await fetch(`${gh.url}/repos/acme/site/tarball/main`, { headers: { Authorization: `Bearer ${token}` }, redirect: "manual" });
    expect(tb.status).toBe(302);
    const dl = await fetch(tb.headers.get("location")!);
    expect(dl.status).toBe(200);
    const dir = mkdtempSync(join(tmpdir(), "fake-gh-"));
    open.push({ close: () => rmSync(dir, { recursive: true, force: true }) });
    const file = join(dir, "a.tar.gz");
    writeFileSync(file, Buffer.from(await dl.arrayBuffer()));
    await extract({ file, cwd: dir });
    const top = `acme-site-${sha.slice(0, 7)}`;
    expect(readdirSync(dir).sort()).toEqual([top, "a.tar.gz"].sort());
    expect(readFileSync(join(dir, top, "index.html"), "utf8")).toBe("<h1>hi</h1>");
    expect(readFileSync(join(dir, top, "src", "a.txt"), "utf8")).toBe("a");

    // Status, and a pull request comment
    const st = await send("POST", `${gh.url}/repos/acme/site/statuses/${sha}`, token, { state: "success", context: "nomad/deploy", target_url: "https://x.example", description: "ok" });
    expect(st.status).toBe(201);
    expect(await st.json()).toMatchObject({ state: "success", context: "nomad/deploy" });
    expect((await send("POST", `${gh.url}/repos/acme/site/statuses/${sha}`, token, { state: "great" })).status).toBe(422);
    expect(gh.statuses("acme/site", sha)).toMatchObject([{ state: "success", context: "nomad/deploy", target_url: "https://x.example" }]);

    gh.push("acme/site", "feature", { create: true, files: { "src/a.txt": "b" } });
    const pr = gh.openPullRequest("acme/site", { branch: "feature", title: "Try it" });
    const cm = await send("POST", `${gh.url}/repos/acme/site/issues/${pr.number}/comments`, token, { body: "deploying" });
    expect(cm.status).toBe(201);
    const { id } = (await cm.json()) as { id: number };
    expect((await send("PATCH", `${gh.url}/repos/acme/site/issues/comments/${id}`, token, { body: "deployed" })).status).toBe(200);
    expect(gh.comments("acme/site", pr.number)).toMatchObject([{ body: "deployed", history: ["deploying"] }]);

    // Signed webhooks
    const pushed = gh.push("acme/site", "main", { files: { "index.html": "<h1>v2</h1>" }, message: "v2" });
    expect(pushed.sha).not.toBe(sha);
    const delivery = gh.pushEvent("acme/site", "main");
    const res = await gh.deliver(delivery);
    expect(res).toMatchObject({ status: 200, body: "ok" });
    const got = hook.got[0]!;
    expect(got.headers["x-github-event"]).toBe("push");
    expect(got.headers["x-github-delivery"]).toBe(delivery.id);
    expect(signatureOk(app.webhook_secret, got)).toBe(true);
    expect(JSON.parse(got.body)).toMatchObject({
      ref: "refs/heads/main",
      before: sha,
      after: pushed.sha,
      head_commit: { id: pushed.sha, message: "v2" },
      repository: { full_name: "acme/site", default_branch: "main", owner: { login: "acme" } },
      installation: { id: installationId },
    });

    // Bad signature, none, and a redelivery with the same id
    await gh.deliver(delivery, { signature: "bad" });
    await gh.deliver(delivery, { signature: "none" });
    await gh.deliver(delivery);
    expect(hook.got).toHaveLength(4);
    expect(signatureOk(app.webhook_secret, hook.got[1]!)).toBe(false);
    expect(hook.got[2]!.headers["x-hub-signature-256"]).toBeUndefined();
    expect(hook.got.map((h) => h.headers["x-github-delivery"])).toEqual(Array(4).fill(delivery.id));
    expect(signatureOk(app.webhook_secret, hook.got[3]!)).toBe(true);
  });

  it("models pull requests (same repository and fork), their webhooks, merges and installation scoping", async () => {
    const hook = await listener();
    const gh = await fake();
    gh.addRepository({ fullName: "acme/site", files: { "a.txt": "1" } });
    gh.addRepository({ fullName: "acme/other", files: { "a.txt": "1" } });
    const { app } = await connect(gh, hook.url);
    const inst = gh.install(app.slug, { account: "acme", repositories: ["acme/site"] });
    const tok = async () =>
      ((await (await fetch(`${gh.url}/app/installations/${inst.id}/access_tokens`, { method: "POST", headers: { Authorization: `Bearer ${signAppJwt(app.id, app.pem)}` } })).json()) as { token: string }).token;
    const token = await tok();

    // an installation sees only its repositories
    expect((await get(`${gh.url}/repos/acme/other`, token)).status).toBe(404);
    expect((await get(`${gh.url}/repos/acme/site`, token)).status).toBe(200);

    // pull request from a branch: opened, then synchronize after a push
    gh.push("acme/site", "feat", { create: true, files: { "a.txt": "2" } });
    const pr = gh.openPullRequest("acme/site", { branch: "feat" });
    const opened = gh.pullRequestEvent("acme/site", pr.number, "opened");
    expect(opened.payload).toMatchObject({ action: "opened", number: pr.number, pull_request: { state: "open", head: { ref: "feat", repo: { fork: false } }, base: { ref: "main" } } });
    const p2 = gh.push("acme/site", "feat", { files: { "a.txt": "3" } });
    const sync = gh.pullRequestEvent("acme/site", pr.number, "synchronize");
    expect(sync.payload).toMatchObject({ before: pr.head.sha, after: p2.sha, pull_request: { head: { sha: p2.sha } } });
    const res = await gh.deliver(sync);
    expect(res.status).toBe(200);
    expect(hook.got[0]!.headers["x-github-event"]).toBe("pull_request");

    // fork pull request
    const fpr = gh.openPullRequest("acme/site", { fork: { owner: "mallory", files: { "a.txt": "evil" } } });
    expect(gh.pullRequestEvent("acme/site", fpr.number, "opened").payload).toMatchObject({
      pull_request: { head: { repo: { fork: true, full_name: "mallory/site" }, sha: fpr.head.sha } },
    });
    expect(gh.pullRequest("acme/site", fpr.number).head.fork).toBe(true);
    // the fork's head commit can carry a status
    expect((await send("POST", `${gh.url}/repos/acme/site/statuses/${fpr.head.sha}`, token, { state: "pending" })).status).toBe(201);

    // close and merge
    gh.closePullRequest("acme/site", fpr.number);
    expect(gh.pullRequestEvent("acme/site", fpr.number, "closed").payload).toMatchObject({ pull_request: { state: "closed", merged: false } });
    const before = gh.branchSha("acme/site", "main");
    gh.mergePullRequest("acme/site", pr.number);
    expect(gh.branchSha("acme/site", "main")).not.toBe(before);
    expect(gh.pullRequestEvent("acme/site", pr.number, "closed").payload).toMatchObject({ pull_request: { state: "closed", merged: true } });

    // installation and ping events
    expect((await gh.deliver(gh.installationEvent(inst.id))).status).toBe(200);
    expect((await gh.deliver(gh.pingEvent())).status).toBe(200);
    expect(JSON.parse(hook.got.at(-2)!.body)).toMatchObject({ action: "created", installation: { id: inst.id }, repositories: [{ full_name: "acme/site" }] });
    expect(hook.got.at(-1)!.headers["x-github-event"]).toBe("ping");

    // expired installation tokens
    gh.expireInstallationTokens();
    expect((await get(`${gh.url}/repos/acme/site`, token)).status).toBe(401);
  });

  it("refuses what the app was not granted, and runs several fakes at once", async () => {
    const a = await fake();
    const b = await fake();
    expect(a.url).not.toBe(b.url);
    a.addRepository({ fullName: "acme/site", files: { "x": "1" } });
    const reg = await fetch(`${a.url}/organizations/acme/settings/apps/new`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ manifest: JSON.stringify({ name: "ro", url: "https://x.example", redirect_url: "https://x.example/cb", default_permissions: { contents: "read" } }) }),
    });
    const code = new URL(reg.headers.get("location")!).searchParams.get("code");
    const app = (await (await fetch(`${a.url}/app-manifests/${code}/conversions`, { method: "POST" })).json()) as App;
    expect(app.owner).toMatchObject({ login: "acme", type: "Organization" });
    const inst = a.install(app.slug, { account: "acme" });
    const { token } = (await (await fetch(`${a.url}/app/installations/${inst.id}/access_tokens`, { method: "POST", headers: { Authorization: `Bearer ${signAppJwt(app.id, app.pem)}` } })).json()) as { token: string };
    const sha = a.branchSha("acme/site", "main");
    const res = await send("POST", `${a.url}/repos/acme/site/statuses/${sha}`, token, { state: "success" });
    expect(res.status).toBe(403);
    // the other fake knows nothing of this app
    expect((await get(`${b.url}/app`, signAppJwt(app.id, app.pem))).status).toBe(401);
  });
});
