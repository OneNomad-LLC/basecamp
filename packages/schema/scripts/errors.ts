import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ZodType } from "zod";
import { conflictReasons, errorDetailSchemas, forbiddenReasons, notFoundReasons, rollbackReasons, uploadUnsafeReasons, validationReasons } from "../src/error-details.ts";
import { apiError, errorCodes, errorStatus, type ErrorCode } from "../src/errors.ts";
import { fieldLines, jsonSchema } from "./reference.ts";

// Generates docs/api/errors.md from src/errors.ts (codes, statuses, words) and src/error-details.ts (detail shapes and the meaning of each reason).
// `pnpm --filter @onenomad/schema reference` writes it; a test regenerates it in memory and fails when the file differs.

const here = dirname(fileURLToPath(import.meta.url));
export const errorsPath = resolve(here, "../../../docs/api/errors.md");
const detailsSource = readFileSync(resolve(here, "../src/error-details.ts"), "utf8");

const reasonLists = {
  forbidden: { name: "forbiddenReasons", reasons: forbiddenReasons },
  conflict: { name: "conflictReasons", reasons: conflictReasons },
  not_found: { name: "notFoundReasons", reasons: notFoundReasons },
  validation_failed: { name: "validationReasons", reasons: validationReasons },
  rollback_target_unusable: { name: "rollbackReasons", reasons: rollbackReasons },
  upload_unsafe: { name: "uploadUnsafeReasons", reasons: uploadUnsafeReasons },
} as const satisfies Partial<Record<ErrorCode, { name: string; reasons: readonly string[] }>>;
const listOf = (code: ErrorCode): { name: string; reasons: readonly string[] } | undefined => (reasonLists as Record<string, { name: string; reasons: readonly string[] }>)[code];

/** The `// meaning` after each reason of a list in error-details.ts. A reason without one fails the document. */
function meanings(list: { name: string; reasons: readonly string[] }): Map<string, string> {
  const block = new RegExp(`export const ${list.name} = \\[([\\s\\S]*?)\\] as const;`).exec(detailsSource)?.[1] ?? "";
  const found = new Map([...block.matchAll(/^\s*"(\w+)",\s*\/\/\s*(.+)$/gm)].map((m) => [m[1]!, m[2]!.trim()] as const));
  const missing = list.reasons.filter((r) => !found.has(r));
  if (missing.length) throw new Error(`error-details.ts: ${list.name} has no comment for ${missing.join(", ")}`);
  return found;
}

const sentence = (s: string): string => `${s[0]!.toUpperCase()}${s.slice(1)}${/[.!?]$/.test(s) ? "" : "."}`;
const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();
/** The default words of a code. A hint that depends on the detail is shown for an empty detail. */
const words = (code: ErrorCode) => (apiError as (c: ErrorCode, ...a: unknown[]) => ReturnType<typeof apiError>)(code);

export function renderErrors(): string {
  const out = [
    "# Error codes",
    "",
    "<!-- Generated from packages/schema/src/errors.ts and error-details.ts by `pnpm --filter @onenomad/schema reference`. Do not edit by hand: a test fails when this file is out of date. -->",
    "",
    `Every error of the API, SDK and CLI (${errorCodes.length} codes). An error is a JSON object with \`code\`, \`message\`, \`hint\`, \`status\` and sometimes \`detail\`. Branch on \`code\` and, where a code lists reasons, on \`detail.reason\`; show \`message\` and \`hint\` to a person. A newer server may send a code or reason not listed here: show it as it is. The routes that can return each code are in the [API reference](reference.md).`,
    "",
    "| Code | HTTP status | Reasons |",
    "| --- | --- | --- |",
    ...errorCodes.map((c) => `| [\`${c}\`](#${c}) | ${errorStatus(c)} | ${listOf(c)?.reasons.length ?? "none"} |`),
    "",
  ];
  for (const code of errorCodes) {
    const w = words(code);
    out.push(`## ${code}`, "", `HTTP status ${w.status}.`, "", `Meaning: ${oneLine(w.message)}`, "", `Hint: ${oneLine(w.hint)}`, "");
    const schema = (errorDetailSchemas as Record<string, ZodType>)[code];
    if (schema) {
      const root = jsonSchema(schema, "output");
      out.push("Detail:", "", ...fieldLines(root, root), "");
    } else out.push("No detail.", "");
    const list = listOf(code);
    if (list) {
      const said = meanings(list);
      out.push("Reasons (`detail.reason`):", "");
      for (const r of list.reasons) {
        const hint = code === "forbidden" ? ` Hint: ${oneLine(apiError("forbidden", { reason: r as (typeof forbiddenReasons)[number] }).hint)}` : "";
        out.push(`- \`${r}\`: ${sentence(said.get(r)!)}${hint}`);
      }
      out.push("");
    }
  }
  return `${out.join("\n").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
}
