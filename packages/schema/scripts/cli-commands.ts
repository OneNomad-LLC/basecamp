import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { routeList } from "../src/routes/registry.ts";

// Which `camp` command calls which route, read from the CLI's source: every `parent.command("name")` is a command (its parent is the variable it was made
// from), and a route belongs to the command whose code calls it through the SDK (`client.appsList(`). A route called from a helper outside any command is
// not found, and so is listed with no command: the reference test checks that none of the commands found is made up.

const commandsDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../cli/src/commands");
const ids = new Set<string>(routeList.map((r) => r.operationId));

export function scanCliCommands(): Record<string, string[]> {
  const found: Record<string, string[]> = {};
  for (const file of readdirSync(commandsDir).filter((f) => f.endsWith(".ts")).sort()) {
    const text = readFileSync(resolve(commandsDir, file), "utf8");
    const paths = new Map<string, string>(); // variable to the command's full name
    const starts = [...text.matchAll(/(\w+)\s*\.command\("([\w-]+)"\)/g)];
    starts.forEach((m, i) => {
      const [, parent, name] = m as unknown as [string, string, string];
      // The variable the statement assigns: the last `const x =` before this, with no `;` between.
      const variable = /(?:const|let)\s+(\w+)\s*=[^;]*$/.exec(text.slice(Math.max(0, m.index - 300), m.index))?.[1];
      const full = `${paths.get(parent) ?? "camp"} ${name}`;
      if (variable) paths.set(variable, full);
      const body = text.slice(m.index, starts[i + 1]?.index ?? text.length);
      for (const call of body.matchAll(/\.(\w+)\(/g)) {
        const id = call[1]!;
        if (ids.has(id) && !(found[id] ??= []).includes(full)) found[id]!.push(full);
      }
    });
  }
  return found;
}
