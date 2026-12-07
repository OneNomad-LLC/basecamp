// The one flag evaluator. The server (POST /v1/flags/evaluate) and the `@onenomad/flags` SDK (task 8.6) both run this file, so it imports nothing:
// no zod, no node modules. The same definition and the same context give the same answer on a server, in an app and in a browser bundle.
// murmur3 and the semver comparison are written out here rather than imported: the SDK and browser bundles take this file with zero dependencies.

export const flagTypes = ["boolean", "string", "number", "json"] as const;
export type FlagType = (typeof flagTypes)[number];

/** `is` and `is_not` compare the attribute and the value as text (so `true` and the text "true" are equal). A missing attribute never matches, except `is_not`, which it satisfies. */
export const flagOperators = ["is", "is_not", "one_of", "contains", "starts_with", "greater_than", "less_than", "semver_equal", "semver_greater", "semver_less"] as const;
export type FlagOperator = (typeof flagOperators)[number];

export type Scalar = string | number | boolean;
/** What the app knows about who or what is asking: flat attributes such as `userId`, `plan`, `appVersion`. */
export type FlagContext = Record<string, Scalar | null | undefined>;

export interface FlagVariant { name: string; value: unknown }
export interface FlagRule { id: string; attribute: string; operator: FlagOperator; values: Scalar[]; variant: string }
export interface FlagRollout { by: string; split: { variant: string; percent: number }[] }

/** A flag as it is in one environment: everything needed to answer, nothing else. */
export interface FlagDefinition {
  slug: string;
  type: FlagType;
  variants: FlagVariant[];
  enabled: boolean;
  /** Served while the flag is off. */
  offVariant: string;
  /** Served when it is on and no rule matched and there is no rollout, or the rollout's key is missing from the context. */
  fallthrough: string;
  rules: FlagRule[];
  rollout: FlagRollout | null;
}

export type FlagReason = "off" | "rule" | "rollout" | "fallthrough" | "error";
export interface Evaluation {
  slug: string;
  /** The variant's value; null when `reason` is `error`. */
  value: unknown;
  variant: string | null;
  reason: FlagReason;
  ruleId?: string;
  error?: string;
}

export const ROLLOUT_KEY_DEFAULT = "userId";
const BUCKETS = 10_000;

/** 32-bit murmur3 of the UTF-8 text: spreads keys evenly, is the same everywhere, and needs no crypto module. */
export function murmur3(text: string): number {
  const data = new TextEncoder().encode(text);
  let h = 0;
  const blocks = data.length >> 2;
  for (let i = 0; i < blocks; i++) {
    let k = data[i * 4]! | (data[i * 4 + 1]! << 8) | (data[i * 4 + 2]! << 16) | (data[i * 4 + 3]! << 24);
    k = Math.imul(k, 0xcc9e2d51); k = (k << 15) | (k >>> 17); k = Math.imul(k, 0x1b873593);
    h ^= k; h = (h << 13) | (h >>> 19); h = (Math.imul(h, 5) + 0xe6546b64) | 0;
  }
  let k = 0;
  const tail = data.length & 3;
  if (tail >= 3) k ^= data[blocks * 4 + 2]! << 16;
  if (tail >= 2) k ^= data[blocks * 4 + 1]! << 8;
  if (tail >= 1) {
    k ^= data[blocks * 4]!;
    k = Math.imul(k, 0xcc9e2d51); k = (k << 15) | (k >>> 17); k = Math.imul(k, 0x1b873593); h ^= k;
  }
  h ^= data.length;
  h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b); h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 16;
  return h >>> 0;
}

/** Where a key falls, from 0 up to (not including) 100, with two decimals. A hash of the flag's slug and the key: the same key lands in the same place every time, and a different flag shuffles it. */
export const bucketOf = (slug: string, key: Scalar): number => (murmur3(`${slug}:${String(key)}`) % BUCKETS) / 100;

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
export const isSemver = (s: string): boolean => SEMVER.test(s);

/** Negative, zero or positive; null when either is not a version. A release is above its own pre-releases. */
export function compareSemver(a: string, b: string): number | null {
  const x = SEMVER.exec(a), y = SEMVER.exec(b);
  if (!x || !y) return null;
  for (let i = 1; i <= 3; i++) {
    const d = Number(x[i]) - Number(y[i]);
    if (d !== 0) return d;
  }
  if (!x[4] && !y[4]) return 0;
  if (!x[4]) return 1;
  if (!y[4]) return -1;
  const p = x[4].split("."), q = y[4].split(".");
  for (let i = 0; i < Math.max(p.length, q.length); i++) {
    if (p[i] === undefined) return -1;
    if (q[i] === undefined) return 1;
    const pn = /^\d+$/.test(p[i]!), qn = /^\d+$/.test(q[i]!);
    if (pn && qn) { const d = Number(p[i]) - Number(q[i]); if (d !== 0) return d; }
    else if (pn !== qn) return pn ? -1 : 1;
    else if (p[i] !== q[i]) return p[i]! < q[i]! ? -1 : 1;
  }
  return 0;
}

const present = (v: unknown): v is Scalar => typeof v === "string" || typeof v === "number" || typeof v === "boolean";

/** Whether one rule matches the context. */
export function ruleMatches(rule: Pick<FlagRule, "attribute" | "operator" | "values">, context: FlagContext): boolean {
  const have = context[rule.attribute];
  if (!present(have)) return rule.operator === "is_not";
  const text = String(have);
  const wanted = rule.values.map(String);
  switch (rule.operator) {
    case "is": return wanted[0] === text;
    case "is_not": return wanted[0] !== text;
    case "one_of": return wanted.includes(text);
    case "contains": return wanted.some((w) => text.includes(w));
    case "starts_with": return wanted.some((w) => text.startsWith(w));
    case "greater_than": case "less_than": {
      const a = typeof have === "number" ? have : text.trim() === "" ? NaN : Number(text), b = Number(wanted[0]);
      if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
      return rule.operator === "greater_than" ? a > b : a < b;
    }
    default: {
      const c = compareSemver(text, wanted[0] ?? "");
      if (c === null) return false;
      return rule.operator === "semver_equal" ? c === 0 : rule.operator === "semver_greater" ? c > 0 : c < 0;
    }
  }
}

export function valueMatchesType(type: FlagType, value: unknown): boolean {
  switch (type) {
    case "boolean": return typeof value === "boolean";
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    default: return value !== undefined;
  }
}

/** The variant a context gets, with why. Never throws: a definition that names a variant it does not have answers with reason `error` and a null value, for the caller's fallback to take over. */
export function evaluateFlag(def: FlagDefinition, context: FlagContext): Evaluation {
  const pick = (name: string, reason: FlagReason, ruleId?: string): Evaluation => {
    const v = def.variants.find((x) => x.name === name);
    if (!v) return { slug: def.slug, value: null, variant: null, reason: "error", error: `The flag serves the variant "${name}", which it does not have.` };
    if (!valueMatchesType(def.type, v.value)) return { slug: def.slug, value: null, variant: null, reason: "error", error: `The variant "${name}" is not a ${def.type}.` };
    return { slug: def.slug, value: v.value, variant: v.name, reason, ...(ruleId ? { ruleId } : {}) };
  };
  if (!def.enabled) return pick(def.offVariant, "off");
  for (const rule of def.rules) if (ruleMatches(rule, context)) return pick(rule.variant, "rule", rule.id);
  const r = def.rollout;
  const key = r ? context[r.by] : undefined;
  if (r && present(key) && String(key) !== "") {
    const at = bucketOf(def.slug, key);
    let upTo = 0;
    for (const s of r.split) {
      upTo += s.percent;
      if (at < upTo) return pick(s.variant, "rollout");
    }
    // Rounding at the very top of the range: the last variant with a share.
    const last = [...r.split].reverse().find((s) => s.percent > 0);
    if (last) return pick(last.variant, "rollout");
  }
  return pick(def.fallthrough, "fallthrough");
}

/** What is wrong with a definition, one sentence each, with the field it is in. Empty when it is sound. */
export function definitionIssues(def: FlagDefinition): { path: string; message: string }[] {
  const out: { path: string; message: string }[] = [];
  const add = (path: string, message: string) => out.push({ path, message });
  const names = new Set<string>();
  def.variants.forEach((v, i) => {
    if (names.has(v.name)) add(`variants.${i}.name`, `Two variants are called "${v.name}".`);
    names.add(v.name);
    if (!valueMatchesType(def.type, v.value)) add(`variants.${i}.value`, `The variant "${v.name}" must be a ${def.type} value, as the flag is.`);
  });
  const known = (path: string, name: string) => { if (!names.has(name)) add(path, `"${name}" is not one of the flag's variants.`); };
  known("offVariant", def.offVariant);
  known("fallthrough", def.fallthrough);
  const ids = new Set<string>();
  def.rules.forEach((r, i) => {
    if (ids.has(r.id)) add(`rules.${i}.id`, `Two rules have the id "${r.id}".`);
    ids.add(r.id);
    known(`rules.${i}.variant`, r.variant);
    const one = r.operator === "is" || r.operator === "is_not" || r.operator.startsWith("semver") || r.operator.endsWith("_than");
    if (r.values.length === 0) add(`rules.${i}.values`, "A rule needs at least one value.");
    else if (one && r.values.length > 1) add(`rules.${i}.values`, `"${r.operator}" compares with one value; use "one_of" for several.`);
    if ((r.operator === "greater_than" || r.operator === "less_than") && r.values.some((v) => !Number.isFinite(Number(v)) || String(v).trim() === "")) add(`rules.${i}.values`, "A number comparison needs a number.");
    if (r.operator.startsWith("semver") && r.values.some((v) => !isSemver(String(v)))) add(`rules.${i}.values`, "A version comparison needs a version such as 1.4.0.");
  });
  if (def.rollout) {
    def.rollout.split.forEach((s, i) => known(`rollout.split.${i}.variant`, s.variant));
    const total = def.rollout.split.reduce((n, s) => n + s.percent, 0);
    if (Math.abs(total - 100) > 1e-6) add("rollout.split", `The percentages add up to ${Math.round(total * 100) / 100}, not 100.`);
    if (new Set(def.rollout.split.map((s) => s.variant)).size !== def.rollout.split.length) add("rollout.split", "A variant appears twice in the split.");
  }
  return out;
}
