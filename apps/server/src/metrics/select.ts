import { and, eq } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import type { Db } from "../db/client.ts";
import { environment } from "../db/schema.ts";
import type { EnvSelect } from "./store.ts";

/** `production` (the default), `preview`, `all`, or one environment of the app (`appId` null: of any app). */
export async function selectEnvironment(db: Db, appId: string | null, which: string | undefined): Promise<EnvSelect> {
  if (which === undefined || which === "production" || which === "preview" || which === "all") return which ?? "production";
  const [row] = await db.select({ id: environment.id }).from(environment).where(and(eq(environment.id, which), appId ? eq(environment.appId, appId) : undefined));
  if (!row) throw new ApiException(apiError("not_found"));
  return { environmentId: row.id };
}
