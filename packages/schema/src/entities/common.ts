import { z } from "zod";
import { isId, type Id, type IdPrefix } from "../ids.ts";

// A string that must be an ID with the given prefix. Used for every id field.
// The meta tells OpenAPI generation what z.custom cannot: it is a string with this pattern.
export const idSchema = <P extends IdPrefix>(prefix: P) =>
  z
    .custom<Id<P>>((v) => isId(v, prefix), { message: `Expected an id starting with "${prefix}_"` })
    .meta({ type: "string", pattern: `^${prefix}_[0-9a-hjkmnp-tv-z]{26}$`, examples: [`${prefix}_0123456789abcdefghjkmnpqrs`] });

/**
 * A moment in a response: UTC, ISO 8601, always with milliseconds and a trailing Z, for example 2026-12-03T10:00:00.123Z. Because the shape is fixed,
 * two of them compare correctly as plain strings. The server writes every one this way.
 */
export const timestamp = z.iso
  .datetime({ precision: 3 })
  .describe("A moment in UTC with milliseconds, for example 2026-12-03T10:00:00.123Z. Fixed width, so two of them compare as strings.")
  // The generator drops the check's own regex, so say it again for a client that validates or generates from the document.
  .meta({ pattern: String.raw`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$`, examples: ["2026-12-03T10:00:00.123Z"] });

/** A moment a client sends (a token's expiry, a log `since`): UTC ISO 8601, any fraction of a second (or none), no offset. */
export const timestampInput = z.iso.datetime().describe("A moment in UTC, ISO 8601, for example 2026-12-03T10:00:00Z or 2026-12-03T10:00:00.123Z.");

export const slug = z
  .string()
  .min(1)
  .max(63)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Use lowercase letters, digits and single dashes");

const branchControlCharacter = /[\u0000-\u001f\u007f]/; // eslint-disable-line no-control-regex

/** A git branch name as far as this API goes: no spaces, control characters, backslash or the characters git forbids, and no leading dash or slash. */
export const branchNameSchema = z.string().min(1).max(250)
  .refine((b) => !branchControlCharacter.test(b) && !/[\s~^:?*[\\]/.test(b), "A branch name has no spaces, control characters, backslash or any of ~ ^ : ? * [")
  .refine((b) => !b.startsWith("-") && !b.startsWith("/") && !b.endsWith("/") && !b.includes("..") && !b.includes("//") && !b.endsWith(".lock"), "Not a valid branch name.");
