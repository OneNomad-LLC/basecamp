import { ApiException, apiError } from "@nomad-deploy/schema/errors";
import { routes } from "@nomad-deploy/schema/routes/registry";
import type { Registrar } from "../../../src/http/handle.ts";

// Test-only handlers on real contract routes. The `x-case` request header picks the behaviour,
// so one fixture covers every guard. Responses are cast because the point is the shell, not the shapes.
const as = <T>(v: unknown) => v as T;

export default (handle: Registrar) => {
  // Shell-authorised (no path parameters).
  handle(routes.authMe, async ({ principal, request }) => {
    const c = request.headers["x-case"];
    if (c === "throw-api") throw new ApiException(apiError("conflict", { reason: "slug_taken", slug: "test" }));
    if (c === "throw-plain") throw new Error("secret detail /srv/data/key.pem");
    return as({ kind: principal?.kind, userId: principal?.userId });
  });

  handle(routes.projectsCreate, async (ctx) => {
    if (ctx.request.headers["x-case"] === "rate") ctx.rateLimit({ key: `${ctx.ip}:probe`, max: 2, windowMs: 60_000 });
    if (ctx.dryRun) return ctx.plan({ summary: "would create", wouldDo: [{ action: "create project", target: ctx.body.name }] });
    return as({ name: ctx.body.name });
  });

  // Handler-authorised (a path parameter names the row).
  handle(routes.projectsGet, async (ctx) => {
    const c = ctx.request.headers["x-case"];
    if (c === "forget") return as({ project: ctx.params.project, authorized: false });
    await ctx.authorize({ organisationId: ctx.principal!.organisationId, projectId: ctx.params.project });
    return as({ project: ctx.params.project });
  });

  handle(routes.projectsUpdate, async (ctx) => {
    const c = ctx.request.headers["x-case"];
    await ctx.authorize({ organisationId: ctx.principal!.organisationId, projectId: ctx.params.project });
    if (c === "plans") return ctx.plan({ summary: "would rename", wouldDo: [{ action: "rename", target: ctx.params.project }], warnings: ["careful"] });
    if (c === "bad-plan") return ctx.plan({ summary: "x", wouldDo: [{ target: "no action" }] } as never);
    if (c === "plan-when-real") return ctx.plan({ summary: "x", wouldDo: [] });
    return as({ performed: true });
  });

  handle(routes.deploymentsLogsStream, async (ctx) => {
    await ctx.authorize({ organisationId: ctx.principal!.organisationId, projectId: null });
    if (ctx.request.headers["x-case"] === "no-stream") return;
    const s = ctx.stream();
    s.send("log", { timestamp: new Date().toISOString(), stream: "stdout", line: "first", step: null });
    await new Promise<void>((resolve) => s.signal.addEventListener("abort", () => resolve()));
    // The handler ended because the client went away: the test reads this flag.
    (globalThis as { __sseEnded?: boolean }).__sseEnded = true;
  });
};
