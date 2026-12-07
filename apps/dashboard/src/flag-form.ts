import type { FlagOperator, FlagType, Scalar } from "@onenomad/schema/flags/evaluate";

// The small, testable parts of the flag screens: reading what a person typed into the shapes the API takes, and the labels.

export const typeLabels: Record<FlagType, string> = { boolean: "Boolean", string: "String", number: "Number", json: "JSON" };

export const operatorLabels: Record<FlagOperator, string> = {
  is: "is", is_not: "is not", one_of: "is one of", contains: "contains", starts_with: "starts with",
  greater_than: "is greater than", less_than: "is less than", semver_equal: "version is", semver_greater: "version is above", semver_less: "version is below",
};

/** Text in a variant's value box to the value, by the flag's type. A boolean's variants are fixed, so it has no box. */
export function parseVariantValue(type: FlagType, text: string): { ok: true; value: unknown } | { ok: false; message: string } {
  switch (type) {
    case "string": return { ok: true, value: text };
    case "number": {
      const n = Number(text);
      return text.trim() !== "" && Number.isFinite(n) ? { ok: true, value: n } : { ok: false, message: "Enter a number." };
    }
    case "json":
      try { return { ok: true, value: JSON.parse(text) as unknown }; } catch { return { ok: false, message: "Enter valid JSON." }; }
    default: return { ok: true, value: text === "true" };
  }
}

export const showVariantValue = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v));

/** "pro, team" to ["pro", "team"]. */
export const splitValues = (text: string): string[] => text.split(",").map((s) => s.trim()).filter((s) => s !== "");

/** The shares of a rollout when all variants get the same: whole percentages that add up to exactly 100, the first ones taking the remainder. */
export function evenSplit(variants: string[]): { variant: string; percent: number }[] {
  const base = Math.floor(100 / variants.length), extra = 100 - base * variants.length;
  return variants.map((variant, i) => ({ variant, percent: base + (i < extra ? 1 : 0) }));
}

export const splitTotal = (split: { percent: number }[]): number => Math.round(split.reduce((n, s) => n + s.percent, 0) * 100) / 100;

/** The list with the item at `i` moved one place up (-1) or down (1); the same list when it cannot move. */
export function moved<T>(list: readonly T[], i: number, by: -1 | 1): T[] {
  const j = i + by;
  if (j < 0 || j >= list.length) return [...list];
  const out = [...list];
  [out[i], out[j]] = [out[j]!, out[i]!];
  return out;
}

/** The tester's box: a JSON object of flat attributes. */
export function parseContext(text: string): { ok: true; context: Record<string, Scalar | null> } | { ok: false; message: string } {
  let v: unknown;
  try { v = text.trim() === "" ? {} : JSON.parse(text); } catch { return { ok: false, message: "The context must be valid JSON, such as {\"userId\": \"u_1\"}." }; }
  if (v === null || typeof v !== "object" || Array.isArray(v)) return { ok: false, message: "The context must be a JSON object, such as {\"userId\": \"u_1\"}." };
  for (const [k, x] of Object.entries(v)) {
    if (x !== null && typeof x !== "string" && typeof x !== "number" && typeof x !== "boolean") return { ok: false, message: `"${k}" must be text, a number, true or false.` };
  }
  return { ok: true, context: v as Record<string, Scalar | null> };
}
