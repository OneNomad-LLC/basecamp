import { firewallConditionSchema, firewallOpsByField, type FirewallCondition, type FirewallRule } from "@onenomad/schema/entities/firewall";

// The words and checks behind the Firewall page, with no React in them: a rule's conditions as a sentence, the form's text boxes as the API's
// conditions, and a rule moved one place. The API checks everything again; this is for saying what is wrong before a plan is asked for.

export const fieldLabel: Record<FirewallCondition["field"], string> = { ip: "IP address", country: "Country", path: "Path", method: "Method", host: "Host", user_agent: "User agent" };
export const opLabel: Record<FirewallCondition["op"], string> = { is: "is", is_not: "is not", starts_with: "starts with", ends_with: "ends with", contains: "contains" };
export const actionLabel: Record<string, string> = { deny: "Deny", allow: "Allow", challenge: "Challenge", rate_limit: "Rate limit" };
export const actionHelp: Record<string, string> = {
  deny: "Answer 403.",
  allow: "Let the request through and skip the rules after it and attack challenge mode.",
  challenge: "Show the proof-of-work page until the visitor holds a pass, then go on to the next rule.",
  rate_limit: "Count the request against the visitor's address. Past the limit, answer 429; under it, go on to the next rule.",
};

/** A condition as the form holds it: the values are one text box, split at commas and new lines. */
export interface ConditionDraft { field: FirewallCondition["field"]; op: FirewallCondition["op"]; values: string }

export const draftOf = (c: FirewallCondition): ConditionDraft => ({ field: c.field, op: c.op, values: c.values.join(", ") });
export const blankDraft = (): ConditionDraft => ({ field: "path", op: "starts_with", values: "" });
/** The operator to keep when the field changes: the same one if the new field takes it, else the first it takes. */
export const opFor = (field: FirewallCondition["field"], op: FirewallCondition["op"]): FirewallCondition["op"] => ((firewallOpsByField[field] as readonly string[]).includes(op) ? op : firewallOpsByField[field][0]);

export const valuesOf = (text: string): string[] => text.split(/[,\n]/).map((v) => v.trim()).filter(Boolean);

/** The API's conditions from the drafts, or the first thing wrong with them in the schema's own words. */
export function conditionsOf(drafts: ConditionDraft[]): { ok: true; conditions: FirewallCondition[] } | { ok: false; message: string } {
  const conditions: FirewallCondition[] = [];
  for (const [i, d] of drafts.entries()) {
    const parsed = firewallConditionSchema.safeParse({ field: d.field, op: d.op, values: valuesOf(d.values) });
    if (!parsed.success) return { ok: false, message: `Condition ${i + 1}: ${valuesOf(d.values).length === 0 ? "give at least one value." : parsed.error.issues[0]!.message}` };
    conditions.push(parsed.data);
  }
  return { ok: true, conditions };
}

export const describeCondition = (c: FirewallCondition): string => `${fieldLabel[c.field].toLowerCase()} ${opLabel[c.op]} ${c.values.join(", ")}`;
export const describeConditions = (r: Pick<FirewallRule, "conditions">): string => (r.conditions.length === 0 ? "Every request" : r.conditions.map(describeCondition).join(" and "));
export const describeLimit = (r: Pick<FirewallRule, "rateLimit">): string | null => (r.rateLimit ? `${r.rateLimit.requests} requests per ${r.rateLimit.windowSeconds} s per address` : null);
export const usesCountry = (rules: Pick<FirewallRule, "conditions">[]): boolean => rules.some((r) => r.conditions.some((c) => c.field === "country"));

/** The ids in the order the rules should run after the rule at `from` moves to `to` (both 0-based). Null when it would not move. */
export function reordered<T>(ids: T[], from: number, to: number): T[] | null {
  if (from === to || from < 0 || to < 0 || from >= ids.length || to >= ids.length) return null;
  const next = [...ids];
  next.splice(to, 0, next.splice(from, 1)[0]!);
  return next;
}
