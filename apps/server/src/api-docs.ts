import { coverage as mcpCoverage } from "@onenomad/mcp/coverage";
import { cliCommands } from "@onenomad/schema/cli-commands";
import type { RouteExtras } from "@onenomad/schema/openapi";
import { routeList } from "@onenomad/schema/routes/registry";
import { routeRoles } from "./auth/authorize.ts";

/** What the API document says about each route beyond the contract: the role it needs, the `camp` commands and the MCP tools that call it. */
export const routeExtras = (cli: Record<string, readonly string[]> = cliCommands): RouteExtras =>
  Object.fromEntries(
    routeList.map((r) => {
      const c = mcpCoverage[r.operationId];
      const via = "supersededBy" in c ? mcpCoverage[c.supersededBy] : c;
      return [r.operationId, { role: routeRoles[r.operationId], cli: cli[r.operationId] ?? [], mcp: "tools" in via ? via.tools : [] }];
    }),
  );
