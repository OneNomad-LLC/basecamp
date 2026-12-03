import { z } from "zod";
import { isId, type Id, type IdPrefix } from "../ids.ts";

// A string that must be an ID with the given prefix. Used for every id field.
// The meta tells OpenAPI generation what z.custom cannot: it is a string with this pattern.
export const idSchema = <P extends IdPrefix>(prefix: P) =>
  z
    .custom<Id<P>>((v) => isId(v, prefix), { message: `Expected an id starting with "${prefix}_"` })
    .meta({ type: "string", pattern: `^${prefix}_[0-9a-hjkmnp-tv-z]{26}$`, examples: [`${prefix}_0123456789abcdefghjkmnpqrs`] });

export const timestamp = z.iso.datetime();

export const slug = z
  .string()
  .min(1)
  .max(63)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Use lowercase letters, digits and single dashes");
