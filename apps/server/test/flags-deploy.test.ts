import { beforeEach, describe, expect, it } from "vitest";
import { createFlags } from "@onenomad/flags";
import { flagSchema } from "@onenomad/schema/entities/flag";
import { routes } from "@onenomad/schema/routes/registry";
import { ensureFlagsToken, flagsBaseUrlFor } from "../src/flags/store.ts";
import { envRecord, envVarsFor, secretValues, snapshotEnv, varsOfSnapshot } from "../src/projects/env-vars.ts";
import { seedDeployable } from "./deploy-seed.ts";
import { withTestApp } from "./app.ts";

// What a deployed app gets for flags (task 8.6): the two variables, and the SDK reading a flag with them. The deployed app is stood in for by
// the SDK running here with exactly the variables a deploy would give it, over the real routes; a real container is the phase's end-to-end test (8.7).
const t = withTestApp();
beforeEach(() => t.reset());
const urls = { flagsBaseUrl: "https://camp.example.com" };

async function seed() {
  const owner = await t.signedInOwner();
  const s = await seedDeployable(t.db, owner.organisationId, { projectSlug: "shop", appSlug: "web" });
  return { owner, s };
}
const setEnv = (owner: Awaited<ReturnType<typeof seed>>["owner"], body: Record<string, unknown>) =>
  t.call(routes.flagsEnvironmentUpdate, { as: owner, params: { project: "shop", flag: "new-checkout", environment: "production" }, body: body as never });

describe("the variables a deploy gives an app", () => {
  it("gives CAMP_FLAGS_URL and a secret, runtime-only CAMP_FLAGS_TOKEN, one token per environment, the same each time", async () => {
    const { s } = await seed();
    const one = await snapshotEnv(t.db, t.deps.key, s.app.id, "production", urls);
    const url = one.vars.find((v) => v.key === "CAMP_FLAGS_URL")!;
    const token = one.vars.find((v) => v.key === "CAMP_FLAGS_TOKEN")!;
    expect(url).toMatchObject({ value: "https://camp.example.com/v1/flags/definitions?environment=production", secret: false, runtimeOnly: true });
    expect(token).toMatchObject({ secret: true, runtimeOnly: true });
    expect(token.value).toMatch(/^cfl_/);
    expect(secretValues(one.vars)).toContain(token.value); // masked in build logs and diagnosis like any secret
    expect((await snapshotEnv(t.db, t.deps.key, s.app.id, "production", urls)).hash).toBe(one.hash);
    const preview = await snapshotEnv(t.db, t.deps.key, s.app.id, "preview", urls);
    expect(preview.vars.find((v) => v.key === "CAMP_FLAGS_URL")!.value).toContain("environment=preview");
    expect(preview.vars.find((v) => v.key === "CAMP_FLAGS_TOKEN")!.value).not.toBe(token.value);
  });

  it("makes one token when two first deploys ask at once", async () => {
    const { s } = await seed();
    const owner = { id: s.app.id, organisationId: s.app.organisationId, projectId: s.app.projectId };
    const [a, b] = await Promise.all([ensureFlagsToken(t.db, t.deps.key, owner, "production", new Date()), ensureFlagsToken(t.db, t.deps.key, owner, "production", new Date())]);
    expect(a.token).toMatch(/^cfl_/);
    expect(b.token).toBe(a.token);
  });

  it("gives nothing without an address, and the app's own variable of that name wins", async () => {
    const { owner, s } = await seed();
    expect((await envVarsFor(t.db, t.deps.key, s.app.id, "production")).vars).toEqual([]);
    const set = await t.call(routes.envSet, { as: owner, params: { project: "shop", app: "web", kind: "production" }, body: { key: "CAMP_FLAGS_URL", value: "http://mine" } as never });
    expect(set.statusCode, set.body).toBeLessThan(300);
    const vars = envRecord((await snapshotEnv(t.db, t.deps.key, s.app.id, "production", urls)).vars);
    expect(vars.CAMP_FLAGS_URL).toBe("http://mine");
    expect(vars.CAMP_FLAGS_TOKEN).toMatch(/^cfl_/);
  });

  it("keeps them in the deployment's snapshot, encrypted, so a rollback starts with the token it had", async () => {
    const { s } = await seed();
    const snap = await snapshotEnv(t.db, t.deps.key, s.app.id, "production", urls);
    expect(snap.stored).not.toContain("cfl_");
    expect(varsOfSnapshot(snap.stored, t.deps.key).map((v) => v.key)).toEqual(["CAMP_FLAGS_TOKEN", "CAMP_FLAGS_URL"]);
  });

  it("names a development server's address the way a container reaches it", () => {
    expect(flagsBaseUrlFor("https://camp.example.com/")).toBe("https://camp.example.com");
    expect(flagsBaseUrlFor("http://203.0.113.5:8080")).toBe("http://203.0.113.5:8080");
    expect(flagsBaseUrlFor("http://localhost:3000")).toBe("http://host.docker.internal:3000");
  });
});

describe("an app reading a flag with what a deploy gave it", () => {
  it("sees a 50% rollout, then the flag turned off, with no redeploy, and keeps the last answer when the server is gone", async () => {
    const { owner, s } = await seed();
    expect((await t.call(routes.flagsCreate, { as: owner, params: { project: "shop" }, body: { slug: "new-checkout", type: "boolean" } as never })).statusCode).toBe(201);
    const on = await setEnv(owner, { enabled: true, rollout: { split: [{ variant: "on", percent: 50 }, { variant: "off", percent: 50 }] } });
    expect(flagSchema.parse(on.json()).environments[0]!.enabled).toBe(true);

    // The deploy's variables, as the container would have them, and a fetch that goes to the real route.
    const env = envRecord((await snapshotEnv(t.db, t.deps.key, s.app.id, "production", urls)).vars);
    let serverUp = true;
    const requests: { status: number; ifNoneMatch: string | undefined }[] = [];
    const viaRoutes = (async (input: string | URL | Request, init?: RequestInit) => {
      if (!serverUp) throw new TypeError("fetch failed");
      const res = await t.app.inject({ method: "GET", url: String(input).replace(urls.flagsBaseUrl, ""), headers: init?.headers as Record<string, string> });
      requests.push({ status: res.statusCode, ifNoneMatch: (init?.headers as Record<string, string>)["if-none-match"] });
      return new Response(res.statusCode === 304 ? null : res.body, { status: res.statusCode, headers: res.headers as Record<string, string> });
    }) as typeof fetch;
    const flags = createFlags({ url: env.CAMP_FLAGS_URL!, token: env.CAMP_FLAGS_TOKEN!, fetch: viaRoutes });
    try {
      const keys = Array.from({ length: 400 }, (_, i) => `user-${i}`);
      const share = async () => (await Promise.all(keys.map((k) => flags.get("new-checkout", { userId: k }, false)))).filter(Boolean).length / keys.length;
      expect(Math.abs((await share()) - 0.5)).toBeLessThan(0.1);

      await setEnv(owner, { enabled: false });
      await flags.refresh();
      expect(await share()).toBe(0);
      expect(requests.map((r) => r.status)).toEqual([200, 200]);
      await flags.refresh();
      expect(requests.at(-1)).toMatchObject({ status: 304, ifNoneMatch: expect.stringMatching(/^"/) });

      serverUp = false;
      await flags.refresh();
      expect(await flags.get("new-checkout", { userId: "user-1" }, true)).toBe(false); // the last good definitions
    } finally { flags.close(); }
  });
});
