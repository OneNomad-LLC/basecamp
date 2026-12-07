import { protectionLimits, protectionMethods, protectionModes, type Protection } from "@onenomad/schema/entities/protection";
import { z } from "zod";
import { project, tool, written, read, dry, dropUndefined, type ToolDef } from "./kit.ts";

// Deployment protection: whether visitors must sign in (as a member of the project) or type a shared password before a project's previews, or previews and production, answer.
// The password goes in and is never returned or shown.
const line = (slug: string, p: Protection): string =>
  `${slug}: ${p.mode === "off" ? "not protected" : `${p.mode === "all" ? "previews and production (custom domains included)" : "previews"} protected by ${p.method === "signin" ? "sign-in (members of the project)" : `a shared password (${p.passwordSet ? "saved" : "not set"})`}`}${!p.available && p.mode !== "off" ? "; this server cannot enforce it yet (needs an upgrade)" : ""}.`;

export const protectionTools: ToolDef[] = [
  tool({
    name: "get_protection", title: "Get a project's deployment protection", ops: ["protectionGet"], input: z.object({ project }),
    description: "How the project's addresses are protected: `mode` (`off`, `previews`, or `all` = previews and production, custom domains included), `method` (`signin`: a member of the project signs in to Basecamp, the owner counts; `password`: one shared password), `passwordSet` (the password itself is never shown) and `available` (false when the server was installed before protection existed and cannot enforce it). New projects start with previews protected by sign-in; older projects are off. Any member may read. Returns `{ mode, method, passwordSet, available, updatedAt }`.",
    run: async (a, { client, signal }) => { const p = await client.protectionGet({ params: { project: a.project }, signal }); return read(p, line(a.project, p)); },
  }),
  tool({
    name: "set_protection", title: "Change a project's deployment protection", ops: ["protectionSet"], idempotent: true,
    input: z.object({
      project,
      mode: z.enum(protectionModes).optional().describe("`off`, `previews` (every preview address), or `all` (previews, production and custom domains: anything that calls the app without a browser, such as a webhook, is turned away)."),
      method: z.enum(protectionMethods).optional().describe("`signin` (members of the project) or `password` (one shared password)."),
      password: z.string().min(protectionLimits.passwordMin).max(protectionLimits.passwordMax).optional().describe("The shared password for the `password` method, write-only. Never repeat it in your answer."),
    }),
    description: "Change a project's deployment protection; fields left out are kept. Changing the method or the password signs everyone out of the protected addresses. Refused when the server cannot enforce protection yet (the answer's `available` is false: it needs the upgrade) and when the `password` method has no password saved. The password is stored hashed and is never returned. Needs the `deploy` scope and a project admin. Call with `dry_run: true` first, especially for `all`.",
    run: async (a, { client, signal }) => written(await client.protectionSet({ params: { project: a.project }, body: dropUndefined({ mode: a.mode, method: a.method, password: a.password }), dryRun: dry(a), signal }), (p) => `Now ${line(a.project, p)}`),
  }),
];
