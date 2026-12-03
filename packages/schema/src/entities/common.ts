import { z } from "zod";
import { isId, type Id, type IdPrefix } from "../ids.ts";

// A string that must be an ID with the given prefix. Used for every id field.
export const idSchema = <P extends IdPrefix>(prefix: P) =>
  z.custom<Id<P>>((v) => isId(v, prefix), { message: `Expected an id starting with "${prefix}_"` });

export const timestamp = z.iso.datetime();

export const slug = z
  .string()
  .min(1)
  .max(63)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Use lowercase letters, digits and single dashes");
