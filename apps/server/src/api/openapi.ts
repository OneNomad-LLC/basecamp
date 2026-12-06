import { generateOpenApi } from "@onenomad/schema/openapi";
import { routes } from "@onenomad/schema/routes/registry";
import { routeExtras } from "../api-docs.ts";
import type { Registrar } from "../http/handle.ts";

// The API document: public (it holds nothing a signed-out visitor could not read in the source) and built once, since it only changes with the version.
let built: { version: string; doc: Record<string, never> } | undefined;

export default (handle: Registrar) => {
  handle(routes.openapiGet, async ({ deps }) => {
    const version = deps.config.version;
    if (built?.version !== version) built = { version, doc: generateOpenApi(version, routeExtras()) as unknown as Record<string, never> };
    return built.doc;
  });
};
