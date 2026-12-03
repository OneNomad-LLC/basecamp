// Compile-time test: this file only has to typecheck (pnpm typecheck). Nothing runs it.
import { newId, idPrefixes } from "@nomad-deploy/schema/ids";
import type { DryRunPlan, StreamEvent } from "@nomad-deploy/schema/routes/define";
import type { Project } from "@nomad-deploy/schema/entities/project";
import { createClient } from "../src/client.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const assert = <_T extends true>() => {};

const client = createClient({ baseUrl: "http://x" });

export async function checks() {
  // 1. body is typed; the answer is the response type.
  const project = await client.projectsCreate({ body: { name: "Shop" } });
  assert<Equal<typeof project, Project>>();
  void project;
  // @ts-expect-error name is a string
  await client.projectsCreate({ body: { name: 1 } });
  // @ts-expect-error the body is required
  await client.projectsCreate({});

  // 2. params are required where the path has them; a dry run answers with the plan.
  const app = await client.appsGet({ params: { project: "shop", app: "web" } });
  const id: string = app.id;
  void id;
  // @ts-expect-error params are required
  await client.appsGet({});
  // @ts-expect-error unknown path parameter name
  await client.appsGet({ params: { project: "shop", application: "web" } });
  const plan = await client.projectsUpdate({ params: { project: "shop" }, body: { name: "Shop 2" }, dryRun: true });
  assert<Equal<typeof plan, DryRunPlan>>();
  void plan;
  // @ts-expect-error reads cannot be dry runs
  await client.appsGet({ params: { project: "shop", app: "web" }, dryRun: true });

  // 3. query is typed; a route with only optional input can be called with nothing; streams are async iterables.
  const page = await client.deploymentsList({ params: { project: "shop", app: "web" }, query: { status: "live" } });
  const next: string | null = page.nextCursor;
  void next;
  // @ts-expect-error not a deployment status
  await client.deploymentsList({ params: { project: "shop", app: "web" }, query: { status: "nope" } });
  await client.healthGet();
  // A boolean query is a boolean for the caller (it is the text true or false on the wire).
  await client.tokensList({ query: { everyone: true } });
  // @ts-expect-error not text
  await client.tokensList({ query: { everyone: "true" } });
  const events = client.deploymentsLogsStream({ params: { deployment: newId(idPrefixes.deployment) } });
  for await (const e of events) {
    assert<Equal<typeof e, StreamEvent<typeof import("@nomad-deploy/schema/routes/logs").deploymentsLogsStream>>>();
    if (e.event === "log") { const line: string = e.data.line; void line; }
    // `reason` is an open enum: the known values, or any other string.
    // `step` is a whole step (so a client updates its list without a fetch); `status` is the deployment's new status.
    else if (e.event === "step") { const name: string = e.data.name; const at: string | null = e.data.startedAt; void name; void at; }
    else if (e.event === "status") { const status: string = e.data.status; void status; }
    else { const reason: string = e.data.reason; void reason; }
  }

  // @ts-expect-error there is no such operation
  void client.nope;
}
