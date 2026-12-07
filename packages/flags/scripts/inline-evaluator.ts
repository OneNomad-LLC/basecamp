// The published package has no dependencies, yet it runs the same evaluator as the server: this copies schema's built evaluator into dist
// and points the imports at the copy. Run by `build`, after tsc.
import { cpSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const from = fileURLToPath(new URL("../../schema/dist/flags/", import.meta.url));
for (const ext of [".js", ".d.ts"]) cpSync(join(from, `evaluate${ext}`), join(dist, `evaluate${ext}`));
for (const f of readdirSync(dist)) {
  if (!/\.(js|d\.ts)$/.test(f) || f.startsWith("evaluate.")) continue;
  const text = readFileSync(join(dist, f), "utf8");
  writeFileSync(join(dist, f), text.replaceAll("@onenomad/schema/flags/evaluate", "./evaluate.js"));
}
